/** @fileoverview 文档入库异步队列：负责并发控制、哈希去重、版本替换、切片索引与增量语义向量嵌入。 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { AppDatabase } from '../db/database';
import { KeywordIndex } from '../indexing/keywordIndex';
import { VectorIndex } from '../indexing/vectorIndex';
import { embeddingSpaceKey } from '../indexing/embeddingSpace';
import { restoreEmbeddingIndex, indexMatchesProvider } from '../indexing/embeddingLifecycle';
import { ProviderService, embeddingDimensions } from './providerService';
import { parseDocument } from '../parsers';
import { chunkDocument } from '../chunker/chunker';
import { DocumentRecord, DocumentStatus } from '../types';

/** 单个文档入库任务的运行时状态与进度信息。 */
export interface IngestionTask {
  id: string;
  filePath: string;
  fileName: string;
  libraryId: string;
  status: DocumentStatus;
  progress: number;
  error?: string;
}

/** 文档入库队列的聚合统计信息。 */
export interface IngestionStats {
  queued: number;
  processing: number;
  completed: number;
  failed: number;
  total: number;
}

/**
 * 控制文档入库并发度，并在解析、索引及向量生成过程中维持数据库与内存索引一致。
 */
export class IngestionQueue extends EventEmitter {
  private db: AppDatabase;
  private keywordIndex: KeywordIndex;
  private vectorIndex: VectorIndex;
  private storageDir: string;
  private providerService?: ProviderService;
  private queue: IngestionTask[] = [];
  private concurrency: number = 2;
  private activeCount: number = 0;
  private completedCount: number = 0;
  private failedCount: number = 0;
  private cancelledIds: Set<string> = new Set();
  private activeControllers: Map<string, AbortController> = new Map();
  private activeTasks: Map<string, IngestionTask> = new Map();
  private inFlightNames: Map<string, Promise<void>> = new Map();
  private inFlightHashes: Map<string, Promise<void>> = new Map();
  private rebuildInFlight: { key: string; promise: Promise<{ processed: number; succeeded: number }> } | null = null;

  constructor(
    db: AppDatabase,
    keywordIndex: KeywordIndex,
    vectorIndex: VectorIndex,
    storageDir: string,
    providerService?: ProviderService
  ) {
    super();
    this.db = db;
    this.keywordIndex = keywordIndex;
    this.vectorIndex = vectorIndex;
    this.storageDir = storageDir;
    this.providerService = providerService;
    fs.mkdirSync(this.storageDir, { recursive: true });
  }

  /** 注入或更新向量生成依赖的模型服务门面。 */
  public setProviderService(providerService: ProviderService) {
    this.providerService = providerService;
  }

  /** 获取当前队列在排队、处理中、已完成和失败维度的统计快照。 */
  public getStats(): IngestionStats {
    return {
      queued: this.queue.length,
      processing: this.activeCount,
      completed: this.completedCount,
      failed: this.failedCount,
      total: this.queue.length + this.activeCount + this.completedCount + this.failedCount
    };
  }

  /** 将一批本地文件加入指定知识库的入库队列，并填满可用并发槽位。 */
  public addFiles(filePaths: string[], libraryId: string): IngestionTask[] {
    const tasks: IngestionTask[] = [];
    for (const fp of filePaths) {
      const fileName = path.basename(fp);
      const taskId = `task_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const task: IngestionTask = {
        id: taskId,
        filePath: fp,
        fileName,
        libraryId,
        status: 'queued',
        progress: 0
      };
      this.queue.push(task);
      tasks.push(task);
    }
    this.safeEmit('task-updated', this.getStats());
    while (this.activeCount < this.concurrency && this.queue.length > 0) {
      void this.processNext();
    }
    return tasks;
  }

  /** 取消单个入库任务：未出队任务直接移除且不残留状态，运行中任务触发中止信号。 */
  public cancelTask(taskId: string): void {
    const idx = this.queue.findIndex(t => t.id === taskId);
    if (idx !== -1) {
      const [removed] = this.queue.splice(idx, 1);
      removed.status = 'cancelled';
      this.safeEmit('task-progress', removed);
      this.safeEmit('task-updated', this.getStats());
      return;
    }

    const controller = this.activeControllers.get(taskId);
    if (controller) {
      this.cancelledIds.add(taskId);
      controller.abort();
    }
    this.safeEmit('task-updated', this.getStats());
  }

  /** 取消指定知识库下所有排队中及运行中的入库任务。 */
  public cancelLibraryTasks(libraryId: string): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].libraryId === libraryId) {
        const [removed] = this.queue.splice(i, 1);
        removed.status = 'cancelled';
        this.safeEmit('task-progress', removed);
      }
    }

    for (const [taskId, task] of this.activeTasks.entries()) {
      if (task.libraryId === libraryId) {
        this.cancelledIds.add(taskId);
        this.activeControllers.get(taskId)?.abort();
      }
    }
    this.safeEmit('task-updated', this.getStats());
  }

  /** 清空待处理队列并立即中止所有在途入库任务。 */
  public stop(): void {
    while (this.queue.length > 0) {
      const removed = this.queue.shift()!;
      removed.status = 'cancelled';
      this.safeEmit('task-progress', removed);
    }

    for (const [taskId, controller] of this.activeControllers.entries()) {
      this.cancelledIds.add(taskId);
      controller.abort();
    }
    this.safeEmit('task-updated', this.getStats());
  }

  /**
   * 删除文档记录或解除其与单个知识库的关联。
   *
   * 当传入 `libraryId` 且该文档被多个知识库共享时，仅从该知识库解绑并保留物理副本与其他库索引；
   * 否则执行完整的托管副本删除与全库索引清理。
   */
  public deleteDocument(id: string, libraryId?: string): void {
    const document = this.db.getDocument(id);
    if (!document) return;

    if (libraryId) {
      if (!document.libraryIds.includes(libraryId) && document.libraryIds.length > 0) {
        return;
      }
      if (document.libraryIds.length > 1 && document.libraryIds.includes(libraryId)) {
        if (typeof (this.db as any).unlinkDocumentFromLibrary === 'function') {
          (this.db as any).unlinkDocumentFromLibrary(id, libraryId);
        } else {
          const remainingLibs = document.libraryIds.filter(
            lid => lid !== libraryId && !!this.db.getLibrary(lid)
          );
          if (remainingLibs.length === 0) {
            this.deleteDocument(id);
            return;
          }
          this.db.saveDocument({
            ...document,
            libraryIds: remainingLibs,
            updatedAt: Date.now()
          });
        }
        const chunks = this.db.getChunksByDocument(id);
        for (const chunk of chunks) {
          this.keywordIndex.unlinkChunkLibrary(chunk.id, libraryId);
          this.vectorIndex.unlinkChunkLibrary(chunk.id, libraryId);
        }
        return;
      }
    }

    const copyName = `${document.id}_${document.fileName}`;
    if (path.basename(copyName) !== copyName) throw new Error('文档副本路径无效');
    // 使用托管文件名而非绝对路径，确保迁移用户数据目录后仍能定位副本。
    fs.rmSync(path.join(this.storageDir, copyName), { force: true });
    const chunks = this.db.getChunksByDocument(id);
    this.db.deleteEmbeddingsByDocument(id);
    this.db.deleteDocument(id);
    for (const chunk of chunks) {
      this.keywordIndex.removeChunk(chunk.id);
      this.vectorIndex.removeVector(chunk.id);
    }
  }

  private safeEmit(event: string, ...args: unknown[]): void {
    try {
      this.emit(event, ...args);
    } catch (err) {
      console.warn(`IngestionQueue listener error on ${event}:`, err);
    }
  }

  private isTaskCancelled(taskId: string, signal?: AbortSignal): boolean {
    return Boolean(signal?.aborted) || this.cancelledIds.has(taskId);
  }

  // 在同库导入同名但不同哈希的新版本文档前，先解绑或清理旧同名文档以避免新旧双版本幽灵并存。
  private replaceStaleSameNameDocs(
    libraryId: string,
    fileName: string,
    newFileHash: string,
    keepDocId?: string
  ): void {
    const existingInLib = this.db.getDocuments(libraryId);
    for (const oldDoc of existingInLib) {
      if (
        oldDoc.fileName === fileName &&
        oldDoc.fileHash !== newFileHash &&
        oldDoc.id !== keepDocId
      ) {
        this.deleteDocument(oldDoc.id, libraryId);
      }
    }
  }

  private async processNext(): Promise<void> {
    if (this.activeCount >= this.concurrency || this.queue.length === 0) {
      return;
    }

    let task: IngestionTask | undefined;
    while (this.queue.length > 0) {
      const candidate = this.queue.shift();
      if (!candidate) break;
      if (this.cancelledIds.has(candidate.id)) {
        this.cancelledIds.delete(candidate.id);
        continue;
      }
      task = candidate;
      break;
    }

    if (!task) {
      this.safeEmit('task-updated', this.getStats());
      return;
    }

    const controller = new AbortController();
    this.activeControllers.set(task.id, controller);
    this.activeTasks.set(task.id, task);
    this.activeCount++;
    try {
      task.status = 'parsing';
      task.progress = 20;
      this.safeEmit('task-progress', task);

      await this.processTask(task, controller.signal);

      if (this.isTaskCancelled(task.id, controller.signal)) {
        task.status = 'cancelled';
        this.safeEmit('task-progress', task);
      } else {
        task.progress = 100;
        this.completedCount++;
        this.safeEmit('task-progress', task);
      }
    } catch (err: unknown) {
      if (this.isTaskCancelled(task.id, controller.signal)) {
        task.status = 'cancelled';
        this.safeEmit('task-progress', task);
      } else {
        console.error(`Error ingesting file ${task.fileName}:`, err);
        task.status = 'failed';
        task.error = err instanceof Error ? err.message : String(err || '解析失败');
        this.failedCount++;
        this.safeEmit('task-progress', task);
      }
    } finally {
      this.activeCount--;
      this.activeControllers.delete(task.id);
      this.activeTasks.delete(task.id);
      this.cancelledIds.delete(task.id);
      try {
        this.emit('task-updated', this.getStats());
      } catch (emitErr) {
        console.warn('IngestionQueue listener error on task-updated:', emitErr);
      } finally {
        void this.processNext();
      }
    }
  }

  /** 基于键值串行化异步临界区，调用方须在 finally 中释放返回的解锁函数。 */
  private async acquireKeyLock(map: Map<string, Promise<void>>, key: string): Promise<() => void> {
    const prev = map.get(key);
    let release!: () => void;
    const current = new Promise<void>(resolve => {
      release = resolve;
    });
    const chained = prev ? prev.then(() => current) : current;
    map.set(key, chained);
    if (prev) {
      await prev;
    }
    return () => {
      release();
      if (map.get(key) === chained) {
        map.delete(key);
      }
    };
  }

  private async processTask(task: IngestionTask, signal: AbortSignal): Promise<void> {
    if (this.isTaskCancelled(task.id, signal) || !this.db.getLibrary(task.libraryId)) {
      return;
    }

    // 固定按 (libraryId, fileName) -> fileHash 顺序加锁，消除同库同名并发写入双版本且杜绝死锁。
    const nameLockKey = `${task.libraryId}::${task.fileName}`;
    const releaseNameLock = await this.acquireKeyLock(this.inFlightNames, nameLockKey);

    try {
      if (this.isTaskCancelled(task.id, signal) || !this.db.getLibrary(task.libraryId)) {
        return;
      }

      const buffer = fs.readFileSync(task.filePath);
      if (this.isTaskCancelled(task.id, signal) || !this.db.getLibrary(task.libraryId)) {
        return;
      }

      const fileHash = crypto.createHash('sha256').update(buffer).digest('hex');
      const ext = path.extname(task.fileName).replace(/^\./, '').toLowerCase();
      const normExt = ext === 'markdown' ? 'md' : ext;
      const fileType = (['pdf', 'docx', 'md', 'txt'].includes(normExt) ? normExt : 'txt') as
        | 'pdf'
        | 'docx'
        | 'md'
        | 'txt';

      // 串行化相同文件哈希的并发入库任务，防止并发槽位同时穿透去重检查产生重复文档与重复向量计费。
      const releaseHashLock = await this.acquireKeyLock(this.inFlightHashes, fileHash);
      let savedPath: string | null = null;
      let createdDocId: string | null = null;
      let finalized = false;

      try {
        if (this.isTaskCancelled(task.id, signal) || !this.db.getLibrary(task.libraryId)) {
          return;
        }

        // 1. 基于 SHA-256 进行文档去重与跨知识库复用。
        const existingDoc = this.db.findDocumentByHash(fileHash);
        if (existingDoc) {
          if (!this.db.getLibrary(task.libraryId)) return;
          this.replaceStaleSameNameDocs(task.libraryId, task.fileName, fileHash, existingDoc.id);

          const refreshedExisting = this.db.getDocument(existingDoc.id);
          if (refreshedExisting) {
            const validLibIds = refreshedExisting.libraryIds.filter(lid => !!this.db.getLibrary(lid));
            if (!validLibIds.includes(task.libraryId)) {
              if (!this.db.getLibrary(task.libraryId)) return;
              validLibIds.push(task.libraryId);
            }
            if (
              validLibIds.length !== refreshedExisting.libraryIds.length ||
              !refreshedExisting.libraryIds.includes(task.libraryId)
            ) {
              refreshedExisting.libraryIds = validLibIds;
              refreshedExisting.updatedAt = Date.now();
              this.db.saveDocument(refreshedExisting);
            }

            // 此前所属库可能已被全部删除，需重建实际切片而非仅更新内存关联。
            const existingChunks = this.db.getChunksByDocument(refreshedExisting.id);
            for (const chunk of existingChunks) {
              this.keywordIndex.addChunk(chunk, refreshedExisting.libraryIds, refreshedExisting.fileName);
            }

            const activeEmbed = this.db.getActiveProfile('embed');
            const liveProfile = this.vectorIndex.getProfile();
            if (activeEmbed && existingChunks.length > 0 && !refreshedExisting.needsOcr) {
              const spaceKey = embeddingSpaceKey(activeEmbed);
              const docEmbeddings = this.db.getEmbeddingsByDocument(refreshedExisting.id);
              const matchingEmbeddings = docEmbeddings.filter(
                emb => emb.spaceKey === spaceKey && emb.model === activeEmbed.modelEmbed
              );
              const coveredIds = new Set(matchingEmbeddings.map(emb => emb.chunkId));
              const missingEmbedding = existingChunks.some(chunk => !coveredIds.has(chunk.id));

              if (missingEmbedding) {
                if (this.providerService) {
                  try {
                    task.progress = 75;
                    this.safeEmit('task-progress', task);
                    const texts = existingChunks.map(c => `${c.sectionPath}\n${c.text}`);
                    const vectors = await this.providerService.generateEmbeddings(
                      activeEmbed,
                      texts,
                      (done, total) => {
                        if (this.isTaskCancelled(task.id, signal)) return;
                        task.progress = Math.min(95, 75 + Math.floor((done / total) * 20));
                        this.safeEmit('task-progress', task);
                      },
                      signal
                    );
                    if (this.isTaskCancelled(task.id, signal)) return;

                    const latestDoc = this.db.getDocument(refreshedExisting.id);
                    if (!latestDoc) return;
                    const aliveLibs = latestDoc.libraryIds.filter(lid => !!this.db.getLibrary(lid));
                    if (aliveLibs.length === 0) return;

                    const dimensions = this.validateVectors(vectors, existingChunks.length);
                    const selected = this.db.getActiveProfile('embed');
                    if (!selected || embeddingSpaceKey(selected) !== spaceKey) {
                      throw new Error('嵌入配置已变化；未替换索引，请为当前配置重建向量');
                    }

                    this.db.saveEmbeddings(
                      existingChunks.map((chunk, i) => ({
                        chunkId: chunk.id,
                        profileId: activeEmbed.id,
                        model: activeEmbed.modelEmbed,
                        spaceKey,
                        dimensions,
                        vector: vectors[i]
                      }))
                    );
                    this.db.saveEmbeddingProfile({
                      profileId: activeEmbed.id,
                      model: activeEmbed.modelEmbed,
                      spaceKey,
                      dimensions
                    });

                    const current = this.db.getActiveProfile('embed');
                    const currentLive = this.vectorIndex.getProfile();
                    if (
                      current &&
                      embeddingSpaceKey(current) === spaceKey &&
                      indexMatchesProvider(this.vectorIndex, current) &&
                      currentLive !== null &&
                      currentLive.dimensions === dimensions
                    ) {
                      for (let i = 0; i < existingChunks.length; i++) {
                        this.vectorIndex.addVector(existingChunks[i].id, aliveLibs, vectors[i]);
                      }
                    } else {
                      restoreEmbeddingIndex(this.db, this.vectorIndex, current);
                    }

                    refreshedExisting.libraryIds = aliveLibs;
                    refreshedExisting.status =
                      current && embeddingSpaceKey(current) === spaceKey ? 'ready' : 'keyword_only';
                    refreshedExisting.errorMsg =
                      refreshedExisting.status === 'keyword_only'
                        ? '嵌入配置已变化，请为当前配置重建向量'
                        : null;
                    refreshedExisting.updatedAt = Date.now();
                    this.db.saveDocument(refreshedExisting);
                  } catch (embErr: unknown) {
                    if (this.isTaskCancelled(task.id, signal)) return;
                    const embMsg = embErr instanceof Error ? embErr.message : String(embErr || '未知错误');
                    console.warn(
                      `Backfill embedding failed for deduplicated file ${task.fileName}, fallback to keyword:`,
                      embMsg
                    );
                    const latestDoc = this.db.getDocument(refreshedExisting.id);
                    if (latestDoc) {
                      const aliveLibs = latestDoc.libraryIds.filter(lid => !!this.db.getLibrary(lid));
                      if (aliveLibs.length > 0) {
                        refreshedExisting.libraryIds = aliveLibs;
                        refreshedExisting.status = 'keyword_only';
                        refreshedExisting.errorMsg = `语义向量未生成 (${embMsg})，已启用关键词检索`;
                        refreshedExisting.updatedAt = Date.now();
                        this.db.saveDocument(refreshedExisting);
                      }
                    }
                  }
                } else if (refreshedExisting.status === 'ready') {
                  refreshedExisting.status = 'keyword_only';
                  refreshedExisting.errorMsg = '语义向量未生成，当前仅支持关键词检索';
                  refreshedExisting.updatedAt = Date.now();
                  this.db.saveDocument(refreshedExisting);
                }
              } else if (indexMatchesProvider(this.vectorIndex, activeEmbed) && liveProfile) {
                for (const emb of matchingEmbeddings) {
                  if (emb.dimensions === liveProfile.dimensions) {
                    try {
                      this.vectorIndex.addVector(emb.chunkId, refreshedExisting.libraryIds, emb.vector);
                    } catch {
                      // 忽略损坏的单条历史向量。
                    }
                  }
                }
              } else {
                restoreEmbeddingIndex(this.db, this.vectorIndex, activeEmbed);
              }
            } else {
              restoreEmbeddingIndex(this.db, this.vectorIndex, activeEmbed);
            }
            task.status = refreshedExisting.status;
            finalized = true;
            return;
          }
        }

        // 2. 先完成解析，并在落盘前复核取消标志与目标知识库存活性，避免残留孤儿文件或复活已删库。
        const parsed = await parseDocument(task.fileName, buffer);
        if (this.isTaskCancelled(task.id, signal) || !this.db.getLibrary(task.libraryId)) {
          return;
        }

        // 同库存在同名但不同哈希的旧版本文件时，先解绑或清理旧文档再写入新版本。
        this.replaceStaleSameNameDocs(task.libraryId, task.fileName, fileHash);
        if (this.isTaskCancelled(task.id, signal) || !this.db.getLibrary(task.libraryId)) {
          return;
        }

        const docId = `doc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const copyName = `${docId}_${task.fileName}`;
        if (path.basename(copyName) !== copyName) {
          throw new Error('文件名包含非法路径分隔符');
        }
        const targetPath = path.join(this.storageDir, copyName);
        fs.writeFileSync(targetPath, buffer);
        savedPath = targetPath;

        if (this.isTaskCancelled(task.id, signal) || !this.db.getLibrary(task.libraryId)) {
          return;
        }

        const docRecord: DocumentRecord = {
          id: docId,
          fileName: task.fileName,
          fileType,
          fileSize: buffer.length,
          fileHash,
          pageCount: parsed.pageCount,
          status: 'indexing',
          errorMsg: null,
          needsOcr: parsed.needsOcr,
          storagePath: targetPath,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          libraryIds: [task.libraryId]
        };

        this.db.saveDocument(docRecord);
        createdDocId = docId;

        // 3. 执行文档切片。
        task.status = 'indexing';
        task.progress = 50;
        this.safeEmit('task-progress', task);

        const chunks = chunkDocument(docId, 1, task.libraryId, parsed);
        this.db.saveChunks(chunks);

        // 4. 将切片写入关键词索引。
        for (const chunk of chunks) {
          this.keywordIndex.addChunk(chunk, docRecord.libraryIds, docRecord.fileName);
        }

        // 向量化开始前检查任务取消或目标库删除，交由外层 finally 统一回滚托管文件与半成品记录。
        if (this.isTaskCancelled(task.id, signal)) {
          return;
        }
        if (!this.db.getLibrary(task.libraryId)) {
          const cur = this.db.getDocument(docId);
          if (!cur || cur.libraryIds.every(lid => !this.db.getLibrary(lid))) {
            return;
          }
        }

        // 5. 生成语义向量嵌入（P1-01），匹配当前空间时直接增量写入内存索引以消除 O(M*N) 全量重建卡顿。
        const activeEmbedProfile = this.db.getActiveProfile('embed');
        if (this.providerService && activeEmbedProfile && chunks.length > 0) {
          try {
            task.progress = 75;
            this.safeEmit('task-progress', task);

            const texts = chunks.map(c => `${c.sectionPath}\n${c.text}`);
            const vectors = await this.providerService.generateEmbeddings(
              activeEmbedProfile,
              texts,
              (done, total) => {
                if (this.isTaskCancelled(task.id, signal)) return;
                task.progress = Math.min(95, 75 + Math.floor((done / total) * 20));
                this.safeEmit('task-progress', task);
              },
              signal
            );

            if (this.isTaskCancelled(task.id, signal)) {
              return;
            }

            const docBeforeEmbedSave = this.db.getDocument(docId);
            if (!docBeforeEmbedSave) return;
            const validLibsBeforeEmbedSave = docBeforeEmbedSave.libraryIds.filter(
              lid => !!this.db.getLibrary(lid)
            );
            if (validLibsBeforeEmbedSave.length === 0) {
              return;
            }

            const dimensions = this.validateVectors(vectors, chunks.length);
            const spaceKey = embeddingSpaceKey(activeEmbedProfile);
            // 落库前二次核对当前激活的向量空间，避免异步请求期间切换模型导致索引混写。
            const selected = this.db.getActiveProfile('embed');
            if (!selected || embeddingSpaceKey(selected) !== spaceKey) {
              throw new Error('嵌入配置已变化；未替换索引，请为当前配置重建向量');
            }

            this.db.saveEmbeddings(
              chunks.map((chunk, i) => ({
                chunkId: chunk.id,
                profileId: activeEmbedProfile.id,
                model: activeEmbedProfile.modelEmbed,
                spaceKey,
                dimensions,
                vector: vectors[i]
              }))
            );
            this.db.saveEmbeddingProfile({
              profileId: activeEmbedProfile.id,
              model: activeEmbedProfile.modelEmbed,
              spaceKey,
              dimensions
            });

            const current = this.db.getActiveProfile('embed');
            const liveProfile = this.vectorIndex.getProfile();
            if (
              current &&
              embeddingSpaceKey(current) === spaceKey &&
              indexMatchesProvider(this.vectorIndex, current) &&
              liveProfile !== null &&
              liveProfile.dimensions === dimensions
            ) {
              for (let i = 0; i < chunks.length; i++) {
                this.vectorIndex.addVector(chunks[i].id, validLibsBeforeEmbedSave, vectors[i]);
              }
            } else {
              restoreEmbeddingIndex(this.db, this.vectorIndex, current);
            }

            docRecord.status =
              current && embeddingSpaceKey(current) === spaceKey ? 'ready' : 'keyword_only';
            if (docRecord.status === 'keyword_only') {
              docRecord.errorMsg = '嵌入配置已变化，请为当前配置重建向量';
            }
          } catch (embErr: unknown) {
            if (this.isTaskCancelled(task.id, signal)) {
              return;
            }
            const embMsg = embErr instanceof Error ? embErr.message : String(embErr || '未知错误');
            console.warn(
              `Embedding generation failed for ${task.fileName}, fallback to keyword:`,
              embMsg
            );
            docRecord.status = 'keyword_only';
            docRecord.errorMsg = `语义向量未生成 (${embMsg})，已启用关键词检索`;
          }
        } else {
          docRecord.status = 'keyword_only';
          if (!activeEmbedProfile) {
            docRecord.errorMsg = '未配置向量嵌入模型，当前仅支持关键词检索';
          }
        }

        if (parsed.needsOcr) {
          docRecord.needsOcr = true;
          docRecord.errorMsg = '文档为扫描件或无有效文本图层，需 OCR 识别后方可检索';
          docRecord.status = 'keyword_only';
        }

        if (this.isTaskCancelled(task.id, signal)) {
          return;
        }

        // 回写文档状态时重新读取最新记录并过滤已删知识库，绝不复活已删知识库或已删文档。
        const currentDocument = this.db.getDocument(docId);
        if (!currentDocument) return;
        const aliveLibraryIds = currentDocument.libraryIds.filter(lid => !!this.db.getLibrary(lid));
        if (aliveLibraryIds.length === 0) {
          return;
        }
        this.db.saveDocument({
          ...docRecord,
          libraryIds: aliveLibraryIds,
          updatedAt: Date.now()
        });
        task.status = docRecord.status;
        finalized = true;
      } finally {
        // 中途抛错、取消或知识库已被删除时，统一回滚未完成 DB 记录并清理落盘副本，防止孤儿残留。
        if (!finalized) {
          if (createdDocId) {
            try {
              this.deleteDocument(createdDocId);
            } catch {
              // 删除文档记录失败时继续兜底清理物理文件。
            }
          }
          if (savedPath) {
            try {
              fs.rmSync(savedPath, { force: true });
            } catch {
              // 忽略物理文件清理异常。
            }
          }
        }
        releaseHashLock();
      }
    } finally {
      releaseNameLock();
    }
  }

  /**
   * 为指定文档或当前所有有效关联文档重建语义向量索引。
   *
   * 全量重建时自动跳过不归属任何知识库的孤儿分片，避免浪费模型 API 额度；
   * 内置并发防重入锁：相同范围（或全量在途时）直接复用在途任务，不同范围并发触发时拒绝重入。
   */
  public async rebuildEmbeddings(docId?: string): Promise<{ processed: number; succeeded: number }> {
    const scopeKey = docId ?? '__ALL__';
    if (this.rebuildInFlight) {
      if (this.rebuildInFlight.key === scopeKey || this.rebuildInFlight.key === '__ALL__') {
        return this.rebuildInFlight.promise;
      }
      throw new Error('语义向量重建正在进行中，请等待当前任务完成后重试');
    }

    const promise = this.runRebuildEmbeddings(docId);
    this.rebuildInFlight = { key: scopeKey, promise };
    try {
      return await promise;
    } finally {
      if (this.rebuildInFlight?.promise === promise) {
        this.rebuildInFlight = null;
      }
    }
  }

  private async runRebuildEmbeddings(docId?: string): Promise<{ processed: number; succeeded: number }> {
    const activeEmbedProfile = this.db.getActiveProfile('embed');
    if (!this.providerService || !activeEmbedProfile) {
      throw new Error('未配置或未激活向量模型，无法生成语义嵌入');
    }

    const linkedDocs = docId
      ? null
      : new Set(this.db.getDocumentLibraryLinks().map(l => l.documentId));
    const chunks = docId
      ? this.db.getChunksByDocument(docId)
      : this.db.getAllChunks().filter(c => linkedDocs!.has(c.documentId));

    if (chunks.length === 0) return { processed: 0, succeeded: 0 };

    const texts = chunks.map(c => `${c.sectionPath}\n${c.text}`);
    const vectors = await this.providerService.generateEmbeddings(activeEmbedProfile, texts);

    const dimensions = this.validateVectors(vectors, chunks.length);
    const spaceKey = embeddingSpaceKey(activeEmbedProfile);
    const current = this.db.getActiveProfile('embed');
    if (!current || embeddingSpaceKey(current) !== spaceKey) {
      throw new Error('重建期间嵌入配置已变化；未替换现有索引，请使用当前配置重新重建');
    }
    const retained = chunks.flatMap((chunk, i) =>
      this.db.getChunk(chunk.id)
        ? [
            {
              chunkId: chunk.id,
              profileId: activeEmbedProfile.id,
              model: activeEmbedProfile.modelEmbed,
              spaceKey,
              dimensions,
              vector: vectors[i]
            }
          ]
        : []
    );
    if (!retained.length) return { processed: chunks.length, succeeded: 0 };
    this.db.saveEmbeddings(retained);
    this.db.saveEmbeddingProfile({
      profileId: activeEmbedProfile.id,
      model: activeEmbedProfile.modelEmbed,
      spaceKey,
      dimensions
    });
    restoreEmbeddingIndex(this.db, this.vectorIndex, current);
    for (const documentId of new Set(chunks.map(c => c.documentId))) {
      const doc = this.db.getDocument(documentId);
      if (doc && !doc.needsOcr) {
        const validLibs = doc.libraryIds.filter(lid => !!this.db.getLibrary(lid));
        if (validLibs.length > 0) {
          doc.libraryIds = validLibs;
          doc.status = 'ready';
          doc.errorMsg = null;
          this.db.saveDocument(doc);
        }
      }
    }

    return { processed: chunks.length, succeeded: retained.length };
  }

  private validateVectors(vectors: number[][], expected: number): number {
    const dimensions = embeddingDimensions(vectors, expected);
    if (!dimensions) {
      throw new Error('向量响应数量、维度或数值不合法；现有索引未替换');
    }
    return dimensions;
  }
}
