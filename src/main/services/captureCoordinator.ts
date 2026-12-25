/** @fileoverview 截图选区期间的窗口隐藏、状态恢复与互斥协调器。 */

interface WindowLike { isDestroyed(): boolean; isVisible(): boolean; isFocused(): boolean; hide(): void; showInactive(): void; focus(): void; }
/** 协调截图选区前后的窗口隐藏与恢复，并保证同一时刻仅执行一个选区流程。 */
export class CaptureCoordinator {
  busy = false;
  constructor(private windows: () => WindowLike[], private changed: (busy: boolean) => void, private diagnostic: (stage:string)=>void = ()=>{}) {}
  async run<T>(capture: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error('正在选区，请完成或取消当前截图');
    let snapshots: Array<{ window: WindowLike; visible: boolean; focused: boolean; fullScreen: boolean }> = [];
    try {
      this.busy = true;
      // 排除已最小化窗口，防止恢复时将最小化的主窗口强行弹出桌面。
      snapshots = this.windows()
        .filter(window => !window.isDestroyed() && !Boolean((window as any).isMinimized?.()))
        .map(window => ({
          window,
          visible: window.isVisible(),
          focused: window.isFocused(),
          fullScreen: Boolean((window as any).isFullScreen?.())
        }));
      this.changed(true); this.diagnostic('hiding');
      for (const s of snapshots) if (s.visible) s.window.hide();
      // 轮询等待系统合成器完成隐藏；跳过 macOS 独立全屏 Space 窗口以避免卡死 2 秒超时。
      const deadline=Date.now()+2000;
      while(snapshots.some(s=>s.visible&&!s.fullScreen&&!s.window.isDestroyed()&&!Boolean((s.window as any).isFullScreen?.())&&s.window.isVisible())) {
        if(Date.now()>deadline)throw Error('应用窗口未能隐藏，未启动选区，请完整重启后重试');
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      this.diagnostic('hidden');
      // 额外留出帧缓冲时间，确保透明层与阴影已从桌面画面清除。
      await new Promise(resolve => setTimeout(resolve, 150));
      this.diagnostic('selecting');
      return await capture();
    } finally {
      this.diagnostic('restoring');
      try {
        for (const s of snapshots) {
          try {if (s.visible && !s.window.isDestroyed()) s.window.showInactive();} catch { /* 即使某个窗口在选区期间被并发关闭，也继续恢复其余窗口。 */ }
        }
        const focused = snapshots.find(s => s.visible && s.focused && !s.window.isDestroyed());
        try { focused?.window.focus(); } catch {}
      } finally { this.busy = false; this.changed(false); this.diagnostic('restored'); }
    }
  }
}
