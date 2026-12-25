/** @fileoverview 验证 sendToWindow 在窗口已销毁、发送竞态时的容错行为，并确保非销毁类异常照常抛出。 */
import assert from 'node:assert/strict';
import { sendToWindow } from '../src/main/windows/sendToWindow';

const received: unknown[][] = [];
const live = { isDestroyed: () => false, webContents: {
  isDestroyed: () => false, send: (...args: unknown[]) => received.push(args)
} };
const destroyedContents = { isDestroyed: () => false, webContents: {
  isDestroyed: () => true, send: () => { throw Error('must not send'); }
} };
sendToWindow(null, 'audio:state');
sendToWindow({ isDestroyed: () => true } as any, 'audio:state');
sendToWindow(destroyedContents as any, 'audio:state');
const race = { isDestroyed: () => false, webContents: {
  isDestroyed: () => false, send: () => { throw new TypeError('Object has been destroyed'); }
} };
// 正在关闭的接收窗口不得中断向存活窗口的消息投递。
for (const window of [destroyedContents, race, live]) {
  sendToWindow(window as any, 'audio:state', { running: false });
}
assert.deepEqual(received, [['audio:state', { running: false }]]);
// 与窗口销毁无关的异常必须原样抛出，避免吞掉真实错误。
assert.throws(() => sendToWindow({ ...live, webContents: {
  isDestroyed: () => false, send: () => { throw Error('unrelated failure'); }
} } as any, 'audio:state'), /unrelated failure/);
console.log('PASS window destruction, send race, surviving recipient and unrelated errors');
