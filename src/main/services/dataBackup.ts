/** @fileoverview 修复或升级前对用户数据库与加密密钥库创建只读一致性备份。 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

/** 最多保留的历史修复备份目录数量。 */
const MAX_BACKUP_DIRECTORIES = 5;

/**
 * 使用固定大小缓冲区同步流式计算文件的 SHA-256 摘要，避免整库读入内存引发峰值溢出或超 2GiB 崩溃。
 *
 * @param filePath 待计算摘要的文件路径。
 * @returns 十六进制编码的 SHA-256 字符串。
 */
function hashFileSha256Sync(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(filePath, 'r');
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * 扫描备份根目录并按修改时间保留最近的历史备份，自动清理超出上限的旧快照。
 *
 * @param backupRoot 备份根目录路径。
 * @param keepDirName 当前构建对应的备份子目录名称（始终保留）。
 */
function pruneStaleBackups(backupRoot: string, keepDirName: string): void {
  try {
    const dirs = fs
      .readdirSync(backupRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => {
        const fullPath = path.join(backupRoot, entry.name);
        let mtimeMs = 0;
        try {
          const manifestPath = path.join(fullPath, 'manifest.json');
          mtimeMs = fs.existsSync(manifestPath)
            ? fs.statSync(manifestPath).mtimeMs
            : fs.statSync(fullPath).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { name: entry.name, fullPath, mtimeMs };
      })
      .sort((a, b) => {
        if (a.name === keepDirName) return -1;
        if (b.name === keepDirName) return 1;
        return b.mtimeMs - a.mtimeMs;
      });

    for (const stale of dirs.slice(MAX_BACKUP_DIRECTORIES)) {
      if (stale.name === keepDirName) continue;
      try {
        fs.rmSync(stale.fullPath, { recursive: true, force: true });
      } catch {
        // 旧备份目录清理失败不应阻塞主进程启动。
      }
    }
  } catch {
    // 备份根目录读取异常时忽略清理。
  }
}

/**
 * 为指定构建版本备份用户数据库与加密密钥库。
 * 若对应构建的清单文件已存在则直接复用，保持幂等性。
 *
 * @param directory 用户数据目录。
 * @param buildId 构建版本号或修复标识。
 * @returns 备份目录路径；若源数据不存在则返回 null。
 */
export async function backupUserData(directory: string, buildId: string) {
  const database = path.join(directory, 'app_data.db');
  const vault = path.join(directory, 'vault.enc');
  if (!fs.existsSync(database) && !fs.existsSync(vault)) return null;
  const backupRoot = path.join(directory, 'repair-backups');
  const safeBuildDir = buildId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const destination = path.join(backupRoot, safeBuildDir);
  // 以 manifest.json 存在性作为完成标记，避免同一 buildId 重复覆盖既有备份。
  if (fs.existsSync(path.join(destination, 'manifest.json'))) return destination;
  // 收紧备份目录与敏感文件权限，防止同机其他账户读取。
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  fs.chmodSync(destination, 0o700);
  const manifest: Record<string, string> = {};
  if (fs.existsSync(database)) {
    const targetDbPath = path.join(destination, 'app_data.db');
    const isReadonlyWalErr = (err: unknown): boolean => {
      const code = String((err as { code?: string } | null)?.code || '');
      const msg = String((err as { message?: string } | null)?.message || '');
      return (
        code.startsWith('SQLITE_CANTOPEN') ||
        code.startsWith('SQLITE_READONLY') ||
        /SQLITE_CANTOPEN|SQLITE_READONLY|unable to open database file/i.test(msg)
      );
    };
    const runBackup = async (readonly: boolean) => {
      const db = new Database(
        database,
        readonly ? { readonly: true, fileMustExist: true } : { fileMustExist: true }
      );
      try {
        await db.backup(targetDbPath);
      } finally {
        db.close();
      }
    };
    // 优先使用只读连接调用 SQLite 在线备份 API；若 WAL 缺少 -shm 触发只读/打开错误，则自动回退普通模式再执行备份。
    try {
      await runBackup(true);
    } catch (err) {
      if (!isReadonlyWalErr(err)) throw err;
      await runBackup(false);
    }
    fs.chmodSync(targetDbPath, 0o600);
    manifest.databaseSha256 = hashFileSha256Sync(targetDbPath);
  }
  if (fs.existsSync(vault)) {
    const data = fs.readFileSync(vault);
    fs.writeFileSync(path.join(destination, 'vault.enc'), data, { mode: 0o600 });
    manifest.vaultSha256 = crypto.createHash('sha256').update(data).digest('hex');
  }
  fs.writeFileSync(
    path.join(destination, 'manifest.json'),
    JSON.stringify({ buildId, ...manifest, createdAt: Date.now() }, null, 2),
    { mode: 0o600 }
  );
  pruneStaleBackups(backupRoot, safeBuildDir);
  return destination;
}
