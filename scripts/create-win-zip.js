/** @fileoverview 在 Windows 上将已打包目录封装为便携版 ZIP 压缩包并生成 SHA-256 校验文件。 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'win32') throw Error('This release script must be run on Windows.');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const unpackedDir = path.join(root, 'release/win-unpacked');
const requiredArtifacts = [
  '傻逼面试.exe',
  'resources/app/dist/main/index.js',
  'resources/app/dist/renderer/mobile.html',
  'resources/app/resources/system-audio.exe',
  'resources/app/resources/probes/asr.wav',
  'resources/app/resources/probes/vision.png'
];

const missingArtifacts = requiredArtifacts.filter(relPath => {
  const fullPath = path.join(unpackedDir, relPath);
  try {
    const stat = fs.statSync(fullPath);
    return !stat.isFile() || stat.size === 0;
  } catch {
    return true;
  }
});
if (missingArtifacts.length > 0) {
  throw Error(`打包产物不完整，缺失或为空的核心文件: ${missingArtifacts.join(', ')}。请先执行 npm run pack:win。`);
}

const filename = `ShaBiMianShi-${pkg.version}-win-${process.arch}-portable.zip`;
const output = path.join(root, 'release', filename);
if (fs.existsSync(output)) fs.rmSync(output, { force: true });

const releaseDir = path.join(root, 'release');
fs.mkdirSync(releaseDir, { recursive: true });
const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-win-zip-'));
const asciiFolder = path.join(stagingRoot, 'ShaBiMianShi');
const appFolder = path.join(stagingRoot, '傻逼面试');

/**
 * 对 PowerShell 单引号字符串进行转义，避免路径中包含单引号时发生解析错误。
 *
 * @param value 待转义的字符串值。
 * @returns 已用单引号包裹并转义后的字面量。
 */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * 优先探测并使用 PowerShell 7（pwsh），缺失时回退到系统自带的 powershell.exe。
 *
 * @returns 可用的 PowerShell 可执行文件名。
 */
function resolvePowerShell() {
  for (const bin of ['pwsh.exe', 'pwsh', 'powershell.exe']) {
    try {
      execFileSync(bin, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { stdio: 'ignore' });
      return bin;
    } catch {}
  }
  return 'powershell.exe';
}

/**
 * 使用文件流分块计算指定文件的 SHA-256 十六进制摘要，避免一次性将大体积压缩包读入内存。
 *
 * @param {string} filePath 待计算校验和的文件路径。
 * @returns {Promise<string>} 小写十六进制 SHA-256 摘要。
 */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

try {
  // 先暂存到纯 ASCII 目录，规避 Node 22 在 Windows 上 fs.cpSync 写入中文目标路径的缺陷，
  // 待内容拷贝完成后再重命名为最终的中文目录名进行压缩。
  fs.cpSync(unpackedDir, asciiFolder, { recursive: true });
  fs.writeFileSync(
    path.join(asciiFolder, '使用说明.txt'),
    [
      '【傻逼面试 Windows 免安装版使用说明】',
      '',
      '1. 请先将压缩包完整解压到任意目录（不要直接在压缩包内双击运行），然后双击“傻逼面试.exe”启动。',
      '2. 当前版本未购买商业 EV 代码签名证书，首次启动如遇 Windows SmartScreen 提示“Windows 已保护你的电脑”，请点击“更多信息” -> “仍要运行”。',
      '3. 首次使用请在左侧“模型与 API”中配置你自己的模型 API（问答、图片、语音转写、向量服务）；本压缩包不包含任何个人简历、知识库或 API 密钥。',
      '4. 采集系统声音使用 Windows 原生 WASAPI Loopback（无需额外安装虚拟声卡）；防录屏捕获保护默认开启，并支持无边框纯文字隐身悬浮窗与手机端局域网实时调色、调清晰度与远程翻页。',
      '',
      '项目主页与使用指南：https://github.com/xiaobendaoke/ShaBiMianShi',
      ''
    ].join('\r\n'),
    'utf8'
  );
  fs.renameSync(asciiFolder, appFolder);
  if (!fs.existsSync(path.join(appFolder, '傻逼面试.exe'))) {
    throw new Error('Staged Windows portable folder is missing 傻逼面试.exe');
  }

  // 使用 UTF-8 编码项名并经过 Base64 编码命令传递给 PowerShell，避免中文路径乱码。
  const psScript = [
    '$ErrorActionPreference = "Stop";',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
    `[System.IO.Compression.ZipFile]::CreateFromDirectory(${psQuote(appFolder)}, ${psQuote(output)}, [System.IO.Compression.CompressionLevel]::Optimal, $true, [System.Text.Encoding]::UTF8)`
  ].join(' ');
  const encodedCommand = Buffer.from(psScript, 'utf16le').toString('base64');
  const shellBin = resolvePowerShell();

  execFileSync(shellBin, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand], {
    stdio: 'inherit'
  });

  const digest = await sha256File(output);
  fs.writeFileSync(`${output}.sha256`, `${digest}  ${filename}\n`, 'utf8');
  console.log('ZIP:', output);
  console.log('SHA256:', `${digest}  ${filename}`);
} catch (err) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log(`::error title=create-win-zip failed::${String(err?.stack || err).replace(/\r?\n/g, ' | ')}`);
  }
  throw err;
} finally {
  fs.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
