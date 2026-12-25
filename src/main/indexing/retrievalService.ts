/** @fileoverview 结合关键词 BM25 与向量相似度的混合检索及案例上下文扩展服务。 */

import {caseSection,isIdentityOrResumeQuery,isResumeDocument} from '../services/projectFocus';
import { KeywordIndex } from './keywordIndex';
import { VectorIndex } from './vectorIndex';
import { RetrievalQuery, RetrievalResult, RetrievalResultItem, ChunkRecord, DocumentRecord } from '../types';

/** 检索服务依赖的文档与邻接分块查询接口。 */
export interface DocLookup {
  getDocument(id: string): DocumentRecord | null;
  getNeighborChunk?(chunkId: string, offset: number): ChunkRecord | null;
}

// 题库/面经类文档文件名匹配规则（不含“话术”，避免误将个人面试复盘归类为公共题库）。
const QUESTION_BANK_FILE_RE = /真题|题库|考点|八股|面经/;

// 英文面试提问到中文技术词汇的映射，用于跨语言关键词召回扩展。
const EN_ZH_RETRIEVAL_MAP: [RegExp, string][] = [
  [/\b(?:quantiz\w*|int8|calibrat\w*)\b/i, '量化 校准'],
  [/\b(?:challenge\w*|difficult\w*|bug\w*|issue\w*|problem\w*|bottleneck\w*|debug\w*|troubleshoot\w*|root\s+cause)\b/i, '难点 故障 排查 定位 根因 修复'],
  [/\b(?:optimiz\w*|improve\w*|latency|delay|speed|faster|slow\w*|performance)\b/i, '优化 延迟 耗时 性能'],
  [/\b(?:fps|frame\s*rate|throughput)\b/i, '帧率 吞吐'],
  [/\b(?:memory|zero[\s-]?copy|buffer|bandwidth)\b/i, '内存 零拷贝 带宽'],
  [/\b(?:accurac\w*|precision|recall|confidence|consisten\w*)\b/i, '准确率 精度 召回率 置信度 一致性'],
  [/\b(?:audio|voice|speech|wake\w*|asr|tts)\b/i, '语音 音频 唤醒'],
  [/\b(?:vision|camera|video|detect\w*|infer\w*)\b/i, '视觉 摄像头 视频 检测 推理'],
  [/\b(?:sms|message|text\s+classif\w*)\b/i, '短信 分类'],
  [/\b(?:intern|internship)\b/i, '实习'],
  [/\b(?:education|university|college|school|master|bachelor|degree|major)\b/i, '教育 学校 硕士 本科 专业'],
  [/\b(?:paper\w*|publication\w*|journal|research)\b/i, '论文 研究'],
  [/\b(?:project\w*|experience|role|responsib\w*|result\w*|outcome)\b/i, '项目 经历 负责 结果']
];

// 仅在查询含连续英文单词时追加中文同义词，避免污染纯中文查询权重。
function expandBilingualQuery(query: string): string {
  if (!/[a-zA-Z]{3,}/.test(query)) return query;
  const extras: string[] = [];
  for (const [pattern, zhTerms] of EN_ZH_RETRIEVAL_MAP) {
    if (pattern.test(query)) extras.push(zhTerms);
  }
  return extras.length > 0 ? `${query} ${extras.join(' ')}` : query;
}

/** 编排 BM25 关键词检索、向量检索、RRF 融合与案例级上下文扩展的混合检索服务。 */
export class RetrievalService {
  private keywordIndex: KeywordIndex;
  private vectorIndex: VectorIndex;
  private docLookup: DocLookup;

  constructor(keywordIndex: KeywordIndex, vectorIndex: VectorIndex, docLookup: DocLookup) {
    this.keywordIndex = keywordIndex;
    this.vectorIndex = vectorIndex;
    this.docLookup = docLookup;
  }

  /** 列出当前知识库与文档范围下可供聚焦的项目文档摘要及根标题。 */
  public projects(libraryIds?:string[], allowedDocumentIds?:string[]) {
    const allowedSet=allowedDocumentIds!==undefined?new Set(allowedDocumentIds):undefined;
    const chunks=this.keywordIndex.scopedChunks(libraryIds).filter(c=>!allowedSet||allowedSet.has(c.documentId));
    return [...new Set(chunks.map(c=>c.documentId))].map(id=>{
      const doc=this.docLookup.getDocument(id);
      const docChunks=chunks.filter(c=>c.documentId===id).sort((a,b)=>a.ordinal-b.ordinal);
      const firstRoot=docChunks[0]?.sectionPath?.split(' > ')[0]?.trim()||'';
      const isDocTitle=!!firstRoot&&!/^(?:正文|全文|目录|第\s*\d+\s*页|[一二三四五六七八九十\d]+[、.．\s]|第[一二三四五六七八九十\d]+[章节部分])/.test(firstRoot);
      return {id,fileName:doc?.fileName||id,fileType:doc?.fileType,headings:isDocTitle?[firstRoot]:[]};
    });
  }

  /**
   * 执行混合检索并返回经 RRF 融合与案例邻接扩展后的证据片段。
   *
   * 当 `libraryIds`、`allowedDocumentIds` 显式为空，或指定文档与允许范围交集为空时短路返回空结果。
   */
  public async retrieve(
    req: RetrievalQuery,
    queryVector?: number[] | Float32Array
  ): Promise<RetrievalResult> {
    const startTime = Date.now();

    // 显式传入空范围数组表示可检索目标为 0，直接短路避免无意义打分。
    if ((req.libraryIds !== undefined && req.libraryIds.length === 0) ||
        (req.allowedDocumentIds !== undefined && req.allowedDocumentIds.length === 0)) {
      return {
        query: req.query,
        items: [],
        totalCandidates: 0,
        latencyMs: 0
      };
    }

    const allowedSet = req.allowedDocumentIds !== undefined ? new Set(req.allowedDocumentIds) : undefined;
    const explicitDocIds = req.documentIds?.length
      ? (allowedSet ? req.documentIds.filter(id => allowedSet.has(id)) : req.documentIds)
      : undefined;
    if (req.documentIds?.length && explicitDocIds && explicitDocIds.length === 0) {
      return {
        query: req.query,
        items: [],
        totalCandidates: 0,
        latencyMs: 0
      };
    }
    const hasExplicitProjectFocus = !!(explicitDocIds && explicitDocIds.length > 0);
    const effectiveDocFilter = hasExplicitProjectFocus ? explicitDocIds : (allowedSet ? [...allowedSet] : undefined);

    const topKCandidates = Math.max(30, req.topK ?? 8);
    const libraryIds = req.libraryIds;
    const identityQuery = isIdentityOrResumeQuery(req.query);
    const isGeneralConcept = req.intent === 'general_tech' || (
      !hasExplicitProjectFocus &&
      !identityQuery &&
      !/你|你们|我|我们|简历|项目|实习|当时|刚才|\b(?:your|yourself|resume|internship|in\s+this\s+project)\b/i.test(req.query) &&
      (/(?:什么是|什么叫|解释一下|请解释)/.test(req.query) ||
        /(?:有什么区别|的区别是什么|和.+的区别)\s*[？?]?$/m.test(req.query.trim()) ||
        /^(?:what\s+(?:is|are)\b|explain\b|(?:what\s+is\s+the\s+)?difference\s+between\b)/i.test(req.query.trim()))
    );
    const roleHint = [req.targetRole?.trim(), req.jobDescription?.trim().slice(0, 140)].filter(Boolean).join(' ');
    const kwQuery = identityQuery
      ? `${req.query} 个人简历 自我介绍 候选人 工作方向 主要职责 项目经历 教育 实习 ${roleHint || '工程师 技术方向'}`.trim()
      : isGeneralConcept
        ? req.query
        : expandBilingualQuery(req.query);

    // 1. 候选召回：关键词 BM25、可选岗位线索检索与向量相似度检索。
    const kwResults = this.keywordIndex.search(kwQuery, libraryIds, topKCandidates, effectiveDocFilter);
    const roleRankMap = new Map<string, number>();
    const roleScoreMap = new Map<string, number>();
    let maxRoleScore = 0;
    if (roleHint && !isGeneralConcept && !hasExplicitProjectFocus) {
      this.keywordIndex.search(roleHint, libraryIds, topKCandidates, effectiveDocFilter)
        .forEach((r, idx) => {
          if (r.score >= 0.45) {
            roleRankMap.set(r.chunkId, idx + 1);
            roleScoreMap.set(r.chunkId, r.score);
            if (r.score > maxRoleScore) maxRoleScore = r.score;
          }
        });
    }
    let vecResults: { chunkId: string; score: number }[] = [];

    if (queryVector && this.vectorIndex.size > 0) {
      try {
        const allowedChunkIds = effectiveDocFilter?.length
          ? new Set(this.keywordIndex.scopedChunks(libraryIds).filter(c => effectiveDocFilter.includes(c.documentId)).map(c => c.id))
          : undefined;
        vecResults = this.vectorIndex.search(queryVector, libraryIds, topKCandidates, allowedChunkIds);
      } catch (err) {
        console.warn('Vector search warning:', err);
      }
    }

    // 2. 记录各路召回的名次与原始得分，供 RRF 融合计算。
    const kwRankMap = new Map<string, number>();
    const kwScoreMap = new Map<string, number>();
    const kwMatchedMap = new Map<string, number>();
    let kwQueryTerms = 0;
    kwResults.forEach((r, idx) => {
      kwRankMap.set(r.chunkId, idx + 1);
      kwScoreMap.set(r.chunkId, r.score);
      kwMatchedMap.set(r.chunkId, r.matchedTerms ?? 1);
      if (r.queryTerms) kwQueryTerms = r.queryTerms;
    });

    const vecRankMap = new Map<string, number>();
    const vecScoreMap = new Map<string, number>();
    vecResults.forEach((r, idx) => {
      vecRankMap.set(r.chunkId, idx + 1);
      vecScoreMap.set(r.chunkId, r.score);
    });

    // 3. 倒数排名融合（RRF，常数 k=60）并叠加文档权威度与意图加权。
    const k = 60;
    const allChunkIds = new Set<string>([...kwRankMap.keys(), ...vecRankMap.keys()]);
    const openPersonalExperienceQuery = !hasExplicitProjectFocus && !isGeneralConcept &&
      (identityQuery || /你|你们|我|我们|简历|项目|经历|实习|工作|负责|做过|案例|优势|成果|难点|挑战|\b(?:your\s+(?:project|projects|experience|internship|role|work|resume)|in\s+your\s+project|biggest\s+challenge|challenge\s+you|bug\s+you|problem\s+you)\b/i.test(req.query));
    if (openPersonalExperienceQuery && roleRankMap.size > 0 && allChunkIds.size < 4) {
      for (const [cid, rank] of roleRankMap) {
        if (rank <= 6) allChunkIds.add(cid);
      }
    }
    if ((identityQuery || (openPersonalExperienceQuery && allChunkIds.size === 0)) && !hasExplicitProjectFocus) {
      const perResumeCount = new Map<string, number>();
      const scopedAll = this.keywordIndex.scopedChunks(libraryIds)
        .filter(c => !allowedSet || allowedSet.has(c.documentId))
        .sort((a, b) => a.ordinal - b.ordinal);
      const resumeChunks = scopedAll.filter(c => {
        const d = this.docLookup.getDocument(c.documentId);
        return isResumeDocument({ fileName: d?.fileName || c.documentId, fileType: d?.fileType });
      });
      const fallbackPool = resumeChunks.length > 0 ? resumeChunks : (allowedSet ? scopedAll.filter(c => {
        const d = this.docLookup.getDocument(c.documentId);
        return !QUESTION_BANK_FILE_RE.test(d?.fileName || '');
      }) : []);
      for (const rc of fallbackPool) {
        const seenForDoc = perResumeCount.get(rc.documentId) || 0;
        if (seenForDoc < 3) {
          allChunkIds.add(rc.id);
          perResumeCount.set(rc.documentId, seenForDoc + 1);
        }
      }
    }

    const fusedItems: RetrievalResultItem[] = [];
    const resumeIntent = identityQuery || /自我介绍|个人介绍|教育|学校|大学|本科|硕士|学院|专业|论文|期刊|实习|\b(?:resume|education|university|college|master|bachelor|paper|publication|internship)\b/i.test(req.query);
    const hasMdKeywordHit = [...kwRankMap.keys()].some(cid => {
      const ch = this.keywordIndex.getChunk(cid);
      const d = ch ? this.docLookup.getDocument(ch.documentId) : null;
      return d?.fileType === 'md' || /\.md$/i.test(d?.fileName || '');
    });

    for (const chunkId of allChunkIds) {
      const chunk = this.keywordIndex.getChunk(chunkId);
      if (!chunk || !this.keywordIndex.inScope(chunkId,libraryIds) ||
          (allowedSet && !allowedSet.has(chunk.documentId)) ||
          (hasExplicitProjectFocus && !explicitDocIds!.includes(chunk.documentId))) continue;

      const doc = this.docLookup.getDocument(chunk.documentId);
      const fileName = doc?.fileName || '未知文档';
      const isMd = doc?.fileType === 'md' || /\.md$/i.test(fileName);
      const isPdf = doc?.fileType === 'pdf' || /\.pdf$/i.test(fileName);
      const isResumeDoc = isResumeDocument({ fileName, fileType: doc?.fileType });
      const isQuestionBank = QUESTION_BANK_FILE_RE.test(fileName);

      const kwRank = kwRankMap.get(chunkId);
      const vecRank = vecRankMap.get(chunkId);
      const vecScore = vecScoreMap.get(chunkId) || 0;
      const roleRank = roleRankMap.get(chunkId);

      // 开放范围向量噪声保护：无关键词和岗位线索命中时，过滤低相似度向量候选以免混入无关项目。
      if (!hasExplicitProjectFocus && !kwRank && !roleRank && !(identityQuery && (isResumeDoc || !!allowedSet)) && !(openPersonalExperienceQuery && isResumeDoc)) {
        const minVec = kwResults.length === 0 ? 0.46 : 0.35;
        if (vecScore < minVec) continue;
      }

      // 通用概念保护：避免仅因单个偶发词重合（如“线程”“UDP”）而拉入个人项目文档。
      if (!hasExplicitProjectFocus && isGeneralConcept && !isQuestionBank) {
        const matchedTerms = kwMatchedMap.get(chunkId) || 0;
        const queryTerms = kwQueryTerms || 1;
        const hasVectors = !!(queryVector && this.vectorIndex.size > 0);
        if (queryTerms >= 2 && matchedTerms < 2 && (!hasVectors || vecScore < 0.44)) continue;
        if (queryTerms < 2 && ((hasVectors && vecScore < 0.44) || (!hasVectors && (kwScoreMap.get(chunkId) || 0) < 2.2))) continue;
      }

      const rrfKw = kwRank ? 1.0 / (k + kwRank) : 0;
      const rrfVec = vecRank ? 1.0 / (k + vecRank) : 0;
      const roleScore = roleScoreMap.get(chunkId) || 0;
      const rrfRole = roleScore > 0 && maxRoleScore > 0 && !isGeneralConcept
        ? 0.018 * (roleScore / maxRoleScore)
        : 0;
      const section=caseSection(chunk.sectionPath);
      const caseIntent=/坑|卡在哪|定位|排查|故障|异常|量化|校准|怎么确认|效果|结果|最后|\b(?:bug|issue|challenge|bottleneck|debug\w*|root\s+cause|quantiz\w*|calibrat\w*|verif\w*|result|outcome)\b/i.test(req.query);
      const authorityBoost = resumeIntent
        ? (isResumeDoc ? 0.025 + (identityQuery && chunk.ordinal <= 2 ? 0.015 : 0) : 0)
        : (isMd ? 0.006 : (isPdf && hasMdKeywordHit ? -0.003 : 0));
      // 综合得分 = RRF(关键词) + RRF(向量) + 岗位相关性加分 + 权威度加分 + 案例/聚焦章节加分。
      const rrfScore = rrfKw + rrfVec + rrfRole + authorityBoost + (section&&caseIntent?0.04:0) + (req.focusSection&&section===req.focusSection?0.1:0);

      fusedItems.push({
        chunkId,
        documentId: chunk.documentId,
        fileName,
        sectionPath: chunk.sectionPath,
        pageStart: chunk.pageStart,
        pageEnd: chunk.pageEnd,
        text: chunk.text,
        keywordScore: kwScoreMap.get(chunkId) || 0,
        keywordRank: kwRank,
        vectorScore: vecScoreMap.get(chunkId) || 0,
        vectorRank: vecRank,
        rrfScore
      });
    }

    fusedItems.sort((a, b) => b.rrfScore - a.rrfScore);

    // 显式指定多个目标文档时采用轮询交错选取种子，避免单一文档挤占全部上下文预算。
    const targetCap = Math.max(1, req.topK ?? 8);
    let seeds: RetrievalResultItem[];
    const multiDocRequest = hasExplicitProjectFocus && explicitDocIds!.length > 1;
    if (multiDocRequest) {
      const byDoc = new Map<string, RetrievalResultItem[]>();
      for (const docId of explicitDocIds!) byDoc.set(docId, []);
      for (const item of fusedItems) {
        if (!byDoc.has(item.documentId)) byDoc.set(item.documentId, []);
        byDoc.get(item.documentId)!.push(item);
      }
      const interleaved: RetrievalResultItem[] = [];
      const pickedIds = new Set<string>();
      for (let round = 0; round < 2; round++) {
        for (const list of byDoc.values()) {
          if (list[round] && !pickedIds.has(list[round].chunkId)) {
            interleaved.push(list[round]);
            pickedIds.add(list[round].chunkId);
          }
        }
      }
      const cap = Math.max(targetCap, explicitDocIds!.length * 2);
      for (const item of fusedItems) {
        if (interleaved.length >= cap) break;
        if (!pickedIds.has(item.chunkId)) {
          interleaved.push(item);
          pickedIds.add(item.chunkId);
        }
      }
      seeds = interleaved;
    } else {
      seeds = fusedItems.slice(0, targetCap);
    }

    // 案例是不可拆分的证据单元：优先在同一章节内补全诊断与结果，而不是用文档多样性替换成无关项目内容。
    const finalItems:RetrievalResultItem[]=[];const seen=new Set<string>();const omitted:string[]=[];const handled=new Set<string>();
    const budget=req.maxContextChars??10000;let used=0;
    const distinctSeedDocs=new Set(seeds.map(s=>s.documentId)).size;
    const neighborRadius=multiDocRequest&&distinctSeedDocs>1?4:16;
    for(const seed of seeds){
      if(seen.has(seed.chunkId))continue;
      const section=caseSection(seed.sectionPath);
      const groupId=seed.documentId+'::'+(section||seed.chunkId);if(handled.has(groupId))continue;handled.add(groupId);
      const group=[seed];
      if(section&&this.docLookup.getNeighborChunk){
        for(const direction of [-1,1])for(let n=1;n<=neighborRadius;n++){
          const chunk=this.docLookup.getNeighborChunk(seed.chunkId,n*direction);
          if(!chunk||chunk.documentId!==seed.documentId||caseSection(chunk.sectionPath)!==section)break;
          if(!this.keywordIndex.inScope(chunk.id,libraryIds))continue;
          if(n===neighborRadius){const more=this.docLookup.getNeighborChunk(seed.chunkId,(neighborRadius+1)*direction);if(more&&caseSection(more.sectionPath)===section)omitted.push(`${seed.fileName} / ${section}：案例超过邻接扩展范围，仍有片段未发送`);}
          group.push({...seed,chunkId:chunk.id,text:chunk.text,sectionPath:chunk.sectionPath,pageStart:chunk.pageStart,pageEnd:chunk.pageEnd,keywordRank:undefined,vectorRank:undefined});
        }
      }
      group.sort((a,b)=>(this.keywordIndex.getChunk(a.chunkId)?.ordinal??0)-(this.keywordIndex.getChunk(b.chunkId)?.ordinal??0));
      const unique=group.filter(x=>!seen.has(x.chunkId));
      const size=unique.reduce((sum,x)=>sum+x.text.length,0);
      let included=unique;
      if(size>budget-used){
        // 预算不足时赋予原始命中种子最高优先级，其次保留结论与根因片段，防止邻接背景片段挤掉核心命中。
        const priority=(item:RetrievalResultItem)=>item.chunkId===seed.chunkId?10:/结果|验证|修复/.test(item.sectionPath)?4:/根因/.test(item.sectionPath)?3:/定位|排查/.test(item.sectionPath)?2:1;
        let remaining=budget-used;included=[];
        for(const item of [...unique].sort((a,b)=>priority(b)-priority(a))){
          if(item.text.length<=remaining){included.push(item);remaining-=item.text.length;}
          else omitted.push(`${item.fileName} / ${item.sectionPath}：超过剩余预算，未发送该片段`);
        }
        included.sort((a,b)=>(this.keywordIndex.getChunk(a.chunkId)?.ordinal??0)-(this.keywordIndex.getChunk(b.chunkId)?.ordinal??0));
      }
      for(const item of included){seen.add(item.chunkId);finalItems.push({...item,caseKey:section?seed.documentId+'::'+section:undefined});used+=item.text.length;}
    }

    return {
      query: req.query,
      items: finalItems,
      omitted,
      totalCandidates: fusedItems.length,
      latencyMs: Date.now() - startTime
    };
  }
}
