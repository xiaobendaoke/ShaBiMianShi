/**
 * @fileoverview 跨平台屏幕截图服务，支持 macOS 原生 `screencapture` 与桌面端多屏
 * 无闪烁框选截图、权限/空白校验及上传载荷自适应压缩。
 */

import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import electron from 'electron';
import type { ImageAttachment } from '../types';
/** 截图成功后的图片载荷（不包含前端附件 ID）。 */
export type ScreenCaptureResult = Omit<ImageAttachment, 'id'>;

const MAX_CAPTURE_LONG_EDGE = 1920;
const PNG_COMPRESSION_THRESHOLD_BYTES = 300 * 1024;
const JPEG_AGGRESSIVE_THRESHOLD_BYTES = 800 * 1024;

/** 图像压缩逻辑所需的最小图片接口抽象，便于脱离 Electron 原生对象做单元测试。 */
export interface CaptureImageLike {
  isEmpty: () => boolean;
  getSize: () => { width: number; height: number };
  resize: (options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }) => CaptureImageLike;
  toBitmap: () => Buffer;
  toPNG: () => Buffer;
  toJPEG: (quality: number) => Buffer;
}

/**
 * 对超高清截图（如 2.5K/4K 全屏）按长边 1920 像素等比缩放，在保持题目文字可读的同时
 * 缩小上传体积；当 PNG 超过 300 KB 且 JPEG 体积显著更小时自动切换为高质量 JPEG。
 */
export function optimizeCapturedImage(
  image: CaptureImageLike,
  rawPngBytes: Buffer,
  width: number,
  height: number
): ScreenCaptureResult {
  let workingImage = image;
  let finalWidth = width;
  let finalHeight = height;
  let pngBytes = rawPngBytes;

  const longEdge = Math.max(width, height);
  if (longEdge > MAX_CAPTURE_LONG_EDGE) {
    const scale = MAX_CAPTURE_LONG_EDGE / longEdge;
    finalWidth = Math.max(20, Math.round(width * scale));
    finalHeight = Math.max(20, Math.round(height * scale));
    workingImage = image.resize({ width: finalWidth, height: finalHeight, quality: 'best' });
    const resizedPng = workingImage.toPNG();
    if (resizedPng.length > 0) {
      pngBytes = resizedPng;
      const resizedSize = workingImage.getSize();
      if (resizedSize.width >= 20 && resizedSize.height >= 20) {
        finalWidth = resizedSize.width;
        finalHeight = resizedSize.height;
      }
    }
  }

  if (pngBytes.length > PNG_COMPRESSION_THRESHOLD_BYTES) {
    let jpegBytes = workingImage.toJPEG(86);
    if (jpegBytes.length > JPEG_AGGRESSIVE_THRESHOLD_BYTES) {
      const tighter = workingImage.toJPEG(76);
      if (tighter.length > 0 && tighter.length < jpegBytes.length) {
        jpegBytes = tighter;
      }
    }
    if (jpegBytes.length > 0 && jpegBytes.length < pngBytes.length * 0.85) {
      return {
        base64: jpegBytes.toString('base64'),
        mimeType: 'image/jpeg',
        width: finalWidth,
        height: finalHeight
      };
    }
  }

  return {
    base64: pngBytes.toString('base64'),
    mimeType: 'image/png',
    width: finalWidth,
    height: finalHeight
  };
}

function validateCapturedPng(bytes: Buffer): ScreenCaptureResult {
  if (bytes.length < 24 || bytes.subarray(1, 4).toString() !== 'PNG') throw new Error('截图格式无效，请重新选区');
  const image = electron.nativeImage.createFromBuffer(bytes);
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (image.isEmpty() || width < 20 || height < 20) throw new Error('选区过小，请包含完整题目');
  // 缩放前放宽原始 PNG 防爆上限以容纳 macOS 5K 全屏截图，压缩后再执行 16 MB 严格校验。
  if (bytes.length > 128 * 1024 * 1024 || width > 16384 || height > 16384) throw new Error('截图超出大小限制，请分成多张选区截图');
  const pixels = image.resize({ width: 64, height: 64 }).toBitmap();
  let min = 255, max = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const light = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
    min = Math.min(min, light);
    max = Math.max(max, light);
  }
  if (max - min < 2) throw new Error('截图为空白，请重新选择包含题目的区域');
  const optimized = optimizeCapturedImage(image, bytes, width, height);
  if (Buffer.byteLength(optimized.base64, 'base64') > 16 * 1024 * 1024) {
    throw new Error('截图超出大小限制，请分成多张选区截图');
  }
  return optimized;
}

async function captureScreenDarwin(mode: 'interactive' | 'fullscreen'): Promise<ScreenCaptureResult | null> {
  if (electron.systemPreferences?.getMediaAccessStatus?.('screen') === 'denied') {
    throw new Error('屏幕录制权限未授权，请到系统设置→隐私与安全性→屏幕与系统音频录制中允许本应用');
  }
  const file = path.join(os.tmpdir(), `shabimianshi_capture_${crypto.randomUUID()}.png`);
  try {
    let failure: Error | null = null;
    let stderr = '';
    await new Promise<void>(resolve =>
      execFile(
        '/usr/sbin/screencapture',
        mode === 'interactive' ? ['-i', '-s', '-x', file] : ['-m', '-x', file],
        { timeout: 120000 },
        (error, _out, err) => {
          failure = error;
          stderr = err;
          resolve();
        }
      )
    );
    if (!fs.existsSync(file)) {
      // 交互模式下用户按 Esc 取消通常表现为无文件输出且退出码为空或 1，需与权限失败区分。
      const failed = failure as { killed?: boolean; signal?: string; code?: number | string } | null;
      if (
        mode === 'interactive' &&
        (!stderr.trim() || /cancel/i.test(stderr)) &&
        !failed?.killed &&
        !failed?.signal &&
        (failed?.code === undefined || failed?.code === 1)
      ) {
        return null;
      }
      throw new Error(stderr.trim() || '截图失败或超时，请检查屏幕录制权限');
    }
    const bytes = fs.readFileSync(file);
    return validateCapturedPng(bytes);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

interface SelectionRect {
  x: number;
  y: number;
  width: number;
  height: number;
  vw: number;
  vh: number;
}

const OVERLAY_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; -webkit-user-select: none; }
  html, body { width: 100vw; height: 100vh; overflow: hidden; cursor: crosshair; background: #000; font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif; }
  #bg { position: fixed; inset: 0; width: 100vw; height: 100vh; object-fit: fill; pointer-events: none; }
  #mask { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.35); pointer-events: none; }
  #box { position: fixed; display: none; border: 2px solid #0071e3; box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.42); pointer-events: none; }
  #size { position: fixed; display: none; padding: 2px 6px; border-radius: 4px; background: rgba(29, 29, 31, 0.85); color: #fff; font-size: 11px; pointer-events: none; }
  #hint { position: fixed; top: 18px; left: 50%; transform: translateX(-50%); padding: 6px 14px; border-radius: 999px; background: rgba(29, 29, 31, 0.82); color: #fff; font-size: 12px; letter-spacing: 0.01em; pointer-events: none; box-shadow: 0 4px 12px rgba(0,0,0,0.25); }
</style>
</head>
<body>
  <img id="bg" />
  <div id="mask"></div>
  <div id="box"></div>
  <div id="size"></div>
  <div id="hint">拖拽鼠标框选题目区域 · 松开完成 · 按 Esc 或右键取消</div>
</body>
</html>`;

function matchSourceForDisplay(
  display: electron.Display,
  displayIndex: number,
  sources: electron.DesktopCapturerSource[],
  totalDisplays: number
): electron.DesktopCapturerSource | undefined {
  const validSources = sources.filter(s => !s.thumbnail.isEmpty());
  if (!validSources.length) return undefined;

  const byDisplayId = validSources.find(s => s.display_id && String(s.display_id) === String(display.id));
  if (byDisplayId) return byDisplayId;

  const indexedSource = sources[displayIndex];
  if (indexedSource && !indexedSource.thumbnail.isEmpty() && (!indexedSource.display_id || String(indexedSource.display_id) === String(display.id))) {
    return indexedSource;
  }

  const byScreenIndex = validSources.find(s => !s.display_id && s.id.startsWith(`screen:${displayIndex}:`));
  if (byScreenIndex) return byScreenIndex;

  // 多屏场景下未匹配到对应副屏时返回 undefined 以跳过异常副屏，绝不将主屏画面克隆到副屏遮罩上。
  return totalDisplays === 1 ? validSources[0] : undefined;
}

async function selectRegionAcrossDisplays(
  targets: Array<{ display: electron.Display; image: electron.NativeImage; isCursorDisplay: boolean }>
): Promise<{ image: electron.NativeImage; rect: SelectionRect } | null> {
  const windows: electron.BrowserWindow[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  try {
    const selectionRaces: Array<Promise<{ image: electron.NativeImage; rect: SelectionRect } | null>> = [];

    for (const target of targets) {
      const { bounds } = target.display;
      const win = new electron.BrowserWindow({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        show: false,
        frame: false,
        transparent: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreen: false,
        enableLargerThanScreen: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        backgroundColor: '#000000',
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true
        }
      });
      windows.push(win);
      win.setBounds(bounds);
      win.setAlwaysOnTop(true, 'screen-saver');

      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(OVERLAY_HTML));
      const dataUrl = target.image.toDataURL();
      await win.webContents.executeJavaScript(
        ` (async () => {
            const bg = document.getElementById('bg');
            bg.src = ${JSON.stringify(dataUrl)};
            if (bg.decode) { try { await bg.decode(); } catch {} }
          })()`,
        true
      );
      win.setBounds(bounds);

      const userChoice = (win.webContents.executeJavaScript(
        `new Promise(resolve => {
          const mask = document.getElementById('mask');
          const box = document.getElementById('box');
          const size = document.getElementById('size');
          let startX = 0, startY = 0, dragging = false;
          const cancel = () => resolve(null);
          window.addEventListener('keydown', e => { if (e.key === 'Escape') cancel(); });
          window.addEventListener('contextmenu', e => { e.preventDefault(); cancel(); });
          window.addEventListener('mousedown', e => {
            if (e.button === 2) { cancel(); return; }
            if (e.button !== 0) return;
            window.focus();
            dragging = true;
            startX = e.clientX;
            startY = e.clientY;
            mask.style.display = 'none';
            box.style.display = 'block';
            box.style.left = startX + 'px';
            box.style.top = startY + 'px';
            box.style.width = '0px';
            box.style.height = '0px';
          });
          window.addEventListener('mousemove', e => {
            if (!dragging) return;
            const x = Math.min(startX, e.clientX);
            const y = Math.min(startY, e.clientY);
            const w = Math.abs(e.clientX - startX);
            const h = Math.abs(e.clientY - startY);
            box.style.left = x + 'px';
            box.style.top = y + 'px';
            box.style.width = w + 'px';
            box.style.height = h + 'px';
            size.style.display = 'block';
            size.style.left = Math.min(window.innerWidth - 80, x + w + 6) + 'px';
            size.style.top = Math.min(window.innerHeight - 24, y + h + 6) + 'px';
            size.textContent = Math.round(w) + ' × ' + Math.round(h);
          });
          window.addEventListener('mouseup', e => {
            if (!dragging || e.button !== 0) return;
            dragging = false;
            const x = Math.min(startX, e.clientX);
            const y = Math.min(startY, e.clientY);
            const width = Math.abs(e.clientX - startX);
            const height = Math.abs(e.clientY - startY);
            if (width < 10 || height < 10) {
              box.style.display = 'none';
              size.style.display = 'none';
              mask.style.display = 'block';
              return;
            }
            resolve({ x, y, width, height, vw: window.innerWidth, vh: window.innerHeight });
          });
        })`,
        true
      ) as Promise<SelectionRect | null>)
        .then(rect => (rect ? { image: target.image, rect } : null))
        // 销毁非激活屏或前置窗口初始化失败时，静默吞掉挂起脚本的拒绝，避免主进程抛出 unhandledRejection。
        .catch(() => null);

      const closed = new Promise<null>(resolve => win.once('closed', () => {
        if (!settled) resolve(null);
      }));

      selectionRaces.push(userChoice, closed);
    }

    // 所有遮罩层预解码完成后同时显示，避免跨屏全屏切换时出现闪烁。
    let focusWin: electron.BrowserWindow | undefined;
    let focusBounds: electron.Rectangle | undefined;
    windows.forEach((win, index) => {
      const bounds = targets[index]?.display.bounds;
      if (targets[index]?.isCursorDisplay) {
        focusWin = win;
        focusBounds = bounds;
      }
      win.showInactive();
      // 显示后补调一次 setBounds，修正 Windows 异构 DPI 副屏的遮罩尺寸与位置偏移。
      if (bounds) {
        try { win.setBounds(bounds); } catch {}
      }
    });
    const activeWin = focusWin || windows[0];
    const activeBounds = focusBounds || targets[0]?.display.bounds;
    activeWin?.show();
    if (activeWin && activeBounds) {
      try { activeWin.setBounds(activeBounds); } catch {}
    }
    activeWin?.focus();

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('选区截图超时')), 120000);
    });

    const chosen = await Promise.race([...selectionRaces, timeoutPromise]);
    settled = true;
    return chosen;
  } finally {
    settled = true;
    clearTimeout(timer);
    for (const win of windows) {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {
        // 忽略并发销毁时的窗口状态异常。
      }
    }
  }
}

async function captureScreenDesktop(mode: 'interactive' | 'fullscreen'): Promise<ScreenCaptureResult | null> {
  const cursor = electron.screen.getCursorScreenPoint?.() || { x: 0, y: 0 };
  const primary = electron.screen.getPrimaryDisplay();
  const displays = electron.screen.getAllDisplays?.()?.length ? electron.screen.getAllDisplays() : [primary];
  const cursorDisplay = electron.screen.getDisplayNearestPoint?.(cursor) || primary;

  let maxPhysicalWidth = 1;
  let maxPhysicalHeight = 1;
  for (const d of displays) {
    const sf = d.scaleFactor || 1;
    maxPhysicalWidth = Math.max(maxPhysicalWidth, Math.round(d.bounds.width * sf));
    maxPhysicalHeight = Math.max(maxPhysicalHeight, Math.round(d.bounds.height * sf));
  }

  let captureTimer: ReturnType<typeof setTimeout> | undefined;
  const sources = await Promise.race([
    electron.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: maxPhysicalWidth, height: maxPhysicalHeight }
    }),
    new Promise<never>((_, reject) => {
      // 防止显卡驱动挂起或安全桌面状态下 desktopCapturer 永久阻塞。
      captureTimer = setTimeout(() => reject(new Error('获取屏幕画面超时，请检查显示驱动状态')), 15000);
    })
  ]).finally(() => clearTimeout(captureTimer));

  if (!sources.length || sources.every(s => s.thumbnail.isEmpty())) {
    throw new Error('无法获取屏幕画面，请确认当前未处于锁屏或受保护安全桌面');
  }

  if (mode === 'fullscreen') {
    const idx = Math.max(0, displays.findIndex(d => d.id === cursorDisplay.id));
    const matched = matchSourceForDisplay(cursorDisplay, idx, sources, displays.length);
    if (!matched || matched.thumbnail.isEmpty()) {
      throw new Error('无法获取当前显示器画面');
    }
    return validateCapturedPng(matched.thumbnail.toPNG());
  }

  const targets = displays
    .map((display, idx) => {
      const source = matchSourceForDisplay(display, idx, sources, displays.length);
      return source ? { display, image: source.thumbnail, isCursorDisplay: display.id === cursorDisplay.id } : null;
    })
    .filter((item): item is { display: electron.Display; image: electron.NativeImage; isCursorDisplay: boolean } => item !== null);

  if (!targets.length) {
    throw new Error('无法获取显示器画面');
  }

  const chosen = await selectRegionAcrossDisplays(targets);
  if (!chosen) return null;

  const { image: fullImage, rect } = chosen;
  const imgSize = fullImage.getSize();
  const scaleX = imgSize.width / Math.max(1, rect.vw);
  const scaleY = imgSize.height / Math.max(1, rect.vh);
  const cropX = Math.max(0, Math.min(imgSize.width - 1, Math.round(rect.x * scaleX)));
  const cropY = Math.max(0, Math.min(imgSize.height - 1, Math.round(rect.y * scaleY)));
  const cropW = Math.max(1, Math.min(imgSize.width - cropX, Math.round(rect.width * scaleX)));
  const cropH = Math.max(1, Math.min(imgSize.height - cropY, Math.round(rect.height * scaleY)));

  const cropped = fullImage.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
  return validateCapturedPng(cropped.toPNG());
}

/**
 * 截取屏幕画面；用户主动取消交互式选区时返回 `null`。
 * @param mode `interactive` 为框选截图，`fullscreen` 为当前光标所在显示器全屏截图。
 */
export async function captureScreen(mode: 'interactive' | 'fullscreen' = 'interactive'): Promise<ScreenCaptureResult | null> {
  if (process.platform === 'darwin') {
    return captureScreenDarwin(mode);
  }
  return captureScreenDesktop(mode);
}
