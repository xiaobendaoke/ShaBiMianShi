/** @fileoverview 构建、组装、重签并原子发布 macOS .app 应用包。 */

import fs from 'node:fs';
import { assertAppStopped, publishSingleApp } from './macAppRelease.js';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildNativeAudio } from './build-native-audio.js';
import { ensureIcons, generateMacIcns } from './generate-icons.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const targetArch = process.env.TARGET_ARCH || (process.arch === 'x64' ? 'x64' : 'arm64');
const target = path.join(root, `release/mac-${targetArch}/傻逼面试.app`);
assertAppStopped(target);

// 1. 生成图标、编译原生音频辅助程序并执行完整构建。
ensureIcons();
const expectedMachArch = targetArch === 'x64' ? 'x86_64' : targetArch;
let forceNativeAudio = targetArch !== process.arch;
const existingNativeAudio = path.join(root, 'resources/system-audio');
if (!forceNativeAudio && fs.existsSync('/usr/bin/lipo') && fs.existsSync(existingNativeAudio)) {
  try {
    const helperArchs = execFileSync('/usr/bin/lipo', ['-archs', existingNativeAudio], { encoding: 'utf8' })
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!helperArchs.includes(expectedMachArch) && !helperArchs.includes(targetArch)) {
      forceNativeAudio = true;
    }
  } catch {}
}
buildNativeAudio(forceNativeAudio ? { targetArch, force: true } : { targetArch });
execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
const { buildId } = JSON.parse(fs.readFileSync(path.join(root, 'dist/build-info.json'), 'utf8'));
const release = path.join(root, 'release/builds', buildId);
const staging = path.join(release, '.傻逼面试-staging.app');
const runtime = path.join(root, 'node_modules/electron/dist/Electron.app');
const electronInstaller = path.join(root, 'node_modules/electron/install.js');
if (!fs.existsSync(runtime) && fs.existsSync(electronInstaller)) {
  execFileSync(process.execPath, [electronInstaller], { cwd: root, stdio: 'inherit' });
}
if (!fs.existsSync(runtime)) throw new Error('Electron runtime is missing');
const electronBinary = path.join(runtime, 'Contents/MacOS/Electron');
if (fs.existsSync('/usr/bin/lipo') && fs.existsSync(electronBinary)) {
  const archs = execFileSync('/usr/bin/lipo', ['-archs', electronBinary], { encoding: 'utf8' })
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const hasTargetArch = archs.includes(expectedMachArch) || archs.includes(targetArch);
  const isUniversal = archs.includes('x86_64') && archs.includes('arm64');
  if (!hasTargetArch && !isUniversal) {
    throw new Error(
      `当前 Electron 运行时架构为 [${archs.join(', ')}]，不包含目标架构 ${targetArch} (${expectedMachArch})；` +
        `请先安装对应架构的 Electron（例如 npm_config_arch=${targetArch} node node_modules/electron/install.js）后再打包。`
    );
  }
}
fs.mkdirSync(release, { recursive: true });
fs.rmSync(staging, { recursive: true, force: true });
fs.cpSync(runtime, staging, { recursive: true, verbatimSymlinks: true });
const resources = path.join(staging, 'Contents/Resources/app');
fs.mkdirSync(resources, { recursive: true });
fs.cpSync(path.join(root, 'dist'), path.join(resources, 'dist'), { recursive: true });
fs.copyFileSync(path.join(root, 'package.json'), path.join(resources, 'package.json'));
// 打包 macOS 版本时排除 Windows PE 辅助二进制与 ICO 图标。
fs.cpSync(path.join(root, 'resources'), path.join(resources, 'resources'), {
  recursive: true,
  filter: source => path.basename(source) !== 'system-audio.exe' && path.basename(source) !== 'icon.ico'
});
// 仅携带运行时依赖；若拷入 devDependencies 会额外嵌入一份 Electron 应用，
// 增加不必要的 macOS Bundle 扫描与签名开销。
const copied = new Set();
/**
 * 递归拷贝运行时依赖及其子依赖至应用 resources/node_modules。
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
  fs.cpSync(source, path.join(resources, 'node_modules', relative), { recursive: true, verbatimSymlinks: true });
  const dependency = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  for (const child of Object.keys({ ...dependency.dependencies, ...dependency.optionalDependencies })) {
    copyDependency(child, source);
  }
}
for (const name of Object.keys(pkg.dependencies)) copyDependency(name);

const icnsPath = path.join(staging, 'Contents/Resources/傻逼面试.icns');
const hasCustomIcns = generateMacIcns(icnsPath);

// 2. 更新 Info.plist 元数据与 macOS 隐私权限说明。
const plist = path.join(staging, 'Contents/Info.plist');
for (const [key, value] of Object.entries({
  CFBundleDisplayName: '傻逼面试',
  CFBundleName: '傻逼面试',
  CFBundleIdentifier: pkg.build.appId,
  CFBundleShortVersionString: pkg.version,
  CFBundleVersion: pkg.version,
  ...(hasCustomIcns ? { CFBundleIconFile: '傻逼面试.icns' } : {})
})) {
  execFileSync('plutil', ['-replace', key, '-string', value, plist]);
}
for (const [key, value] of Object.entries({
  NSMicrophoneUsageDescription: '用于持续收听面试问题并自动转写。',
  NSAudioCaptureUsageDescription: '用于转写会议播放的面试问题。',
  NSScreenCaptureUsageDescription: '用于选区截图识别编程题及捕获会议音频。'
})) {
  execFileSync('plutil', ['-replace', key, '-string', value, plist]);
}
// 执行本地临时（ad-hoc）签名；不包含 Developer ID 正式签名或公证流程。
execFileSync('codesign', ['--force', '--deep', '--sign', '-', staging], { stdio: 'inherit' });
try {
  const previous = publishSingleApp(staging, target);
  const manifest = path.join(root, 'release/latest-build.json');
  fs.writeFileSync(manifest + '.tmp', JSON.stringify({ buildId, arch: targetArch, path: target }, null, 2));
  fs.renameSync(manifest + '.tmp', manifest);
  if (previous) console.log('Previous application moved to Trash:', previous);
  console.log('Packaged application:', target);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
  if (fs.existsSync(release) && !fs.readdirSync(release).length) fs.rmdirSync(release);
}
