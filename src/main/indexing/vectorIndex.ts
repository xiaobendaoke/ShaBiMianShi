/** @fileoverview 基于单位归一化向量与点积计算的内存向量检索索引。 */

/** 向量检索的单条相似度结果。 */
export interface VectorSearchResult {
  chunkId: string;
  score: number;
}

/** 绑定到向量索引上的嵌入空间配置描述。 */
export interface VectorProfile {
  profileId: string;
  model: string;
  spaceKey?: string;
  dimensions: number;
  createdAt: number;
}

/** 将向量归一化为单位长度、以点积计算余弦相似度的内存索引。 */
export class VectorIndex {
  private profile: VectorProfile | null = null;
  // chunkId -> 归一化后的 Float32Array 向量
  private vectors: Map<string, Float32Array> = new Map();
  // chunkId -> 所属知识库 ID 集合，用于快速范围过滤
  private chunkLibraries: Map<string, Set<string>> = new Map();

  constructor() {}

  /** 设置当前向量索引的配置；若嵌入空间或维度发生变化则自动清空旧向量。 */
  public setProfile(profile: VectorProfile) {
    if (this.profile && (this.profile.dimensions !== profile.dimensions || this.profile.model !== profile.model || this.profile.profileId !== profile.profileId || this.profile.spaceKey !== profile.spaceKey)) {
      // 嵌入空间变化时必须清空旧向量，避免跨空间混算相似度。
      this.clear();
    }
    this.profile = profile;
  }

  /** 返回当前绑定的嵌入配置，未初始化时返回 null。 */
  public getProfile(): VectorProfile | null {
    return this.profile;
  }

  /** 校验并归一化向量后写入索引，同时记录分块所属的知识库范围。 */
  public addVector(
    chunkId: string,
    libraryIds: string[] | string,
    rawVector: number[] | Float32Array
  ) {
    if (!rawVector || !rawVector.length || Array.from(rawVector).some(v => !Number.isFinite(v))) {
      throw new Error('嵌入向量缺失或包含非有限数值');
    }

    if (!this.profile) {
      this.profile = {
        profileId: 'default',
        model: 'text-embedding-3-small',
        dimensions: rawVector.length,
        createdAt: Date.now()
      };
    }

    if (rawVector.length !== this.profile.dimensions) {
      throw new Error(
        `向量维度不匹配: 期望 ${this.profile.dimensions}, 实际 ${rawVector.length}`
      );
    }

    // 预先归一化为单位向量并校验非零有限范数，检索时余弦相似度即可直接退化为点积。
    const vec = new Float32Array(rawVector.length);
    let normSq = 0;
    for (let i = 0; i < rawVector.length; i++) {
      vec[i] = rawVector[i];
      normSq += vec[i] * vec[i];
    }
    const norm = Math.sqrt(normSq);
    if (!Number.isFinite(norm) || norm <= 1e-9) {
      throw new Error('嵌入向量范数无效或为零向量');
    }
    for (let i = 0; i < vec.length; i++) {
      vec[i] /= norm;
      if (!Number.isFinite(vec[i])) {
        throw new Error('嵌入向量归一化后包含非有限数值');
      }
    }

    this.vectors.set(chunkId, vec);

    const libSet = new Set<string>();
    if (Array.isArray(libraryIds)) {
      for (const id of libraryIds) if (id) libSet.add(id);
    } else if (libraryIds) {
      libSet.add(libraryIds);
    }
    this.chunkLibraries.set(chunkId, libSet);
  }

  /** 为分块向量追加一个所属知识库关联。 */
  public linkChunkLibrary(chunkId: string, libraryId: string) {
    let set = this.chunkLibraries.get(chunkId);
    if (!set) {
      set = new Set();
      this.chunkLibraries.set(chunkId, set);
    }
    set.add(libraryId);
  }

  /** 解除分块向量与指定知识库的关联；若不再归属任何知识库则同步清理该向量。 */
  public unlinkChunkLibrary(chunkId: string, libraryId: string) {
    const set = this.chunkLibraries.get(chunkId);
    if (set) {
      set.delete(libraryId);
      if (set.size === 0) {
        this.removeVector(chunkId);
      }
    }
  }

  /** 移除指定知识库关联，并清理不再属于任何知识库的孤立向量。 */
  public removeLibrary(libraryId: string) {
    const toRemove: string[] = [];
    for (const [chunkId, set] of this.chunkLibraries.entries()) {
      set.delete(libraryId);
      if (set.size === 0) {
        toRemove.push(chunkId);
      }
    }
    for (const chunkId of toRemove) {
      this.removeVector(chunkId);
    }
  }

  /** 删除指定分块对应的向量及范围关联。 */
  public removeVector(chunkId: string) {
    this.vectors.delete(chunkId);
    this.chunkLibraries.delete(chunkId);
  }

  /** 清空全部向量、范围关联及当前嵌入配置。 */
  public clear() {
    this.vectors.clear();
    this.chunkLibraries.clear();
    this.profile = null;
  }

  /** 按余弦相似度（归一化点积）检索 Top-K 分块向量。 */
  public search(
    queryVector: number[] | Float32Array,
    allowedLibraryIds?: string[],
    topK: number = 30,
    allowedChunkIds?: Set<string>
  ): VectorSearchResult[] {
    const k = Math.floor(topK);
    if (!Number.isFinite(k) || k <= 0) {
      return [];
    }

    // 显式传入空数组表示未选择任何知识库，直接短路返回空结果。
    if (allowedLibraryIds !== undefined && allowedLibraryIds.length === 0) {
      return [];
    }

    if (!this.profile || this.vectors.size === 0) return [];
    if (!queryVector || queryVector.length === 0) return [];

    if (queryVector.length !== this.profile.dimensions) {
      throw new Error(
        `查询向量维度不匹配: 期望 ${this.profile.dimensions}, 实际 ${queryVector.length}`
      );
    }

    // 与入库向量保持一致，对查询向量做有限性与范数校验并执行单位归一化。
    const qVec = new Float32Array(queryVector.length);
    let normSq = 0;
    for (let i = 0; i < queryVector.length; i++) {
      const val = queryVector[i];
      if (!Number.isFinite(val)) return [];
      qVec[i] = val;
      normSq += qVec[i] * qVec[i];
    }
    const qNorm = Math.sqrt(normSq);
    if (!Number.isFinite(qNorm) || qNorm <= 1e-9) {
      return [];
    }
    for (let i = 0; i < qVec.length; i++) {
      qVec[i] /= qNorm;
      if (!Number.isFinite(qVec[i])) return [];
    }

    const d = this.profile.dimensions;
    const allowedLibs =
      allowedLibraryIds && allowedLibraryIds.length > 0 ? new Set(allowedLibraryIds) : null;
    const topResults: VectorSearchResult[] = [];
    let minTopScore = -Infinity;

    for (const [chunkId, v] of this.vectors.entries()) {
      if (allowedChunkIds && !allowedChunkIds.has(chunkId)) continue;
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

      let dot = 0;
      for (let i = 0; i < d; i++) {
        dot += qVec[i] * v[i];
      }
      if (!Number.isFinite(dot)) continue;

      // 原地维护有序 Top-K 切片，避免对全量候选排序。
      if (topResults.length < k) {
        topResults.push({ chunkId, score: dot });
        if (topResults.length === k) {
          topResults.sort((a, b) => b.score - a.score);
          minTopScore = topResults[k - 1].score;
        }
      } else if (dot > minTopScore) {
        let pos = topResults.length - 1;
        while (pos > 0 && topResults[pos - 1].score < dot) {
          topResults[pos] = topResults[pos - 1];
          pos--;
        }
        topResults[pos] = { chunkId, score: dot };
        minTopScore = topResults[k - 1].score;
      }
    }

    if (topResults.length < k) {
      topResults.sort((a, b) => b.score - a.score);
    }
    return topResults;
  }

  /** 当前已索引的向量总数。 */
  public get size(): number {
    return this.vectors.size;
  }
}
