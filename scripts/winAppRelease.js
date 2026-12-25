/** @fileoverview Windows 应用发布辅助模块，负责进程退出检测、重命名重试与单目录归档替换。 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARCHIVE_PREFIX = '傻逼面试-旧构建-';
const DEFAULT_KEEP_ARCHIVES = 2;

/**
 * 使用 PowerShell CIM 接口以 UTF-16LE 编码脚本查询目标目录内正在运行的进程，
 * 避免 tasklist 在 Windows ANSI 代码页下漏检中文路径或遗漏同目录的 system-audio.exe。
 *
 * @param {string} appDir 应用发布目录路径。
 * @param {string} exeName 主可执行文件名。
 * @returns {boolean | null} 命中运行中进程返回 true，确认无运行进程返回 false，查询不可用返回 null。
 */
function hasRunningAppViaPowerShell(appDir, exeName) {
  if (process.platform !== 'win32') return null;
  const resolvedDir = path.resolve(appDir);
  const dirPrefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
  const esc = value => String(value).replace(/'/g, "''");
  const script = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$dirPrefix = '${esc(dirPrefix)}'
$exeName = '${esc(exeName)}'
$procs = @(Get-CimInstance Win32_Process | Where-Object {
  $p = [string]$_.ExecutablePath
  $n = [string]$_.Name
  ($p -and $p.StartsWith($dirPrefix, [System.StringComparison]::OrdinalIgnoreCase)) -or
  ($n -ieq $exeName) -or
  ($n -ieq 'system-audio.exe' -and (-not $p -or $p.StartsWith($dirPrefix, [System.StringComparison]::OrdinalIgnoreCase)))
})
if ($procs.Count -gt 0) { 'RUNNING' } else { 'IDLE' }
`;
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const output = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: 10_000, windowsHide: true }
    ).trim();
    if (output === 'RUNNING') return true;
    if (output === 'IDLE') return false;
    return null;
  } catch {
    return null;
  }
}

/**
 * 检测 tasklist CSV 输出文本中是否包含正在运行的指定可执行文件记录。
 *
 * @param {string} processes tasklist 输出文本。
 * @param {string[]} targetNames 需要拦截的映像名列表。
 * @returns {boolean} 存在运行中进程时返回 true。
 */
function hasRunningProcessInTasklist(processes, targetNames) {
  const lines = processes.split(/\r?\n/);
  const lowerNames = targetNames.map(n => n.toLowerCase());
  // tasklist 按控制台代码页输出，中文映像名经 UTF-8 解码可能出现乱码，或在 CP437/CP1252 下被替换为 "????.exe"。
  // 由于 IMAGENAME 参数已过滤到目标程序，若 CSV 记录命中原名、包含非 ASCII 乱码或匹配问号占位映像名，均表明进程仍在运行。
  return (
    lines.some(line => {
      const lower = line.toLowerCase();
      return lowerNames.some(name => lower.includes(name));
    }) ||
    lines.some(line => /^\s*"/.test(line) && /[\u0080-\uffff]/.test(line)) ||
    lines.some(line => /^\s*"\?+\.exe"/i.test(line))
  );
}

/**
 * 断言目标 Windows 可执行文件及同目录下的原生音频辅助进程当前未在运行，避免覆盖占用中的构建产物。
 *
 * @param {string} exePath 目标可执行文件路径。
 * @param {() => string} [listProcesses] 可选的进程查询函数，便于测试注入。
 */
export function assertAppStopped(exePath, listProcesses) {
  const appDir = path.dirname(exePath);
  const name = path.basename(exePath);
  const helperCandidates = [
    path.join(appDir, 'system-audio.exe'),
    path.join(appDir, 'resources', 'system-audio.exe'),
    path.join(appDir, 'resources', 'app', 'resources', 'system-audio.exe')
  ];
  const hasAnyTargetBinary = fs.existsSync(exePath) || helperCandidates.some(candidate => fs.existsSync(candidate));
  if (!listProcesses && !hasAnyTargetBinary) return;

  if (!listProcesses) {
    const psResult = hasRunningAppViaPowerShell(appDir, name);
    if (psResult === true) {
      throw Error('新版应用或其音频采集进程仍在运行，请先完全退出，再执行 npm run pack:win。未覆盖应用资源。');
    }
    if (psResult === false) return;
  }

  const querySingleTasklist = imageName => {
    try {
      return execFileSync('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true
      });
    } catch (error) {
      // 未匹配到任务时 tasklist 会输出提示信息（"没有运行的任务匹配指定标准。"），且可能返回非零退出码；
      // 该输出属于合法的空结果列表，不应视作检测失败。
      if (error && typeof error.stdout === 'string' && error.stdout.trim()) return error.stdout;
      throw Error('无法确认应用是否运行，未更新应用。');
    }
  };

  let processes;
  if (listProcesses) {
    try {
      processes = listProcesses();
    } catch (error) {
      if (error && typeof error.stdout === 'string' && error.stdout.trim()) processes = error.stdout;
      else throw Error('无法确认应用是否运行，未更新应用。');
    }
  } else {
    const mainOutput = querySingleTasklist(name);
    const audioOutput = querySingleTasklist('system-audio.exe');
    processes = `${mainOutput}\n${audioOutput}`;
  }

  if (hasRunningProcessInTasklist(processes, [name, 'system-audio.exe'])) {
    throw Error('新版应用仍在运行，请先完全退出，再执行 npm run pack:win。未覆盖应用资源。');
  }
}

/**
 * 清理归档目录中的历史旧构建，仅保留最近若干份归档以防磁盘无限膨胀。
 *
 * @param {string} archiveDir 归档目录路径。
 * @param {number} keepCount 最多保留的历史归档数量。
 * @param {string} [protectedPath] 本次刚归档的目录路径，确保始终保留。
 */
function pruneOldArchives(archiveDir, keepCount, protectedPath) {
  if (!fs.existsSync(archiveDir) || keepCount < 1) return;
  const resolvedProtected = protectedPath ? path.resolve(protectedPath) : '';
  const entries = fs
    .readdirSync(archiveDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith(ARCHIVE_PREFIX))
    .map(entry => {
      const fullPath = path.join(archiveDir, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs;
      } catch {}
      const tsMatch = entry.name.match(/^傻逼面试-旧构建-(\d+)-/);
      const orderTs = tsMatch ? Number(tsMatch[1]) : mtimeMs;
      return { fullPath, orderTs, mtimeMs };
    })
    .sort((a, b) => b.orderTs - a.orderTs || b.mtimeMs - a.mtimeMs);

  let kept = 0;
  for (const item of entries) {
    if (resolvedProtected && path.resolve(item.fullPath) === resolvedProtected) {
      kept++;
      continue;
    }
    if (kept < keepCount) {
      kept++;
      continue;
    }
    try {
      fs.rmSync(item.fullPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (err) {
      console.warn(`Warning: failed to prune old archive ${item.fullPath}:`, err instanceof Error ? err.message : String(err));
    }
  }
}

/**
 * 执行带退避重试的目录重命名，缓解 Windows 杀毒软件或文件索引器导致的短暂占用。
 *
 * @param from 源路径。
 * @param to 目标路径。
 */
function renameWithRetry(from, to) {
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const transient = error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY');
      if (!transient || attempt >= 15) throw error;
      Atomics.wait(sleepBuf, 0, 0, 250);
    }
  }
}

/**
 * 将已构建的暂存目录原子替换到固定发布路径；旧构建归档至 release/old 以便手动回滚，
 * 并自动清理历史归档仅保留最近 2 份，release 目录以外的用户数据不受影响。
 *
 * @param {string} staging 暂存构建目录。
 * @param {string} target 最终发布目录。
 * @param {{ archiveDir?: string; keepArchives?: number }} [options] 可选的归档目录与保留份数配置。
 * @returns {string | undefined} 若存在旧构建，返回其归档目录路径；否则返回 undefined。
 */
export function publishSingleDir(
  staging,
  target,
  { archiveDir = path.join(root, 'release/old'), keepArchives = DEFAULT_KEEP_ARCHIVES } = {}
) {
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(staging).isDirectory();
  } catch {}
  if (!isDirectory) throw Error('打包暂存目录无效');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let previous;
  if (fs.existsSync(target)) {
    fs.mkdirSync(archiveDir, { recursive: true });
    previous = path.join(archiveDir, `${ARCHIVE_PREFIX}${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
    renameWithRetry(target, previous);
  }
  try {
    renameWithRetry(staging, target);
  } catch (error) {
    if (previous) {
      try {
        renameWithRetry(previous, target);
      } catch (rollbackError) {
        const originalMsg = error instanceof Error ? error.message : String(error);
        const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(
          `发布新构建失败（${originalMsg}），且回滚旧构建（${previous}）失败（${rollbackMsg}）`,
          { cause: error }
        );
      }
    }
    throw error;
  }
  if (previous) {
    pruneOldArchives(archiveDir, keepArchives, previous);
  }
  return previous;
}
