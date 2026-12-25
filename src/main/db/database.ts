/** @fileoverview 基于 better-sqlite3 的本地 SQLite 持久化层，管理知识库、文档分片、向量、会话记忆与配置。 */

import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import {
  Library,
  DocumentRecord,
  ChunkRecord,
  ProviderProfile,
  ProviderRole,
  SessionRecord,
  TurnRecord,
  CitationSnapshot
} from '../types';

/**
 * 安全解析 JSON 字符串；为空、格式损坏或结构类型与默认值不匹配时回退到默认值。
 *
 * @param raw 待解析的原始 JSON 文本。
 * @param fallback 解析失败或为空时的回退值。
 * @returns 解析结果或回退值。
 */
function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || parsed === undefined) return fallback;
    if (Array.isArray(fallback)) {
      return Array.isArray(parsed) ? (parsed as unknown as T) : fallback;
    }
    if (fallback !== null && typeof fallback === 'object') {
      return typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : fallback;
    }
    return parsed as T;
  } catch {
    return fallback;
  }
}

/** 应用本地数据库访问封装，负责 schema 初始化、增量迁移与业务实体读写。 */
export class AppDatabase {
  private db: Database.Database;

  /**
   * 打开或创建 SQLite 数据库并执行事务化 schema 初始化。
   *
   * @param dbPath 数据库文件路径；父目录不存在时会自动创建。
   */
  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    // 拒绝打开高于当前应用支持的 schema 版本，避免误执行降级写入损坏数据。
    if ((this.db.pragma('user_version', {simple:true}) as number) > 2) {
      this.db.close();
      throw Error('数据库来自更新版本，请使用最新应用打开；未执行降级迁移');
    }
    this.db.transaction(() => this.initSchema())();
  }

  /** 创建基础表结构并执行幂等的增量迁移至 schema 版本 2。 */
  private initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS libraries (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        doc_count INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        file_name TEXT NOT NULL,
        file_type TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        file_hash TEXT NOT NULL,
        page_count INTEGER,
        status TEXT NOT NULL,
        error_msg TEXT,
        needs_ocr INTEGER DEFAULT 0,
        storage_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_docs_hash ON documents(file_hash);

      CREATE TABLE IF NOT EXISTS document_library_links (
        document_id TEXT NOT NULL,
        library_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (document_id, library_id),
        FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE,
        FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        document_version INTEGER DEFAULT 1,
        library_id TEXT NOT NULL,
        section_path TEXT NOT NULL,
        page_start INTEGER,
        page_end INTEGER,
        ordinal INTEGER NOT NULL,
        source_start INTEGER NOT NULL,
        source_end INTEGER NOT NULL,
        text TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        token_estimate INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(document_id);
      CREATE INDEX IF NOT EXISTS idx_chunks_lib ON chunks(library_id);

      CREATE TABLE IF NOT EXISTS embeddings (
        chunk_id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        model TEXT DEFAULT '',
        dimensions INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (chunk_id) REFERENCES chunks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS provider_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT DEFAULT 'openai',
        base_url TEXT NOT NULL,
        model_chat TEXT NOT NULL,
        model_embed TEXT NOT NULL,
        model_vision TEXT NOT NULL,
        model_asr TEXT NOT NULL,
        timeout_ms INTEGER DEFAULT 30000,
        is_active INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        library_ids_json TEXT NOT NULL,
        strategy TEXT DEFAULT 'docs_and_general',
        prompt_style TEXT DEFAULT 'standard',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        status TEXT NOT NULL,
        hallucinated_numbers TEXT,
        citation_warning TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS answer_citations (
        id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL,
        citation_index INTEGER NOT NULL,
        chunk_id TEXT,
        document_id TEXT NOT NULL,
        document_version INTEGER DEFAULT 1,
        file_name TEXT NOT NULL,
        page INTEGER,
        section_path TEXT NOT NULL,
        snippet TEXT NOT NULL,
        full_text TEXT,
        is_verified INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (turn_id) REFERENCES turns(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    for (const table of ['sessions', 'turns']) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as {name: string}[];
      if (!columns.some(c => c.name === 'metadata_json')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'`);
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS session_memory (session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL, FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS transcripts (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, payload TEXT NOT NULL, FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE)`);
    // 幂等补建高频查询索引，加速会话轮次、引用快照、转写记录与知识库关联读取。
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_turns_session_created ON turns(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_cites_turn_idx ON answer_citations(turn_id, citation_index);
      CREATE INDEX IF NOT EXISTS idx_transcripts_session ON transcripts(session_id);
      CREATE INDEX IF NOT EXISTS idx_doc_lib_links_lib ON document_library_links(library_id);
    `);
    // 启动时将上次进程异常中断遗留的排队或流式轮次标记为错误，避免界面卡在生成中。
    this.db.prepare("UPDATE turns SET status = 'error' WHERE status IN ('queued', 'streaming')").run();
    // 增量 schema 迁移：幂等补齐历史库缺失的列，完成后将 user_version 推进至 2。
    const embeddingColumns = this.db.prepare('PRAGMA table_info(embeddings)').all() as { name: string }[];
    if (!embeddingColumns.some(c => c.name === 'space_key')) {
      this.db.exec("ALTER TABLE embeddings ADD COLUMN space_key TEXT NOT NULL DEFAULT ''");
    }
    // SQLite 不支持 ADD COLUMN IF NOT EXISTS，此处通过忽略已存在列异常实现幂等迁移。
    try {
      this.db.exec(`ALTER TABLE embeddings ADD COLUMN model TEXT DEFAULT ''`);
    } catch (_) {}
    try {
      this.db.exec(`ALTER TABLE turns ADD COLUMN hallucinated_numbers TEXT`);
    } catch (_) {}
    try {
      this.db.exec(`ALTER TABLE turns ADD COLUMN citation_warning TEXT`);
    } catch (_) {}
    try {
      this.db.exec(`ALTER TABLE answer_citations ADD COLUMN document_version INTEGER DEFAULT 1`);
    } catch (_) {}
    try {
      this.db.exec(`ALTER TABLE answer_citations ADD COLUMN full_text TEXT`);
    } catch (_) {}
    try {
      this.db.exec(`ALTER TABLE answer_citations ADD COLUMN is_verified INTEGER DEFAULT 0`);
    } catch (_) {}
    this.db.pragma('user_version = 2');
  }

  // --- 知识库操作 ---

  /** 按创建时间升序返回全部知识库及其关联文档数量。 */
  public getLibraries(): Library[] {
    const rows = this.db.prepare(`
      SELECT l.*, (SELECT COUNT(*) FROM document_library_links dll WHERE dll.library_id = l.id) as doc_count 
      FROM libraries l ORDER BY l.created_at ASC
    `).all() as any[];
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      description: r.description,
      docCount: r.doc_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  /**
   * 按 ID 查询单个知识库。
   *
   * @param id 知识库 ID。
   * @returns 匹配的知识库记录；不存在时返回 null。
   */
  public getLibrary(id: string): Library | null {
    const r = this.db.prepare(`
      SELECT l.*, (SELECT COUNT(*) FROM document_library_links dll WHERE dll.library_id = l.id) as doc_count 
      FROM libraries l WHERE l.id = ?
    `).get(id) as any;
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      docCount: r.doc_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  /** 新增或更新知识库元数据（按 ID 幂等写入）。 */
  public saveLibrary(lib: Library) {
    this.db.prepare(`
      INSERT INTO libraries (id, name, description, doc_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        updated_at = excluded.updated_at
    `).run(lib.id, lib.name, lib.description, lib.docCount, lib.createdAt, lib.updatedAt);
  }

  /**
   * 在事务内删除知识库，清理不再关联任何知识库的孤儿文档记录，并同步更新会话引用。
   *
   * @param id 待删除的知识库 ID。
   * @returns 本次一并清理的孤儿文档 ID 列表。
   */
  public deleteLibrary(id: string): string[] {
    return this.db.transaction(() => {
      const linkedDocs = this.db
        .prepare('SELECT document_id FROM document_library_links WHERE library_id = ?')
        .all(id) as { document_id: string }[];
      this.db.prepare(`DELETE FROM document_library_links WHERE library_id = ?`).run(id);
      this.db.prepare(`DELETE FROM libraries WHERE id = ?`).run(id);

      // 找出不再关联任何知识库的孤儿文档，一并清理其向量、分片与文档记录。
      const orphanDocIds: string[] = [];
      const countLinksStmt = this.db.prepare(
        'SELECT COUNT(*) as cnt FROM document_library_links WHERE document_id = ?'
      );
      const deleteEmbeddingsStmt = this.db.prepare(
        'DELETE FROM embeddings WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)'
      );
      const deleteChunksStmt = this.db.prepare('DELETE FROM chunks WHERE document_id = ?');
      const deleteDocStmt = this.db.prepare('DELETE FROM documents WHERE id = ?');

      for (const { document_id: docId } of linkedDocs) {
        const row = countLinksStmt.get(docId) as { cnt: number } | undefined;
        if (!row || row.cnt === 0) {
          orphanDocIds.push(docId);
          deleteEmbeddingsStmt.run(docId);
          deleteChunksStmt.run(docId);
          deleteDocStmt.run(docId);
        }
      }

      // 同步清理所有会话中已删除的知识库作用域及孤儿文档引用。
      const orphanSet = new Set(orphanDocIds);
      const sessions = this.getSessions();
      for (const s of sessions) {
        let changed = false;
        if (s.libraryIds && s.libraryIds.includes(id)) {
          s.libraryIds = s.libraryIds.filter(lid => lid !== id);
          changed = true;
        }
        if (orphanSet.size > 0 && s.documentIds && s.documentIds.some(did => orphanSet.has(did))) {
          s.documentIds = s.documentIds.filter(did => !orphanSet.has(did));
          changed = true;
        }
        if (changed) {
          s.updatedAt = Date.now();
          this.saveSession(s);
        }
      }
      return orphanDocIds;
    })();
  }

  // --- 文档操作 ---

  /** 在事务内幂等保存文档记录，并仅对已存在的知识库建立关联与刷新计数。 */
  public saveDocument(doc: DocumentRecord) {
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO documents (id, file_name, file_type, file_size, file_hash, page_count, status, error_msg, needs_ocr, storage_path, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          file_name = excluded.file_name,
          file_type = excluded.file_type,
          file_size = excluded.file_size,
          file_hash = excluded.file_hash,
          page_count = excluded.page_count,
          status = excluded.status,
          error_msg = excluded.error_msg,
          needs_ocr = excluded.needs_ocr,
          storage_path = excluded.storage_path,
          updated_at = excluded.updated_at
      `).run(
        doc.id,
        doc.fileName,
        doc.fileType,
        doc.fileSize,
        doc.fileHash,
        doc.pageCount,
        doc.status,
        doc.errorMsg,
        doc.needsOcr ? 1 : 0,
        doc.storagePath,
        doc.createdAt,
        doc.updatedAt
      );

      // 仅向 libraries 表中真实存在的知识库建立关联，杜绝在途入库复活已删除知识库。
      const prevLinks = this.db
        .prepare('SELECT library_id FROM document_library_links WHERE document_id = ?')
        .all(doc.id) as { library_id: string }[];
      const affectedLibIds = new Set<string>(prevLinks.map(l => l.library_id));

      this.db.prepare(`DELETE FROM document_library_links WHERE document_id = ?`).run(doc.id);
      const hasLibStmt = this.db.prepare('SELECT 1 FROM libraries WHERE id = ?');
      const insertLinkStmt = this.db.prepare(`
        INSERT OR IGNORE INTO document_library_links (document_id, library_id, created_at)
        VALUES (?, ?, ?)
      `);
      const now = Date.now();
      for (const libId of doc.libraryIds) {
        if (!libId || !hasLibStmt.get(libId)) continue;
        insertLinkStmt.run(doc.id, libId, now);
        affectedLibIds.add(libId);
      }

      const updateCountStmt = this.db.prepare(`
        UPDATE libraries
        SET doc_count = (SELECT COUNT(*) FROM document_library_links WHERE library_id = ?),
            updated_at = ?
        WHERE id = ?
      `);
      for (const libId of affectedLibIds) {
        updateCountStmt.run(libId, now, libId);
      }
    })();
  }

  /**
   * 在事务内解除指定文档与单个知识库的关联，并刷新该知识库的文档计数与更新时间。
   * 若剩余关联为空不会自动删除文档本体，交由调用方决定是否执行孤儿清理。
   *
   * @param docId 文档 ID。
   * @param libraryId 待解除关联的知识库 ID。
   * @returns 该文档剩余关联的知识库 ID 列表。
   */
  public unlinkDocumentFromLibrary(docId: string, libraryId: string): string[] {
    return this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM document_library_links WHERE document_id = ? AND library_id = ?')
        .run(docId, libraryId);
      const now = Date.now();
      this.db
        .prepare(`
          UPDATE libraries
          SET doc_count = (SELECT COUNT(*) FROM document_library_links WHERE library_id = ?),
              updated_at = ?
          WHERE id = ?
        `)
        .run(libraryId, now, libraryId);
      const remaining = this.db
        .prepare('SELECT library_id FROM document_library_links WHERE document_id = ?')
        .all(docId) as { library_id: string }[];
      return remaining.map(r => r.library_id);
    })();
  }

  /**
   * 按 ID 查询文档记录及其关联的知识库 ID 列表。
   *
   * @param id 文档 ID。
   * @returns 文档记录；不存在时返回 null。
   */
  public getDocument(id: string): DocumentRecord | null {
    const r = this.db.prepare(`SELECT * FROM documents WHERE id = ?`).get(id) as any;
    if (!r) return null;
    const links = this.db.prepare(`SELECT library_id FROM document_library_links WHERE document_id = ?`).all(id) as any[];
    return {
      id: r.id,
      fileName: r.file_name,
      fileType: r.file_type,
      fileSize: r.file_size,
      fileHash: r.file_hash,
      pageCount: r.page_count,
      status: r.status,
      errorMsg: r.error_msg,
      needsOcr: r.needs_ocr === 1,
      storagePath: r.storage_path,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      libraryIds: links.map(l => l.library_id)
    };
  }

  /** 按文件内容哈希查找已导入的文档，用于去重校验。 */
  public findDocumentByHash(fileHash: string): DocumentRecord | null {
    const r = this.db.prepare(`SELECT id FROM documents WHERE file_hash = ? LIMIT 1`).get(fileHash) as any;
    if (!r) return null;
    return this.getDocument(r.id);
  }

  /**
   * 查询文档列表；传入 libraryId 时仅返回该知识库下的文档。
   *
   * @param libraryId 可选的知识库 ID 过滤条件。
   * @returns 按创建时间倒序排列的文档列表。
   */
  public getDocuments(libraryId?: string): DocumentRecord[] {
    let rows: any[] = [];
    if (libraryId) {
      rows = this.db.prepare(`
        SELECT d.* FROM documents d
        JOIN document_library_links dll ON dll.document_id = d.id
        WHERE dll.library_id = ?
        ORDER BY d.created_at DESC
      `).all(libraryId) as any[];
    } else {
      rows = this.db.prepare(`SELECT * FROM documents ORDER BY created_at DESC`).all() as any[];
    }

    return rows.map(r => {
      const links = this.db.prepare(`SELECT library_id FROM document_library_links WHERE document_id = ?`).all(r.id) as any[];
      return {
        id: r.id,
        fileName: r.file_name,
        fileType: r.file_type,
        fileSize: r.file_size,
        fileHash: r.file_hash,
        pageCount: r.page_count,
        status: r.status,
        errorMsg: r.error_msg,
        needsOcr: r.needs_ocr === 1,
        storagePath: r.storage_path,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        libraryIds: links.map(l => l.library_id)
      };
    });
  }

  /** 在事务内删除文档，刷新关联知识库计数并同步移除所有会话中失效的文档作用域 ID。 */
  public deleteDocument(id: string) {
    this.db.transaction(() => {
      const prevLinks = this.db
        .prepare('SELECT library_id FROM document_library_links WHERE document_id = ?')
        .all(id) as { library_id: string }[];
      this.db.prepare(`DELETE FROM documents WHERE id = ?`).run(id);
      const now = Date.now();
      const updateCountStmt = this.db.prepare(`
        UPDATE libraries
        SET doc_count = (SELECT COUNT(*) FROM document_library_links WHERE library_id = ?),
            updated_at = ?
        WHERE id = ?
      `);
      for (const link of prevLinks) {
        updateCountStmt.run(link.library_id, now, link.library_id);
      }
      const sessions = this.getSessions();
      for (const s of sessions) {
        if (s.documentIds && s.documentIds.includes(id)) {
          s.documentIds = s.documentIds.filter(did => did !== id);
          s.updatedAt = now;
          this.saveSession(s);
        }
      }
    })();
  }

  // --- 分片操作 ---

  /** 在事务内批量幂等保存文档分片记录。 */
  public saveChunks(chunks: ChunkRecord[]) {
    const stmt = this.db.prepare(`
      INSERT INTO chunks (id, document_id, document_version, library_id, section_path, page_start, page_end, ordinal, source_start, source_end, text, content_hash, token_estimate, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        text = excluded.text,
        content_hash = excluded.content_hash,
        token_estimate = excluded.token_estimate
    `);

    const tx = this.db.transaction((chunkList: ChunkRecord[]) => {
      for (const c of chunkList) {
        stmt.run(
          c.id,
          c.documentId,
          c.documentVersion,
          c.libraryId,
          c.sectionPath,
          c.pageStart,
          c.pageEnd,
          c.ordinal,
          c.sourceStart,
          c.sourceEnd,
          c.text,
          c.contentHash,
          c.tokenEstimate,
          c.createdAt
        );
      }
    });

    tx(chunks);
  }

  /** 按序返回指定文档下的全部分片。 */
  public getChunksByDocument(documentId: string): ChunkRecord[] {
    const rows = this.db.prepare(`SELECT * FROM chunks WHERE document_id = ? ORDER BY ordinal ASC`).all(documentId) as any[];
    return rows.map(r => ({
      id: r.id,
      documentId: r.document_id,
      documentVersion: r.document_version,
      libraryId: r.library_id,
      sectionPath: r.section_path,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      ordinal: r.ordinal,
      sourceStart: r.source_start,
      sourceEnd: r.source_end,
      text: r.text,
      contentHash: r.content_hash,
      tokenEstimate: r.token_estimate,
      createdAt: r.created_at
    }));
  }

  /** 返回数据库中存储的所有文档分片。 */
  public getAllChunks(): ChunkRecord[] {
    const rows = this.db.prepare(`SELECT * FROM chunks`).all() as any[];
    return rows.map(r => ({
      id: r.id,
      documentId: r.document_id,
      documentVersion: r.document_version,
      libraryId: r.library_id,
      sectionPath: r.section_path,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      ordinal: r.ordinal,
      sourceStart: r.source_start,
      sourceEnd: r.source_end,
      text: r.text,
      contentHash: r.content_hash,
      tokenEstimate: r.token_estimate,
      createdAt: r.created_at
    }));
  }

  /** 按 ID 查询单个文档分片；不存在时返回 null。 */
  public getChunk(id: string): ChunkRecord | null {
    const r = this.db.prepare('SELECT * FROM chunks WHERE id = ?').get(id) as any;
    if (!r) return null;
    return {
      id: r.id,
      documentId: r.document_id,
      documentVersion: r.document_version,
      libraryId: r.library_id,
      sectionPath: r.section_path,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      ordinal: r.ordinal,
      sourceStart: r.source_start,
      sourceEnd: r.source_end,
      text: r.text,
      contentHash: r.content_hash,
      tokenEstimate: r.token_estimate,
      createdAt: r.created_at
    };
  }

  /**
   * 查询目标分片及其同文档内前后相邻的分片，用于补全检索上下文。
   *
   * @param chunkId 目标分片 ID。
   * @param beforeCount 向前扩展的分片数量。
   * @param afterCount 向后扩展的分片数量。
   * @returns 按 ordinal 升序排列的分片列表；目标不存在时返回空数组。
   */
  public getNeighborChunks(chunkId: string, beforeCount = 1, afterCount = 1): ChunkRecord[] {
    const target = this.getChunk(chunkId);
    if (!target) return [];
    const minOrd = Math.max(0, target.ordinal - beforeCount);
    const maxOrd = target.ordinal + afterCount;
    const rows = this.db.prepare(`
      SELECT * FROM chunks 
      WHERE document_id = ? AND ordinal >= ? AND ordinal <= ?
      ORDER BY ordinal ASC
    `).all(target.documentId, minOrd, maxOrd) as any[];
    return rows.map(r => ({
      id: r.id,
      documentId: r.document_id,
      documentVersion: r.document_version,
      libraryId: r.library_id,
      sectionPath: r.section_path,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      ordinal: r.ordinal,
      sourceStart: r.source_start,
      sourceEnd: r.source_end,
      text: r.text,
      contentHash: r.content_hash,
      tokenEstimate: r.token_estimate,
      createdAt: r.created_at
    }));
  }

  /** 按分片顺序拼接指定文档的完整文本。 */
  public getDocumentText(documentId: string): string {
    const chunks = this.getChunksByDocument(documentId);
    return chunks.map(c => c.text).join('\n\n');
  }

  /** 返回全部文档与知识库的映射关系。 */
  public getDocumentLibraryLinks(): { documentId: string; libraryId: string }[] {
    const rows = this.db.prepare('SELECT document_id, library_id FROM document_library_links').all() as any[];
    return rows.map(r => ({ documentId: r.document_id, libraryId: r.library_id }));
  }

  /** 删除指定文档关联的所有分片记录。 */
  public deleteChunksByDocument(documentId: string) {
    this.db.prepare(`DELETE FROM chunks WHERE document_id = ?`).run(documentId);
  }

  // --- 向量嵌入操作 ---

  /** 在事务内批量幂等保存分片向量嵌入（BLOB 存储）。 */
  public saveEmbeddings(embeddings: { chunkId: string; profileId: string; model?: string; spaceKey?: string; dimensions: number; vector: Float32Array | number[] }[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO embeddings (chunk_id, profile_id, model, space_key, dimensions, vector_blob, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chunk_id) DO UPDATE SET
        profile_id = excluded.profile_id,
        model = excluded.model,
        space_key = excluded.space_key,
        dimensions = excluded.dimensions,
        vector_blob = excluded.vector_blob,
        created_at = excluded.created_at
    `);

    const tx = this.db.transaction((list: typeof embeddings) => {
      for (const item of list) {
        let buf: Buffer;
        if (item.vector instanceof Float32Array) {
          buf = Buffer.from(item.vector.buffer, item.vector.byteOffset, item.vector.byteLength);
        } else {
          const f32 = new Float32Array(item.vector);
          buf = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
        }
        stmt.run(item.chunkId, item.profileId, item.model || '', item.spaceKey || '', item.dimensions, buf, Date.now());
      }
    });

    tx(embeddings);
  }

  /**
   * 校验并解码单行向量 BLOB；若字节长度不对齐、维度不匹配或含非有限数值则返回 null。
   */
  private decodeEmbeddingRow(r: any): {
    chunkId: string;
    profileId: string;
    model: string;
    spaceKey: string;
    dimensions: number;
    vector: Float32Array;
  } | null {
    const buf = r.vector_blob as Buffer;
    const validBuf =
      Buffer.isBuffer(buf) &&
      buf.byteLength > 0 &&
      buf.byteLength % 4 === 0 &&
      (!r.dimensions || buf.byteLength === r.dimensions * 4);
    if (!validBuf) return null;
    // 复制独立的 ArrayBuffer，避免共享 better-sqlite3 返回的 Buffer 底层内存偏移或出现对齐问题。
    const copy = new Uint8Array(buf).buffer;
    const f32 = new Float32Array(copy);
    if (!f32.every(Number.isFinite)) return null;
    return {
      chunkId: r.chunk_id,
      profileId: r.profile_id,
      model: r.model || '',
      spaceKey: r.space_key || '',
      dimensions: r.dimensions || f32.length,
      vector: f32
    };
  }

  /**
   * 查询向量嵌入记录，可按模型名、维度和向量空间键过滤；自动跳过损坏的向量行。
   *
   * @param filter 可选的过滤条件。
   * @returns 解码后的 Float32Array 向量列表。
   */
  public getAllEmbeddings(filter?: { model?: string; dimensions?: number; spaceKey?: string }): { chunkId: string; profileId: string; model: string; spaceKey: string; dimensions: number; vector: Float32Array }[] {
    const clauses: string[] = [];
    const values: (string | number)[] = [];
    for (const [field, value] of [['model', filter?.model], ['dimensions', filter?.dimensions], ['space_key', filter?.spaceKey]] as const) {
      if (value !== undefined) { clauses.push(`${field} = ?`); values.push(value); }
    }
    const rows = this.db.prepare('SELECT * FROM embeddings' + (clauses.length ? ' WHERE ' + clauses.join(' AND ') : '')).all(...values) as any[];
    const decoded: { chunkId: string; profileId: string; model: string; spaceKey: string; dimensions: number; vector: Float32Array }[] = [];
    for (const r of rows) {
      const item = this.decodeEmbeddingRow(r);
      if (item) decoded.push(item);
    }
    return decoded;
  }

  /** 查询指定文档下所有分片对应的向量嵌入；自动跳过损坏的向量行。 */
  public getEmbeddingsByDocument(documentId: string): { chunkId: string; profileId: string; model: string; spaceKey: string; dimensions: number; vector: Float32Array }[] {
    const rows = this.db.prepare(`
      SELECT e.* FROM embeddings e
      JOIN chunks c ON c.id = e.chunk_id
      WHERE c.document_id = ?
    `).all(documentId) as any[];
    const decoded: { chunkId: string; profileId: string; model: string; spaceKey: string; dimensions: number; vector: Float32Array }[] = [];
    for (const r of rows) {
      const item = this.decodeEmbeddingRow(r);
      if (item) decoded.push(item);
    }
    return decoded;
  }

  /** 删除指定文档关联的所有向量嵌入记录。 */
  public deleteEmbeddingsByDocument(documentId: string): void {
    this.db.prepare(`
      DELETE FROM embeddings WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)
    `).run(documentId);
  }

  /** 统计当前向量嵌入总条数。 */
  public getEmbeddingCount(): number {
    const r = this.db.prepare('SELECT COUNT(*) as cnt FROM embeddings').get() as any;
    return r ? r.cnt : 0;
  }

  /**
   * 读取向量索引配置元数据。
   *
   * @param spaceKey 可选的向量空间键；省略时读取当前默认空间配置。
   * @returns 解析后的配置对象；缺失或损坏时返回 null。
   */
  public getEmbeddingProfile(spaceKey?: string): { profileId: string; model: string; spaceKey?: string; dimensions: number; createdAt: number } | null {
    const val = this.getSetting(spaceKey ? `embedding_profile:${spaceKey}` : 'current_embedding_profile');
    const parsed = safeJsonParse<Record<string, any> | null>(val, null);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { profileId: string; model: string; spaceKey?: string; dimensions: number; createdAt: number })
      : null;
  }

  /** 保存向量索引配置元数据，并按需同步记录到对应向量空间键下。 */
  public saveEmbeddingProfile(profile: { profileId: string; model: string; spaceKey?: string; dimensions: number; createdAt?: number }): void {
    const value = JSON.stringify({ ...profile, createdAt: profile.createdAt || Date.now() });
    this.setSetting('current_embedding_profile', value);
    if (profile.spaceKey) this.setSetting(`embedding_profile:${profile.spaceKey}`, value);
  }

  // --- 模型服务配置操作 ---

  /** 按创建时间升序返回全部模型服务商配置（不包含明文密钥）。 */
  public getProfiles(): ProviderProfile[] {
    const rows = this.db.prepare(`SELECT * FROM provider_profiles ORDER BY created_at ASC`).all() as any[];
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      protocol: r.protocol,
      baseUrl: r.base_url,
      hasKey: false, // 由 KeyVault 在上层按需填充。
      modelChat: r.model_chat,
      modelEmbed: r.model_embed,
      modelVision: r.model_vision,
      modelAsr: r.model_asr,
      timeoutMs: r.timeout_ms,
      isActive: r.is_active === 1,
      createdAt: r.created_at
    }));
  }

  /** 新增或更新模型服务商配置。 */
  public saveProfile(p: ProviderProfile) {
    this.db.prepare(`
      INSERT INTO provider_profiles (id, name, protocol, base_url, model_chat, model_embed, model_vision, model_asr, timeout_ms, is_active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        protocol = excluded.protocol,
        base_url = excluded.base_url,
        model_chat = excluded.model_chat,
        model_embed = excluded.model_embed,
        model_vision = excluded.model_vision,
        model_asr = excluded.model_asr,
        timeout_ms = excluded.timeout_ms,
        is_active = excluded.is_active
    `).run(
      p.id,
      p.name,
      p.protocol,
      p.baseUrl,
      p.modelChat,
      p.modelEmbed,
      p.modelVision,
      p.modelAsr,
      p.timeoutMs,
      p.isActive ? 1 : 0,
      p.createdAt
    );
  }

  /** 删除模型服务商配置，并清空指向该 ID 的各角色绑定。 */
  public deleteProfile(id: string) {
    this.db.prepare(`DELETE FROM provider_profiles WHERE id = ?`).run(id);
    for (const role of ['chat', 'embed', 'vision', 'asr']) {
      if (this.getSetting(`active_${role}_provider_id`) === id) {
        this.setSetting(`active_${role}_provider_id`, '');
      }
    }
  }

  // --- 全局设置与角色绑定 ---

  /**
   * 按键读取应用设置项。
   *
   * @param key 设置键名。
   * @param defaultValue 键不存在时的默认返回值。
   * @returns 设置值或默认值。
   */
  public getSetting(key: string, defaultValue?: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as any;
    return row ? row.value : defaultValue;
  }

  /** 幂等写入应用设置项。 */
  public setSetting(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO app_settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
  }

  /**
   * 获取指定模型角色当前绑定的服务商配置 ID。
   *
   * @param role 模型角色（chat/embed/vision/asr）。
   * @returns 服务商配置 ID；无可用配置时返回 null。
   */
  public getActiveProviderId(role: ProviderRole): string | null {
    const key = `active_${role}_provider_id`;
    const val = this.getSetting(key);
    if (val && val.trim().length > 0) return val;
    // 回退策略：未显式绑定角色服务商时，取首个标记为 is_active 的配置。
    const fallback = this.db.prepare('SELECT id FROM provider_profiles WHERE is_active = 1 LIMIT 1').get() as any;
    return fallback ? fallback.id : null;
  }

  /** 绑定指定模型角色使用的服务商配置 ID。 */
  public setActiveProviderId(role: ProviderRole, profileId: string): void {
    this.setSetting(`active_${role}_provider_id`, profileId);
  }

  /** 获取指定模型角色当前生效的服务商配置记录。 */
  public getActiveProfile(role: ProviderRole): ProviderProfile | null {
    const id = this.getActiveProviderId(role);
    if (!id) return null;
    const r = this.db.prepare('SELECT * FROM provider_profiles WHERE id = ?').get(id) as any;
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      protocol: r.protocol,
      baseUrl: r.base_url,
      hasKey: false,
      modelChat: r.model_chat,
      modelEmbed: r.model_embed,
      modelVision: r.model_vision,
      modelAsr: r.model_asr,
      timeoutMs: r.timeout_ms,
      isActive: r.is_active === 1,
      createdAt: r.created_at
    };
  }

  // --- 会话与问答轮次操作 ---

  /** 按更新时间倒序返回全部会话记录。 */
  public getSessions(): SessionRecord[] {
    const rows = this.db.prepare(`SELECT * FROM sessions ORDER BY updated_at DESC`).all() as any[];
    return rows.map(r => ({
      // 先展开扩展元数据，再写入真实表列，防止脏 JSON 覆盖核心主键或时间戳字段。
      ...safeJsonParse<Record<string, any>>(r.metadata_json, {}),
      id: r.id,
      title: r.title,
      libraryIds: safeJsonParse<string[]>(r.library_ids_json, []),
      strategy: r.strategy,
      promptStyle: r.prompt_style,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  /** 保存会话记录；仅覆盖调用方显式传入的可选元数据字段，防止局部更新误清空历史值。 */
  public saveSession(s: SessionRecord) {
    const existing = this.db.prepare('SELECT metadata_json FROM sessions WHERE id = ?').get(s.id) as {metadata_json: string} | undefined;
    const previous = safeJsonParse<Record<string, any>>(existing?.metadata_json, {});
    const documentIds = 'documentIds' in s ? s.documentIds : previous.documentIds;
    const targetRole = 'targetRole' in s ? s.targetRole : previous.targetRole;
    const jobDescription = 'jobDescription' in s ? s.jobDescription : previous.jobDescription;
    const projectFacts = 'projectFacts' in s ? s.projectFacts : previous.projectFacts;
    const summary = 'summary' in s ? s.summary : previous.summary;
    const thinkingMode = 'thinkingMode' in s ? s.thinkingMode : previous.thinkingMode;
    this.db.prepare(`
      INSERT INTO sessions (id, title, library_ids_json, strategy, prompt_style, created_at, updated_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        library_ids_json = excluded.library_ids_json,
        strategy = excluded.strategy,
        prompt_style = excluded.prompt_style,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at
    `).run(s.id, s.title, JSON.stringify(s.libraryIds), s.strategy, s.promptStyle, s.createdAt, s.updatedAt, JSON.stringify({
      language: s.language || previous.language || 'C17',
      thinkingMode,
      summary,
      projectFacts,
      targetRole,
      jobDescription,
      documentIds
    }));
  }

  /** 删除会话及其外键级联的轮次、记忆与转写记录。 */
  public deleteSession(id: string) {
    this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
  }

  /**
   * 按时间升序返回指定会话下的全部问答轮次及其引用快照。
   *
   * @param sessionId 会话 ID。
   * @returns 轮次记录列表。
   */
  public getTurns(sessionId: string): TurnRecord[] {
    const rows = this.db.prepare(`SELECT * FROM turns WHERE session_id = ? ORDER BY created_at ASC`).all(sessionId) as any[];
    if (rows.length === 0) return [];

    // 批量查出当前会话全部引用及仍存在的源文档 ID 集合，消除按轮次和按引用的双层 N+1 查询。
    const allCiteRows = this.db.prepare(`
      SELECT ac.* FROM answer_citations ac
      JOIN turns t ON t.id = ac.turn_id
      WHERE t.session_id = ?
      ORDER BY ac.citation_index ASC
    `).all(sessionId) as any[];

    const existingDocIds = new Set<string>();
    if (allCiteRows.length > 0) {
      const docIdRows = this.db.prepare(`
        SELECT DISTINCT d.id FROM documents d
        JOIN answer_citations ac ON ac.document_id = d.id
        JOIN turns t ON t.id = ac.turn_id
        WHERE t.session_id = ?
      `).all(sessionId) as { id: string }[];
      for (const docRow of docIdRows) {
        existingDocIds.add(docRow.id);
      }
    }

    const citesByTurn = new Map<string, CitationSnapshot[]>();
    for (const c of allCiteRows) {
      const snapshot: CitationSnapshot = {
        id: c.id,
        citationIndex: c.citation_index,
        chunkId: c.chunk_id,
        documentId: c.document_id,
        documentVersion: c.document_version || 1,
        fileName: c.file_name,
        page: c.page,
        sectionPath: c.section_path,
        snippet: c.snippet,
        fullText: c.full_text || c.snippet || '',
        isVerified: c.is_verified === 1 || c.is_verified === true,
        sourceDeleted: !existingDocIds.has(c.document_id)
      };
      const list = citesByTurn.get(c.turn_id);
      if (list) list.push(snapshot);
      else citesByTurn.set(c.turn_id, [snapshot]);
    }

    return rows.map(r => {
      const citations = citesByTurn.get(r.id) || [];

      let hallucinatedNumbers: number[] | undefined;
      if (r.hallucinated_numbers) {
        const parsedNums = safeJsonParse<number[] | null>(r.hallucinated_numbers, null);
        if (Array.isArray(parsedNums)) {
          hallucinatedNumbers = parsedNums;
        }
      }

      return {
        // 先展开扩展元数据，再写入真实表列，防止脏 JSON 覆盖核心列字段。
        ...safeJsonParse<Record<string, any>>(r.metadata_json, {}),
        id: r.id,
        sessionId: r.session_id,
        role: r.role,
        question: r.question,
        answer: r.answer,
        status: r.status,
        citations,
        hallucinatedNumbers,
        citationWarning: r.citation_warning || undefined,
        createdAt: r.created_at
      };
    });
  }

  /** 在事务内幂等保存问答轮次，并先删后插重建其引用快照。 */
  public saveTurn(turn: TurnRecord) {
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO turns (id, session_id, role, question, answer, status, hallucinated_numbers, citation_warning, created_at, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          question = excluded.question,
          answer = excluded.answer,
          status = excluded.status,
          hallucinated_numbers = excluded.hallucinated_numbers,
          citation_warning = excluded.citation_warning,
          metadata_json = excluded.metadata_json
      `).run(
        turn.id,
        turn.sessionId,
        turn.role,
        turn.question,
        turn.answer,
        turn.status,
        turn.hallucinatedNumbers ? JSON.stringify(turn.hallucinatedNumbers) : null,
        turn.citationWarning || null,
        turn.createdAt, JSON.stringify({options: turn.options, error: turn.error, timings: turn.timings, topic: turn.topic, answerPolicyVersion:turn.answerPolicyVersion,retrieval:turn.retrieval})
      );

      // 先删后插重建引用快照，确保与本次保存的引用集合完全一致。
      this.db.prepare(`DELETE FROM answer_citations WHERE turn_id = ?`).run(turn.id);
      for (const c of turn.citations) {
        this.db.prepare(`
          INSERT INTO answer_citations (id, turn_id, citation_index, chunk_id, document_id, document_version, file_name, page, section_path, snippet, full_text, is_verified, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          c.id,
          turn.id,
          c.citationIndex,
          c.chunkId,
          c.documentId,
          c.documentVersion || 1,
          c.fileName,
          c.page,
          c.sectionPath,
          c.snippet,
          c.fullText || c.snippet || '',
          c.isVerified ? 1 : 0,
          Date.now()
        );
      }
    })();
  }

  /** 幂等保存一条会话语音转写记录。 */
  public saveTranscript(record: import('../types').TranscriptRecord) {
    this.db.prepare('INSERT INTO transcripts (id, session_id, payload) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(record.id, record.sessionId, JSON.stringify(record));
  }

  /** 按插入顺序返回指定会话下的全部转写记录；自动忽略单行损坏的 JSON 载荷。 */
  public getTranscripts(sessionId: string): import('../types').TranscriptRecord[] {
    const rows = this.db.prepare('SELECT payload FROM transcripts WHERE session_id = ? ORDER BY rowid').all(sessionId) as {payload: string}[];
    const records: import('../types').TranscriptRecord[] = [];
    for (const r of rows) {
      const parsed = safeJsonParse<import('../types').TranscriptRecord | null>(r.payload, null);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        records.push(parsed);
      }
    }
    return records;
  }

  /** 在单个事务内清空指定会话所有历史轮次中的图片附件数据，不重建引用快照。 */
  public clearAttachments(sessionId: string) {
    this.db.transaction(() => {
      const rows = this.db
        .prepare('SELECT id, metadata_json FROM turns WHERE session_id = ?')
        .all(sessionId) as { id: string; metadata_json: string }[];
      const updateStmt = this.db.prepare('UPDATE turns SET metadata_json = ? WHERE id = ?');
      for (const row of rows) {
        const meta = safeJsonParse<Record<string, any>>(row.metadata_json, {});
        if (meta.options && Array.isArray(meta.options.images) && meta.options.images.length > 0) {
          meta.options = { ...meta.options, images: [] };
          updateStmt.run(JSON.stringify(meta), row.id);
        }
      }
    })();
  }

  /**
   * 读取指定会话的结构化记忆；尚未创建或载荷损坏时返回 revision 为 0 的初始空对象。
   *
   * @param sessionId 会话 ID。
   * @returns 当前会话记忆。
   */
  public getMemory(sessionId:string): import('../types').SessionMemory {
    const fallback: import('../types').SessionMemory = {
      sessionId,
      revision: 0,
      currentProject: '',
      entries: [],
      updatedAt: 0
    };
    const row = this.db.prepare('SELECT payload FROM session_memory WHERE session_id=?').get(sessionId) as {payload:string}|undefined;
    if (!row) return fallback;
    const parsed = safeJsonParse<import('../types').SessionMemory>(row.payload, fallback);
    return {
      ...fallback,
      ...parsed,
      sessionId,
      revision: typeof parsed.revision === 'number' && Number.isFinite(parsed.revision) ? parsed.revision : 0,
      currentProject: typeof parsed.currentProject === 'string' ? parsed.currentProject : '',
      entries: Array.isArray(parsed.entries) ? parsed.entries : []
    };
  }

  /**
   * 基于乐观锁版本号原子更新会话记忆，防止并发写入互相覆盖。
   *
   * @param memory 待写入的新记忆内容。
   * @param expectedRevision 调用方读取到的期望版本号。
   * @returns 版本号递增后的最新记忆记录。
   */
  public updateMemory(memory:import('../types').SessionMemory, expectedRevision:number) {
    return this.db.transaction(()=>{
      if(!this.db.prepare('SELECT id FROM sessions WHERE id=?').get(memory.sessionId))throw Error('会话不存在');
      const current=this.getMemory(memory.sessionId);if(current.revision!==expectedRevision)throw Error('记忆已更新，请刷新后重试');
      const next={...memory,revision:expectedRevision+1,updatedAt:Date.now()};
      this.db.prepare('INSERT INTO session_memory(session_id,revision,payload) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload').run(next.sessionId,next.revision,JSON.stringify(next));return next;
    })();
  }

  /** 返回当前 SQLite 数据库的 schema 版本号（user_version）。 */
  public getSchemaVersion():number {return this.db.pragma('user_version',{simple:true}) as number;}

  /** 关闭底层数据库连接。 */
  public close() {
    this.db.close();
  }
}
