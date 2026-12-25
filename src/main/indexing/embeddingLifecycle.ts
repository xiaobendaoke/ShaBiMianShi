/** @fileoverview 向量索引与当前嵌入服务配置之间的生命周期同步工具。 */

import type { AppDatabase } from '../db/database';
import type { ProviderProfile } from '../types';
import { VectorIndex } from './vectorIndex';
import { embeddingSpaceKey } from './embeddingSpace';

/** 判断当前内存向量索引是否与给定服务配置的嵌入空间一致。 */
export function indexMatchesProvider(index: VectorIndex, provider: ProviderProfile | null): boolean {
  return !!provider && index.getProfile()?.spaceKey === embeddingSpaceKey(provider);
}

/**
 * 清空并按当前服务配置从数据库恢复向量索引。
 *
 * 绝不推断旧向量的来源，也不会跨模型或跨维度回退复用。
 */
export function restoreEmbeddingIndex(db: AppDatabase, index: VectorIndex, provider: ProviderProfile | null): void {
  index.clear();
  if (!provider) return;
  const spaceKey = embeddingSpaceKey(provider);
  const saved = db.getEmbeddingProfile(spaceKey);
  const savedDimensions =
    typeof saved?.dimensions === 'number' && Number.isFinite(saved.dimensions) && saved.dimensions > 0
      ? Math.floor(saved.dimensions)
      : undefined;
  const rows = db.getAllEmbeddings({
    spaceKey,
    model: provider.modelEmbed,
    dimensions: savedDimensions
  });
  if (!rows.length) {
    if (savedDimensions !== undefined) {
      // 即使当前空间尚无向量记录，也绑定已知配置以防止后续每次检索重复全表扫描。
      index.setProfile({
        profileId: provider.id,
        model: provider.modelEmbed,
        spaceKey,
        dimensions: savedDimensions,
        createdAt: saved?.createdAt || Date.now()
      });
    }
    return;
  }
  const dimensions = savedDimensions ?? rows[0].dimensions;
  index.setProfile({
    profileId: provider.id,
    model: provider.modelEmbed,
    spaceKey,
    dimensions,
    createdAt: Date.now()
  });
  const links = new Map<string, string[]>();
  for (const link of db.getDocumentLibraryLinks()) {
    const existing = links.get(link.documentId);
    if (existing) existing.push(link.libraryId);
    else links.set(link.documentId, [link.libraryId]);
  }
  // 一次性预建分片到文档的映射表，消除恢复海量向量时的 N+1 单行查询。
  const chunkToDoc = new Map(db.getAllChunks().map(c => [c.id, c.documentId]));
  for (const row of rows) {
    // 跳过维度不一致、无对应分片或已无所属知识库关联的残留向量。
    if (row.dimensions !== dimensions) continue;
    const documentId = chunkToDoc.get(row.chunkId);
    const libraries = documentId ? links.get(documentId) : undefined;
    if (libraries?.length) {
      try {
        index.addVector(row.chunkId, libraries, row.vector);
      } catch {
        // 忽略个别零范数或数值损坏的异常持久化向量，避免阻断其余正常索引恢复。
      }
    }
  }
}

/** 确保内存向量索引与当前服务配置匹配，不匹配时触发重建。 */
export function ensureEmbeddingIndex(db: AppDatabase, index: VectorIndex, provider: ProviderProfile | null): void {
  if (!indexMatchesProvider(index, provider)) restoreEmbeddingIndex(db, index, provider);
}
