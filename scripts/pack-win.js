/** @fileoverview 下载运行时、构建、注入 PE 元数据并发布 Windows 免安装目录。 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assertAppStopped, publishSingleDir } from './winAppRelease.js';
import { buildNativeAudio } from './build-native-audio.js';
import { ensureIcons } from './generate-icons.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'win32') {
  throw new Error('scripts/pack-win.js 仅支持在 Windows 平台上运行。');
}
const allowUnsignedIcon = process.argv.includes('--allow-unsigned-icon');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const targetDir = path.join(root, 'release/win-unpacked');
const target = path.join(targetDir, '傻逼面试.exe');
assertAppStopped(target);

const PE_MACHINE_BY_ARCH = {
  x64: 0x8664,
  arm64: 0xaa64,
  ia32: 0x014c
};

/**
 * 校验 Windows PE 可执行文件的 Machine 架构字段是否与当前进程架构一致。
 *
 * @param {string} exePath 待检测的 PE 文件路径。
 * @param {string} arch 期望架构（如 x64、arm64、ia32）。
 * @returns {boolean} PE 头合法且架构匹配时返回 true。
 */
function isMatchingPeArch(exePath, arch) {
  const expectedMachine = PE_MACHINE_BY_ARCH[arch];
  if (!expectedMachine) return true;
  let fd;
  try {
    fd = fs.openSync(exePath, 'r');
    const header = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 0x40 || header.toString('ascii', 0, 2) !== 'MZ') return false;
    const peOffset = header.readUInt32LE(0x3c);
    if (peOffset + 6 > bytesRead) return false;
    if (
      header[peOffset] !== 0x50 ||
      header[peOffset + 1] !== 0x45 ||
      header[peOffset + 2] !== 0x00 ||
      header[peOffset + 3] !== 0x00
    ) {
      return false;
    }
    const machine = header.readUInt16LE(peOffset + 4);
    return machine === expectedMachine;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * 校验本地 Electron 运行时目录中的版本标记文件是否与依赖声明一致。
 *
 * @param {string} runtimeDir Electron 运行时目录。
 * @param {string} expectedVersion 期望版本号（不含 v 前缀）。
 * @returns {boolean} 版本一致返回 true。
 */
function isMatchingRuntimeVersion(runtimeDir, expectedVersion) {
  const versionFile = path.join(runtimeDir, 'version');
  if (!fs.existsSync(versionFile)) return false;
  const actual = fs.readFileSync(versionFile, 'utf8').trim().replace(/^v/i, '');
  return actual === String(expectedVersion).trim().replace(/^v/i, '');
}

/**
 * 带退避重试地原子写入 JSON 清单文件，缓解 Windows 安全软件短暂占用。
 *
 * @param {string} targetPath 目标清单文件路径。
 * @param {unknown} payload 待序列化的 JSON 数据。
 */
function writeJsonManifestWithRetry(targetPath, payload) {
  const tmpPath = `${targetPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (error) {
      const transient = error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY');
      if (!transient || attempt >= 15) {
        fs.rmSync(tmpPath, { force: true });
        throw error;
      }
      Atomics.wait(sleepBuf, 0, 0, 200);
    }
  }
}

/**
 * 确保本地已存在与当前架构、版本及校验和匹配的 Windows Electron 运行时；缺失或失配时重新下载并解压。
 *
 * @param {string} runtimeDir Electron 运行时目标目录。
 */
async function ensureWindowsElectronRuntime(runtimeDir) {
  const electronDir = path.join(root, 'node_modules/electron');
  const electronReq = createRequire(path.join(electronDir, 'index.js'));
  const { version } = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8'));
  const exe = path.join(runtimeDir, 'electron.exe');
  if (
    fs.existsSync(exe) &&
    fs.statSync(exe).size > 1024 * 1024 &&
    isMatchingRuntimeVersion(runtimeDir, version) &&
    isMatchingPeArch(exe, process.arch)
  ) {
    return;
  }

  const checksums = JSON.parse(fs.readFileSync(path.join(electronDir, 'checksums.json'), 'utf8'));
  const { downloadArtifact } = electronReq('@electron/get');

  console.log(`Downloading verified Electron v${version} runtime for win32-${process.arch}...`);
  const zipPath = await downloadArtifact({
    version,
    artifactName: 'electron',
    checksums,
    platform: 'win32',
    arch: process.arch
  });

  fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(runtimeDir, { recursive: true });
  execFileSync('tar.exe', ['-xf', zipPath, '-C', runtimeDir], { stdio: 'inherit', windowsHide: true });
  fs.writeFileSync(path.join(electronDir, 'path.txt'), 'electron.exe', 'utf8');

  if (
    !fs.existsSync(exe) ||
    fs.statSync(exe).size < 1024 * 1024 ||
    !isMatchingRuntimeVersion(runtimeDir, version) ||
    !isMatchingPeArch(exe, process.arch)
  ) {
    const entries = fs.existsSync(runtimeDir) ? fs.readdirSync(runtimeDir).join(', ') : '(missing dir)';
    throw new Error(`Electron runtime verification failed (expected v${version} win32-${process.arch}); entries in dist: ${entries}`);
  }
}

// 1. 准备图标、编译原生音频采集程序、清理陈旧主进程/预加载产物后执行主构建并校验 Electron 运行时。
const { icoPath } = ensureIcons();
buildNativeAudio();
fs.rmSync(path.join(root, 'dist/main'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
fs.rmSync(path.join(root, 'dist/preload'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
execFileSync('npm.cmd', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: true });
const { buildId } = JSON.parse(fs.readFileSync(path.join(root, 'dist/build-info.json'), 'utf8'));
const runtime = path.join(root, 'node_modules/electron/dist');
await ensureWindowsElectronRuntime(runtime);
const release = path.join(root, 'release/builds', buildId);
const staging = path.join(release, 'staging-win');
fs.mkdirSync(release, { recursive: true });
try {
  fs.rmSync(staging, { recursive: true, force: true });
  fs.cpSync(runtime, staging, { recursive: true });
  // 移除 Electron 默认演示包，避免打包进冗余占位资源。
  fs.rmSync(path.join(staging, 'resources/default_app.asar'), { force: true, maxRetries: 5, retryDelay: 100 });
  const payload = path.join(staging, 'resources/app');
  fs.mkdirSync(payload, { recursive: true });
  fs.cpSync(path.join(root, 'dist'), path.join(payload, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(payload, 'package.json'));
  // 打包 Windows 版本时排除 macOS Mach-O 辅助二进制。
  fs.cpSync(path.join(root, 'resources'), path.join(payload, 'resources'), {
    recursive: true,
    filter: source => path.basename(source) !== 'system-audio'
  });

  // 仅携带运行时依赖；若拷入 devDependencies 会额外嵌入一份 Electron 应用并膨胀包体。
  const copied = new Set();
  /**
   * 递归拷贝运行时依赖及其子依赖至应用 resources/app/node_modules。
   *
   * @param name 依赖包名。
   * @param from 解析起点目录。
   */
  function copyDependency(name, from = root) {
    if (name.startsWith('@types/')) return;
    let cursor = from, source;
    while (true) {
      const candidate = path.join(cursor, 'node_modules', name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) {
        source = candidate;
        break;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    if (!source) return; // 非当前宿主平台的可选原生包可能不存在，直接跳过。
    if (copied.has(source)) return;
    copied.add(source);
    const relative = path.relative(path.join(root, 'node_modules'), source);
    if (relative.startsWith('..')) throw Error('Dependency outside workspace: ' + name);
    fs.cpSync(source, path.join(payload, 'node_modules', relative), { recursive: true });
    const dependency = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    for (const child of Object.keys({ ...dependency.dependencies, ...dependency.optionalDependencies })) {
      copyDependency(child, source);
    }
  }
  for (const name of Object.keys(pkg.dependencies)) copyDependency(name);

  const rawStagedExe = path.join(staging, 'electron.exe');
  if (!fs.existsSync(rawStagedExe)) {
    throw new Error(`Copied runtime missing electron.exe; staging entries: ${fs.readdirSync(staging).join(', ')}`);
  }
  const stagedExe = path.join(staging, '傻逼面试.exe');

  // 在纯 ASCII 临时目录中写入 Windows PE 图标与版本信息，
  // 确保仓库位于中文路径下时旧版 rcedit 的 ANSI 参数仍可稳定工作。
  const rceditCandidates = [
    path.join(root, 'node_modules/electron-winstaller/vendor/rcedit.exe'),
    path.join(root, 'node_modules/rcedit/bin/rcedit-x64.exe'),
    path.join(root, 'node_modules/rcedit/bin/rcedit.exe')
  ];
  const rcedit = rceditCandidates.find(candidate => fs.existsSync(candidate));
  let stamped = false;
  if (!rcedit || !fs.existsSync(icoPath)) {
    const reason = !rcedit ? '未找到 rcedit 可执行文件' : `未找到图标文件: ${icoPath}`;
    if (!allowUnsignedIcon) {
      throw new Error(`无法注入 Windows 图标与 PE 元数据（${reason}）；如需跳过请显式传入 --allow-unsigned-icon。`);
    }
    console.warn(`Warning: ${reason}，已因 --allow-unsigned-icon 跳过图标注入。`);
  } else {
    const asciiTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pe-'));
    try {
      const tmpRcedit = path.join(asciiTmp, 'rcedit.exe');
      const tmpExe = path.join(asciiTmp, 'app.exe');
      const tmpIco = path.join(asciiTmp, 'icon.ico');
      fs.copyFileSync(rcedit, tmpRcedit);
      fs.copyFileSync(rawStagedExe, tmpExe);
      fs.copyFileSync(icoPath, tmpIco);
      execFileSync(
        tmpRcedit,
        [
          tmpExe,
          '--set-icon', tmpIco,
          '--set-version-string', 'ProductName', '傻逼面试',
          '--set-version-string', 'FileDescription', '傻逼面试 - 知识库与面试辅助',
          '--set-version-string', 'CompanyName', 'Independent',
          '--set-version-string', 'InternalName', 'ShaBiMianShi',
          '--set-version-string', 'OriginalFilename', '傻逼面试.exe',
          '--set-file-version', pkg.version,
          '--set-product-version', pkg.version
        ],
        { stdio: 'inherit', windowsHide: true }
      );
      fs.copyFileSync(tmpExe, stagedExe);
      stamped = true;
    } catch (err) {
      if (!allowUnsignedIcon) {
        throw new Error(`通过 rcedit 注入图标与 PE 元数据失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      console.warn('Warning: failed to stamp PE metadata via rcedit (--allow-unsigned-icon):', err.message);
    } finally {
      fs.rmSync(asciiTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  if (!stamped) {
    fs.copyFileSync(rawStagedExe, stagedExe);
  }
  fs.rmSync(rawStagedExe, { force: true, maxRetries: 10, retryDelay: 200 });

  const previous = publishSingleDir(staging, targetDir);
  const manifest = path.join(root, 'release/latest-build-win.json');
  writeJsonManifestWithRetry(manifest, { buildId, path: target, appDir: targetDir });
  if (previous) console.log('Previous build archived to:', previous);
  console.log('Packaged application:', target);
} catch (err) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log(`::error title=pack-win failed::${String(err?.stack || err).replace(/\r?\n/g, ' | ')}`);
  }
  throw err;
} finally {
  fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (fs.existsSync(release) && !fs.readdirSync(release).length) fs.rmdirSync(release);
}
