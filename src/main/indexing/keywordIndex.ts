/** @fileoverview 基于 Intl.Segmenter 分词与 BM25 评分的内存关键词倒排索引。 */

import { ChunkRecord } from '../types';

/** 关键词检索的单条命中结果。 */
export interface KeywordSearchResult {
  chunkId: string;
  score: number;
  matchedTerms?: number;
  queryTerms?: number;
}

// 查询停用词，避免疑问词和口语填充词稀释 BM25 命中率。
const QUERY_STOPWORDS = new Set([
  '什么', '什么是', '什么叫', '叫', '怎么', '如何', '为什么', '为啥', '请问', '一下', '介绍',
  '说说', '讲讲', '谈谈', '你们', '你的', '这个', '那个', '刚才', '当时', '区别', '对比', '不同', '差异', '意思', '定义',
  '可以', '能不能', '是不是', '多少', '哪些', '哪里', '是', '的', '了', '吗', '呢', '吧', '在', '和', '有'
]);

// 中文单字连接词，用于在合并连续汉字串时作为天然边界切分。
const SINGLE_CHAR_CONNECTORS = new Set('的了和与及在对把被从向给用按由为是有无吗呢吧啊呀哦着过不也没都很更最再又还就才只'.split(''));
// 常见单字技术名词，作为复合词尾字时额外保留以提升简称召回。
const SINGLE_CHAR_TECH_NOUNS = new Set('锁栈堆表树图流池队列帧核端库页块键簇桶源槽位'.split(''));

/** 支持中文复合词二元滑窗与技术标识符加权的内存 BM25 关键词索引。 */
export class KeywordIndex {
  private segmenter: Intl.Segmenter;
  // 词项 -> Map<chunkId, 词频>
  private invertedIndex: Map<string, Map<string, number>> = new Map();
  // chunkId -> 文档词元总数
  private docLengths: Map<string, number> = new Map();
  // chunkId -> 分块记录
  private chunks: Map<string, ChunkRecord> = new Map();
  // chunkId -> 所属知识库 ID 集合
  private chunkLibraries: Map<string, Set<string>> = new Map();
  private totalLength: number = 0;

  constructor() {
    this.segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
  }

  /**
   * 对输入文本执行 NFKC 归一化与中英文分词。
   *
   * @param text 待分词文本。
   * @param includeBigrams 是否为 3 至 8 字中文复合词生成滑窗二元词以提升子词召回。
   * @returns 小写化后的词元列表。
   */
  public tokenize(text: string, includeBigrams: boolean = true): string[] {
    const tokens: string[] = [];
    const normalized = text.normalize('NFKC');
    const segments = this.segmenter.segment(normalized);

    const flushRun = (run: string) => {
      if (!run) return;
      tokens.push(run);
      if (includeBigrams) {
        if (run.length >= 3 && run.length <= 8) {
          for (let i = 0; i < run.length - 1; i++) {
            tokens.push(run.slice(i, i + 2));
          }
        }
        if (run.length >= 2) {
          const tail = run[run.length - 1];
          if (SINGLE_CHAR_TECH_NOUNS.has(tail)) tokens.push(tail);
        }
      }
    };

    let cjkRun = '';
    for (const seg of segments) {
      const raw = seg.segment;
      if (/^\s+$/.test(raw) || /^[\p{P}\p{S}]+$/u.test(raw)) {
        flushRun(cjkRun);
        cjkRun = '';
        continue;
      }
      const term = raw.trim().toLowerCase();
      if (!term) continue;

      if (/^[\u4e00-\u9fa5]$/.test(term)) {
        if (SINGLE_CHAR_CONNECTORS.has(term)) {
          flushRun(cjkRun);
          cjkRun = '';
          tokens.push(term);
        } else {
          cjkRun += term;
        }
        continue;
      }

      flushRun(cjkRun);
      cjkRun = '';
      tokens.push(term);
      // 对 3 至 8 字中文复合词生成滑窗二元词，弥补词典分词粒度过粗导致的子词漏召回。
      if (includeBigrams && /^[\u4e00-\u9fa5]+$/.test(term) && term.length >= 3 && term.length <= 8) {
        for (let i = 0; i < term.length - 1; i++) {
          tokens.push(term.slice(i, i + 2));
        }
      }
    }
    flushRun(cjkRun);
    return tokens;
  }

  /** 向索引写入或替换一个分块，并建立其与知识库及文档标题词项的关联。 */
  public addChunk(chunk: ChunkRecord, libraryIds?: string[], docTitle?: string) {
    this.removeChunk(chunk.id);

    this.chunks.set(chunk.id, chunk);
    const libSet = new Set<string>();
    if (libraryIds === undefined && chunk.libraryId) libSet.add(chunk.libraryId);
    if (libraryIds) {
      for (const id of libraryIds) libSet.add(id);
    }
    this.chunkLibraries.set(chunk.id, libSet);

    const extraTitle = docTitle ? ' ' + docTitle.replace(/\.[^.]+$/, '') : '';
    const tokens = this.tokenize(chunk.text + ' ' + chunk.sectionPath + extraTitle);
    this.docLengths.set(chunk.id, tokens.length);
    this.totalLength += tokens.length;

    const tfMap = new Map<string, number>();
    for (const token of tokens) {
      tfMap.set(token, (tfMap.get(token) || 0) + 1);
    }

    for (const [token, count] of tfMap.entries()) {
      if (!this.invertedIndex.has(token)) {
        this.invertedIndex.set(token, new Map());
      }
      this.invertedIndex.get(token)!.set(chunk.id, count);
    }
  }

  /** 为分块追加一个所属知识库关联。 */
  public linkChunkLibrary(chunkId: string, libraryId: string) {
    let set = this.chunkLibraries.get(chunkId);
    if (!set) {
      set = new Set();
      this.chunkLibraries.set(chunkId, set);
    }
    set.add(libraryId);
  }

  /** 解除分块与指定知识库的关联；若分块不再归属任何知识库则同步移除索引与空词项。 */
  public unlinkChunkLibrary(chunkId: string, libraryId: string) {
    const set = this.chunkLibraries.get(chunkId);
    if (!set) return;
    set.delete(libraryId);
    if (set.size === 0) {
      this.removeChunk(chunkId);
    }
  }

  /** 移除指定知识库关联，并清理不再属于任何知识库的孤立分块。 */
  public removeLibrary(libraryId: string) {
    const toRemove: string[] = [];
    for (const [chunkId, set] of this.chunkLibraries.entries()) {
      set.delete(libraryId);
      if (set.size === 0) {
        toRemove.push(chunkId);
      }
    }
    for (const chunkId of toRemove) {
      this.removeChunk(chunkId);
    }
  }

  /** 从倒排索引与元数据映射中删除指定分块，并立即清除变空的倒排词项键。 */
  public removeChunk(chunkId: string) {
    if (!this.chunks.has(chunkId)) return;

    const oldLen = this.docLengths.get(chunkId) || 0;
    this.totalLength = Math.max(0, this.totalLength - oldLen);
    this.docLengths.delete(chunkId);
    this.chunks.delete(chunkId);
    this.chunkLibraries.delete(chunkId);

    for (const [token, posting] of this.invertedIndex.entries()) {
      if (posting.delete(chunkId) && posting.size === 0) {
        this.invertedIndex.delete(token);
      }
    }
  }

  /** 清空全部倒排表与统计信息。 */
  public clear() {
    this.invertedIndex.clear();
    this.docLengths.clear();
    this.chunks.clear();
    this.chunkLibraries.clear();
    this.totalLength = 0;
  }

  /**
   * 按 BM25 评分执行关键词检索。
   *
   * 仅当查询词在当前允许的知识库与文档范围内无直接命中时，才把长中文词拆为二元词做回退匹配。
   */
  public search(
    query: string,
    allowedLibraryIds?: string[],
    topK: number = 30,
    documentIds?: string[]
  ): KeywordSearchResult[] {
    // 显式传入空知识库数组或空文档数组表示可检索范围为 0，直接短路返回空结果。
    if (
      (allowedLibraryIds !== undefined && allowedLibraryIds.length === 0) ||
      (documentIds !== undefined && documentIds.length === 0)
    ) {
      return [];
    }

    const baseQueryTokens = this.tokenize(query, false);
    if (baseQueryTokens.length === 0 || this.chunks.size === 0) return [];
    const allowedLibs =
      allowedLibraryIds && allowedLibraryIds.length > 0 ? new Set(allowedLibraryIds) : null;
    const allowedDocs = documentIds && documentIds.length > 0 ? new Set(documentIds) : null;

    // 检查指定词项在当前知识库与文档过滤范围内是否存在至少一个有效命中分块。
    const hasScopedPostingHit = (term: string): boolean => {
      const posting = this.invertedIndex.get(term);
      if (!posting || posting.size === 0) return false;
      for (const chunkId of posting.keys()) {
        const chunk = this.chunks.get(chunkId);
        if (!chunk) continue;
        if (allowedDocs && !allowedDocs.has(chunk.documentId)) continue;
        if (allowedLibs) {
          const libs = this.chunkLibraries.get(chunkId);
          if (!libs) continue;
          let matched = false;
          for (const l of allowedLibs) {
            if (libs.has(l)) {
              matched = true;
              break;
            }
          }
          if (!matched) continue;
        }
        return true;
      }
      return false;
    };

    const baseSubstantive = [
      ...new Set(baseQueryTokens.filter(t => !QUERY_STOPWORDS.has(t)))
    ];
    const expandedTokens: string[] = [];
    for (const t of baseQueryTokens) {
      if (hasScopedPostingHit(t)) {
        expandedTokens.push(t);
      } else if (/^[\u4e00-\u9fa5]+$/.test(t) && t.length >= 3) {
        for (let i = 0; i < t.length - 1; i++) {
          const bg = t.slice(i, i + 2);
          if (hasScopedPostingHit(bg)) expandedTokens.push(bg);
        }
      }
    }
    const rawQueryTokens =
      expandedTokens.length > 0 ? [...new Set(expandedTokens)] : baseQueryTokens;
    const substantive = rawQueryTokens.filter(t => !QUERY_STOPWORDS.has(t));
    const queryTokens = substantive.length > 0 ? substantive : rawQueryTokens;
    const totalQueryTerms = Math.max(baseSubstantive.length, queryTokens.length);

    const N = this.chunks.size;
    const avgdl = this.totalLength / (N || 1);
    const k1 = 1.5;
    const b = 0.75;

    const entries = new Map<string, { score: number; hits: number }>();

    for (const term of queryTokens) {
      const postings = this.invertedIndex.get(term);
      if (!postings || postings.size === 0) continue;

      const n_qi = postings.size;
      // BM25 IDF 结合技术标识符 1.8 倍加权（面向芯片型号、API、协议等英文或数字代号）。
      const techBoost =
        /^[a-z][a-z\d_\-.]*$|^\d{3,}[a-z\d]*$/.test(term) && term.length >= 2 ? 1.8 : 1.0;
      const idf = Math.log((N - n_qi + 0.5) / (n_qi + 0.5) + 1.0) * techBoost;

      for (const [chunkId, freq] of postings.entries()) {
        const chunk = this.chunks.get(chunkId);
        if (!chunk) continue;
        if (allowedDocs && !allowedDocs.has(chunk.documentId)) continue;

        if (allowedLibs) {
          const libs = this.chunkLibraries.get(chunkId);
          let matches = false;
          if (libs) {
            for (const l of allowedLibs) {
              if (libs.has(l)) {
                matches = true;
                break;
              }
            }
          }
          if (!matches) continue;
        }

        const docLen = this.docLengths.get(chunkId) || 1;
        // 限制长度归一化下限为 0.75，防止极短分块因长度惩罚过轻而虚高。
        const normRatio = Math.max(0.75, docLen / avgdl);
        const tf = (freq * (k1 + 1)) / (freq + k1 * (1 - b + b * normRatio));
        const termScore = idf * tf;

        const existing = entries.get(chunkId);
        if (existing) {
          existing.score += termScore;
          existing.hits += 1;
        } else {
          entries.set(chunkId, { score: termScore, hits: 1 });
        }
      }
    }

    const results: KeywordSearchResult[] = [];
    for (const [chunkId, val] of entries.entries()) {
      results.push({ chunkId, score: val.score, matchedTerms: val.hits, queryTerms: totalQueryTerms });
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, topK);
  }

  /** 根据分块 ID 获取已索引的分块记录。 */
  public getChunk(chunkId: string): ChunkRecord | undefined {
    return this.chunks.get(chunkId);
  }

  /** 判断指定分块是否存在且位于允许的知识库范围内。 */
  public inScope(id:string,libraries?:string[]) {
    return this.chunks.has(id)&&(libraries===undefined||libraries.some(l=>this.chunkLibraries.get(id)?.has(l)));
  }

  /** 返回指定知识库范围内的全部已索引分块。 */
  public scopedChunks(libraries?:string[]) {
    return [...this.chunks.values()].filter(c=>this.inScope(c.id,libraries));
  }

  /** 当前已索引的分块总数。 */
  public get size(): number {
    return this.chunks.size;
  }
}
