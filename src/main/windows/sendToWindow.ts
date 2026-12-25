/** @fileoverview 安全地向 Electron 渲染窗口发送 IPC 消息的辅助函数。 */

import type { BrowserWindow } from 'electron';

/**
 * 向指定窗口发送 IPC 消息；窗口或其 WebContents 已销毁时静默跳过。
 *
 * @param window 目标浏览器窗口，允许为 null。
 * @param channel IPC 通道名称。
 * @param args 透传给渲染进程的消息参数。
 */
export function sendToWindow(window: BrowserWindow | null, channel: string, ...args: any[]) {
  if (!window || window.isDestroyed()) return;
  // WebContents 可能在所属 BrowserWindow 触发 closed 事件前就被销毁。
  const contents = window.webContents;
  if (contents.isDestroyed()) return;
  try {
    contents.send(channel, ...args);
  } catch (error) {
    // 销毁动作也可能发生在存活检查与原生 send 调用之间。
    if (window.isDestroyed() || contents.isDestroyed()) return;
    if (error instanceof Error && error.message === 'Object has been destroyed') return;
    throw error;
  }
}
