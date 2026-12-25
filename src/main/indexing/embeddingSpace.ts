/** @fileoverview 计算嵌入向量空间标识，用于隔离不同模型、端点或文本版本的向量。 */

import crypto from 'crypto';
import type { ProviderProfile } from '../types';

/** 嵌入文本结构版本号；每次调整送入嵌入模型的文本格式时必须递增。 */
export const EMBEDDING_TEXT_VERSION = 'section-text-v1';

/** 根据服务配置与嵌入文本版本计算稳定的 SHA-256 空间键。 */
export function embeddingSpaceKey(profile: ProviderProfile): string {
  let endpoint = profile.baseUrl.trim().replace(/\/+$/, '');
  try {
    const url = new URL(endpoint);
    // 将裸根路径规范化为 /v1，避免同一端点因写法差异生成不同空间键。
    if (url.pathname === '/') url.pathname = '/v1';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '');
    endpoint = url.toString().replace(/\/+$/, '');
  } catch { /* 无效的已保存端点不会与其他服务配置的向量空间冲突。 */ }
  return crypto.createHash('sha256').update(JSON.stringify({
    providerId: profile.id,
    protocol: profile.protocol,
    endpoint,
    model: profile.modelEmbed.trim(),
    textVersion: EMBEDDING_TEXT_VERSION
  })).digest('hex');
}
