/** @fileoverview 按目标平台编译原生系统音频采集辅助程序（macOS Swift / Windows C#）。 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 检查输出文件是否不早于全部输入文件且非空，用于增量跳过编译。
 *
 * @param output 输出产物路径。
 * @param inputs 依赖的输入文件路径列表。
 * @returns 若输出产物已是最新状态则返回 true。
 */
function isUpToDate(output, inputs) {
  if (!fs.existsSync(output)) return false;
  const outStat = fs.statSync(output);
  if (outStat.size === 0) return false;
  return inputs.every(input => fs.existsSync(input) && fs.statSync(input).mtimeMs <= outStat.mtimeMs);
}

/**
 * 在 Windows 常见安装目录下查找内置的 .NET Framework C# 编译器（csc.exe）。
 *
 * @returns 找到的 csc.exe 绝对路径，未找到时返回 null。
 */
function findWindowsCsc() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'FrameworkArm64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || null;
}

/**
 * 构建当前平台的原生系统音频采集辅助程序。
 *
 * @param options 构建选项，支持强制重编、指定目标架构以及缺失工具链时降级跳过。
 * @returns 生成的可执行文件路径；若当前平台不支持或 optional 模式下缺少编译器则返回 null。
 */
export function buildNativeAudio({ force = false, targetArch = process.arch, optional = false } = {}) {
  const resourcesDir = path.join(root, 'resources');
  fs.mkdirSync(resourcesDir, { recursive: true });

  if (process.platform === 'darwin') {
    const src = path.join(root, 'native/SystemAudio.swift');
    const plist = path.join(root, 'native/SystemAudio-Info.plist');
    const out = path.join(resourcesDir, 'system-audio');
    if (!force && isUpToDate(out, [src, plist])) return out;

    const swiftArch = targetArch === 'x64' ? 'x86_64' : 'arm64';
    try {
      // 将 Info.plist 嵌入 __TEXT/__info_plist 段，使独立命令行 helper 具备 macOS 音频采集权限描述。
      execFileSync(
        'swiftc',
        [
          '-module-cache-path',
          path.join(os.tmpdir(), 'shabimianshi-swift-cache'),
          '-target',
          `${swiftArch}-apple-macosx13.0`,
          '-parse-as-library',
          '-O',
          '-Xlinker',
          '-sectcreate',
          '-Xlinker',
          '__TEXT',
          '-Xlinker',
          '__info_plist',
          '-Xlinker',
          plist,
          src,
          '-o',
          out
        ],
        { cwd: root, stdio: 'inherit' }
      );
      return out;
    } catch (error) {
      if (optional) {
        console.warn('[native-audio] swiftc unavailable, skipping native helper build:', error.message);
        return null;
      }
      throw error;
    }
  }

  if (process.platform === 'win32') {
    const src = path.join(root, 'native/SystemAudio.cs');
    const out = path.join(resourcesDir, 'system-audio.exe');
    if (!force && isUpToDate(out, [src])) return out;

    const csc = findWindowsCsc();
    if (!csc) {
      if (optional) {
        console.warn('[native-audio] Built-in .NET csc.exe not found; WebAudio loopback fallback will be used.');
        return null;
      }
      throw new Error('未找到 Windows 内置 C# 编译器 (csc.exe)，无法编译 system-audio.exe');
    }

    // 优先使用 /platform:anycpu 搭配 /unsafe 调用 WASAPI Loopback 接口。
    execFileSync(
      csc,
      ['/nologo', '/optimize+', '/unsafe', '/target:exe', '/platform:anycpu', `/out:${out}`, src],
      { cwd: root, stdio: 'inherit', windowsHide: true }
    );
    return out;
  }

  return null;
}

// 支持直接通过 CLI 调用并传入 --optional / --force 参数。
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const optional = process.argv.includes('--optional');
  const force = process.argv.includes('--force');
  const built = buildNativeAudio({ force, optional });
  if (built) console.log('Native system audio helper ready:', built);
}
