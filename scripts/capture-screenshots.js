/** @fileoverview 启动离屏 Electron 窗口并截取主视图与悬浮窗预览图。 */

import { app, BrowserWindow, ipcMain } from 'electron';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const screenshotDir = path.join(rootDir, 'screenshots');
fs.mkdirSync(screenshotDir, { recursive: true });

/** 注册离屏截图所需的最小握手与初始状态 IPC，确保通过 RuntimeGate 版本校验且无未注册通道报错。 */
function registerMockIpc() {
  let buildId = 'development';
  let ipcVersion = 2;
  const buildInfoPath = path.join(rootDir, 'dist/build-info.json');
  if (fs.existsSync(buildInfoPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
      if (parsed?.buildId) buildId = parsed.buildId;
      if (typeof parsed?.ipcVersion === 'number') ipcVersion = parsed.ipcVersion;
    } catch {}
  }

  const defaultFloatingState = {
    mode: 'card',
    cardOpacity: 0.92,
    ghostOpacity: 0.42,
    textColor: '#7a7f88',
    fontSize: 13,
    blur: 0,
    monoFont: true,
    codeOnly: false,
    autoScroll: false,
    opacity: 0.92,
    visible: true,
    clickThrough: false,
    scroll: { scrollTop: 0, scrollHeight: 0, clientHeight: 0, progress: 0, page: 1, totalPages: 1 }
  };

  ipcMain.handle('app:get-runtime-info', () => ({
    buildId,
    ipcVersion,
    startedAt: Date.now(),
    pid: process.pid,
    dataDirectory: os.tmpdir(),
    schemaVersion: 2,
    ready: true,
    capabilities: ['capture-v2', 'audio-v2', 'memory-v2'],
    keyHealth: { state: 'ok' }
  }));
  ipcMain.handle('app:get-version', () => '1.0.0');
  ipcMain.handle('kb:get-libraries', () => []);
  ipcMain.handle('kb:get-documents', () => []);
  ipcMain.handle('kb:get-ingestion-stats', () => ({ total: 0, completed: 0, processing: 0, queued: 0, failed: 0 }));
  ipcMain.handle('chat:get-sessions', () => []);
  ipcMain.handle('chat:get-selected-session', () => null);
  ipcMain.handle('chat:get-active-turn', () => null);
  ipcMain.handle('chat:get-turns', () => []);
  ipcMain.handle('interview:shortcuts', () => []);
  ipcMain.handle('audio:stop', () => undefined);
  ipcMain.handle('window:get-click-through', () => false);
  ipcMain.handle('window:get-floating-state', () => defaultFloatingState);
  ipcMain.handle('window:get-content-protection', () => true);
  ipcMain.handle('lan:get-status', () => ({
    enabled: false,
    running: false,
    port: 52180,
    url: '',
    pairCode: '',
    qrSvg: '',
    allowControl: true,
    connectedClients: 0,
    selectedAddress: '',
    interfaces: [],
    firewall: { supported: false, state: 'not_applicable' }
  }));
  ipcMain.on('window:report-floating-scroll', () => {});
}

app.whenReady().then(async () => {
  registerMockIpc();

  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: {
      preload: path.join(rootDir, 'dist/preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  await win.loadFile(path.join(rootDir, 'dist/renderer/index.html'));
  await new Promise(r => setTimeout(r, 1500));

  // 1. 截取主 Copilot 视图。
  const img1 = await win.webContents.capturePage();
  fs.writeFileSync(path.join(screenshotDir, 'copilot-main.png'), img1.toPNG());
  console.log('Saved screenshot: screenshots/copilot-main.png');

  // 2. 截取无边框透明悬浮窗视图。
  const floatWin = new BrowserWindow({
    width: 480,
    height: 380,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: {
      preload: path.join(rootDir, 'dist/preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  await floatWin.loadFile(path.join(rootDir, 'dist/renderer/index.html'), { hash: '/floating' });
  await new Promise(r => setTimeout(r, 1200));
  const img2 = await floatWin.webContents.capturePage();
  fs.writeFileSync(path.join(screenshotDir, 'floating-window.png'), img2.toPNG());
  console.log('Saved screenshot: screenshots/floating-window.png');

  app.quit();
});
