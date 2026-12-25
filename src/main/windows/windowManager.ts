/** @fileoverview 管理主窗口与悬浮辅助窗口的生命周期、位置持久化、隐身穿透及跨窗口广播。 */

import electron from 'electron';
import type { BrowserWindow } from 'electron';
const { screen, app, nativeTheme } = electron;
const BrowserWindowConstructor = electron.BrowserWindow;
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { sendToWindow } from './sendToWindow';
import {
  activeFloatingOpacity,
  DEFAULT_FLOATING_CONFIG,
  DEFAULT_FLOATING_SCROLL,
  sanitizeFloatingBounds,
  sanitizeFloatingConfig,
  sanitizeScrollAction,
  sanitizeScrollMetrics,
  type FloatingBounds,
  type FloatingConfig,
  type FloatingConfigPatch,
  type FloatingScrollAction,
  type FloatingScrollMetrics,
  type FloatingState
} from '../../shared/floating';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 按当前运行平台解析窗口图标路径；macOS 交由应用包图标处理。 */
function resolveWindowIcon(): string | undefined {
  if (process.platform === 'darwin') return undefined;
  const baseDir = process.env.SHABIMIANSHI_RESOURCE_DIR || app?.getAppPath?.() || path.resolve(__dirname, '../..');
  const iconName = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const candidate = path.join(baseDir, 'resources', iconName);
  return fs.existsSync(candidate) ? candidate : undefined;
}

/** 统一管理应用主窗口、悬浮窗状态与跨窗口事件广播。 */
export class WindowManager {
  private mainWindow: BrowserWindow | null = null;
  private floatingWindow: BrowserWindow | null = null;
  private contentProtection: boolean = true;
  private isClickThrough: boolean = false;
  private floatingConfig: FloatingConfig = { ...DEFAULT_FLOATING_CONFIG };
  private floatingBounds: FloatingBounds | null = null;
  private floatingScroll: FloatingScrollMetrics = { ...DEFAULT_FLOATING_SCROLL };
  private onFloatingConfigPersist?: (config: FloatingConfig) => void;
  private onFloatingBoundsPersist?: (bounds: FloatingBounds) => void;
  private boundsSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private boundsDirty: boolean = false;
  private lastFloatingStateJson: string = '';
  private displayListenersBound: boolean = false;
  private broadcastListeners = new Set<(channel: string, args: any[]) => void>();

  constructor() {}

  /**
   * 注册跨窗口广播监听器。
   *
   * @param listener 收到广播事件时的回调函数。
   * @returns 用于注销该监听器的清理函数。
   */
  public onBroadcast(listener: (channel: string, args: any[]) => void): () => void {
    this.broadcastListeners.add(listener);
    return () => {
      this.broadcastListeners.delete(listener);
    };
  }

  /**
   * 在启动阶段恢复已持久化的悬浮窗配置与位置，并绑定持久化回调，不提前创建窗口。
   *
   * @param initial 待恢复的初始配置与窗口几何信息。
   * @param handlers 配置或位置变更时的持久化回调。
   */
  public initFloatingPersistence(
    initial: { config?: unknown; bounds?: unknown },
    handlers: {
      onConfig?: (config: FloatingConfig) => void;
      onBounds?: (bounds: FloatingBounds) => void;
    } = {}
  ) {
    this.onFloatingConfigPersist = handlers.onConfig;
    this.onFloatingBoundsPersist = handlers.onBounds;
    if (initial.config !== undefined) {
      this.floatingConfig = sanitizeFloatingConfig(initial.config, DEFAULT_FLOATING_CONFIG);
      if (this.floatingConfig.mode === 'ghost') {
        this.isClickThrough = true;
      }
    }
    if (initial.bounds !== undefined) {
      this.floatingBounds = sanitizeFloatingBounds(initial.bounds);
    }
  }

  /** 限制窗口打开新窗与跨源导航，仅放行本地 file:// 与开发服务同源页面。 */
  private hardenWindowNavigation(window: BrowserWindow): void {
    const contents = window.webContents;
    if (!contents) return;
    contents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    contents.on?.('will-navigate', (event, targetUrl) => {
      if (this.isAllowedNavigationUrl(targetUrl)) return;
      event.preventDefault();
    });
  }

  /** 判断目标导航地址是否属于允许的本地打包协议或开发服务器同源地址。 */
  private isAllowedNavigationUrl(targetUrl: string): boolean {
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol === 'file:') return true;
      const devUrl = process.env.VITE_DEV_SERVER_URL;
      if (devUrl) {
        const devOrigin = new URL(devUrl).origin;
        return parsed.origin === devOrigin;
      }
      return false;
    } catch {
      return false;
    }
  }

  /** 加载开发服务器或本地打包页面，并针对启动期瞬时故障提供单次重试。 */
  private loadContent(window: BrowserWindow, floating = false) {
    const url = process.env.VITE_DEV_SERVER_URL;
    let retries = 0;
    const load = () => {
      if (window.isDestroyed()) return;
      const operation = url
        ? window.loadURL(url + (floating ? '#/floating' : ''))
        : window.loadFile(path.join(__dirname, '../renderer/index.html'), floating ? { hash: '/floating' } : {});
      void operation.catch(() => {
        if (!window.isDestroyed() && retries++ === 0) setTimeout(load, 500);
      });
    };
    // 启动期间网络服务重启可能导致首次导航停留在 about:blank 且 loadFile 不报错；仅重试一次，绝不重载进行中的面试页面。
    const watchdog = setTimeout(() => {
      if (
        !window.isDestroyed() &&
        !window.webContents.isDestroyed() &&
        !window.webContents.getURL().startsWith('file:') &&
        !url &&
        retries++ === 0
      ) {
        load();
      }
    }, 10000);
    window.once('closed', () => clearTimeout(watchdog));
    load();
  }

  /**
   * 创建或聚焦应用主窗口。
   *
   * @returns 主窗口实例。
   */
  public createMainWindow(): BrowserWindow {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this.mainWindow.isMinimized?.()) {
        this.mainWindow.restore?.();
      }
      this.mainWindow.focus();
      return this.mainWindow;
    }

    // 界面固定为浅色主题，原生控件与菜单也同步锁定为浅色。
    if (nativeTheme) nativeTheme.themeSource = 'light';

    const isMac = process.platform === 'darwin';
    const isWin = process.platform === 'win32';
    const icon = resolveWindowIcon();

    this.mainWindow = new BrowserWindowConstructor({
      width: 1200,
      height: 800,
      minWidth: 900,
      minHeight: 600,
      title: '傻逼面试 - 知识库与面试辅助',
      ...(icon ? { icon } : {}),
      ...(isMac
        ? {
            // macOS 统一标题栏：将红黄绿窗口按钮嵌入白色侧边栏左上角。
            titleBarStyle: 'hiddenInset' as const,
            trafficLightPosition: { x: 18, y: 18 }
          }
        : isWin
          ? {
              // Windows 沉浸式标题栏：原生窗口控制按钮嵌入 52px 顶部栏。
              titleBarStyle: 'hidden' as const,
              titleBarOverlay: {
                color: '#ffffff',
                symbolColor: '#1d1d1f',
                height: 52
              },
              autoHideMenuBar: true
            }
          : {
              autoHideMenuBar: true
            }),
      backgroundColor: '#ffffff',
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });

    if (this.contentProtection) {
      // 开启内容保护，避免屏幕共享或截屏时暴露辅助窗口。
      this.mainWindow.setContentProtection(true);
    }

    this.hardenWindowNavigation(this.mainWindow);
    this.loadContent(this.mainWindow);

    this.mainWindow.on('closed', () => {
      this.mainWindow = null;
      // 主窗口关闭后同步销毁存活悬浮窗，防止残留穿透幽灵窗并确保进程干净触发 window-all-closed 退出。
      if (this.floatingWindow && !this.floatingWindow.isDestroyed()) {
        const floating = this.floatingWindow;
        this.floatingWindow = null;
        floating.close();
      }
    });

    return this.mainWindow;
  }

  /** 计算悬浮窗初始位置；若历史位置已脱离所有显示器可视区域，则回退到主屏右上角。 */
  private resolveFloatingInitialBounds(): FloatingBounds {
    const primaryWorkArea = screen.getPrimaryDisplay().workArea;
    const fallback: FloatingBounds = {
      width: 480,
      height: 380,
      x: Math.max(primaryWorkArea.x + 20, primaryWorkArea.x + primaryWorkArea.width - 500),
      y: primaryWorkArea.y + 100
    };
    const saved = this.floatingBounds;
    if (!saved) return fallback;

    const displays = screen.getAllDisplays?.() || [screen.getPrimaryDisplay()];
    const visibleOnAnyDisplay = displays.some(display => {
      const area = display.workArea;
      const overlapX = Math.min(saved.x + saved.width, area.x + area.width) - Math.max(saved.x, area.x);
      const overlapY = Math.min(saved.y + saved.height, area.y + area.height) - Math.max(saved.y, area.y);
      return overlapX >= 80 && overlapY >= 60 && saved.y >= area.y;
    });
    return visibleOnAnyDisplay ? saved : fallback;
  }

  /**
   * 校验并纠偏存活悬浮窗的位置与尺寸，确保与任一显示器工作区至少有 80x60 交集且顶部拖拽栏不越过工作区上边界。
   */
  public ensureFloatingBoundsVisible() {
    if (!this.floatingWindow || this.floatingWindow.isDestroyed() || !screen?.getPrimaryDisplay) return;
    const current = sanitizeFloatingBounds(this.floatingWindow.getBounds?.());
    if (!current) return;

    const primaryWorkArea = screen.getPrimaryDisplay().workArea;
    const displays = screen.getAllDisplays?.() || [screen.getPrimaryDisplay()];
    const visibleOnAnyDisplay = displays.some(display => {
      const area = display.workArea;
      const overlapX = Math.min(current.x + current.width, area.x + area.width) - Math.max(current.x, area.x);
      const overlapY = Math.min(current.y + current.height, area.y + area.height) - Math.max(current.y, area.y);
      return overlapX >= 80 && overlapY >= 60 && current.y >= area.y;
    });
    if (visibleOnAnyDisplay) return;

    const targetWorkArea = screen.getDisplayMatching?.(current)?.workArea || primaryWorkArea;
    const width = Math.max(Math.min(240, targetWorkArea.width), Math.min(current.width, targetWorkArea.width));
    const height = Math.max(Math.min(140, targetWorkArea.height), Math.min(current.height, targetWorkArea.height));
    const maxX = Math.max(targetWorkArea.x, targetWorkArea.x + targetWorkArea.width - width);
    const maxY = Math.max(targetWorkArea.y, targetWorkArea.y + targetWorkArea.height - height);
    const corrected: FloatingBounds = {
      x: Math.round(Math.min(Math.max(current.x, targetWorkArea.x), maxX)),
      y: Math.round(Math.min(Math.max(current.y, targetWorkArea.y), maxY)),
      width: Math.round(width),
      height: Math.round(height)
    };
    this.floatingWindow.setBounds?.(corrected);
    this.floatingBounds = corrected;
    this.scheduleSaveFloatingBounds();
  }

  /** 在首次创建真实悬浮窗后绑定显示器热插拔与分辨率变更监听，动态把越界窗口拉回可见工作区。 */
  private bindDisplayListeners() {
    if (this.displayListenersBound || !this.floatingWindow || this.floatingWindow.isDestroyed() || !screen?.on) return;
    this.displayListenersBound = true;
    const handleDisplayChange = () => {
      if (this.floatingWindow && !this.floatingWindow.isDestroyed()) {
        this.ensureFloatingBoundsVisible();
      }
    };
    screen.on('display-removed', handleDisplayChange);
    screen.on('display-metrics-changed', handleDisplayChange);
  }

  /** 防抖保存悬浮窗位置与尺寸，避免拖拽或缩放过程中高频写入磁盘。 */
  private scheduleSaveFloatingBounds() {
    if (!this.floatingWindow || this.floatingWindow.isDestroyed()) return;
    const immediate = sanitizeFloatingBounds(this.floatingWindow.getBounds?.());
    if (immediate) {
      this.floatingBounds = immediate;
    }
    this.boundsDirty = true;
    if (this.boundsSaveTimer) clearTimeout(this.boundsSaveTimer);
    this.boundsSaveTimer = setTimeout(() => {
      this.boundsSaveTimer = null;
      this.flushBoundsPersistence();
    }, 350);
  }

  /**
   * 立即刷写尚未落盘的悬浮窗位置与尺寸，避免窗口关闭或进程退出前丢失最后一次拖拽结果。
   */
  public flushBoundsPersistence(): void {
    if (this.boundsSaveTimer) {
      clearTimeout(this.boundsSaveTimer);
      this.boundsSaveTimer = null;
    }
    if (this.floatingWindow && !this.floatingWindow.isDestroyed()) {
      try {
        const next = sanitizeFloatingBounds(this.floatingWindow.getBounds?.());
        if (next) {
          this.floatingBounds = next;
        }
      } catch {
        // 窗口正处于销毁临界阶段时沿用最近一次合法几何快照。
      }
    }
    if (this.boundsDirty && this.floatingBounds) {
      this.boundsDirty = false;
      this.onFloatingBoundsPersist?.(this.floatingBounds);
    }
  }

  /**
   * 创建或显示悬浮辅助窗口，并同步应用置顶、内容保护与鼠标穿透策略。
   *
   * @param shouldBroadcast 创建完成后是否立即广播悬浮窗状态。
   * @returns 悬浮窗口实例。
   */
  public createFloatingWindow(shouldBroadcast = true): BrowserWindow {
    if (this.floatingWindow && !this.floatingWindow.isDestroyed()) {
      this.ensureFloatingBoundsVisible();
      // ghost 穿透模式下使用 showInactive 显示，避免抢夺面试软件焦点。
      if (this.floatingConfig.mode === 'ghost' && this.isClickThrough && this.floatingWindow.showInactive) {
        this.floatingWindow.showInactive();
      } else {
        this.floatingWindow.show();
        this.floatingWindow.focus();
      }
      return this.floatingWindow;
    }

    const isMac = process.platform === 'darwin';
    const icon = resolveWindowIcon();
    const bounds = this.resolveFloatingInitialBounds();
    const startInactive = this.floatingConfig.mode === 'ghost' && this.isClickThrough;

    this.floatingWindow = new BrowserWindowConstructor({
      width: bounds.width,
      height: bounds.height,
      minWidth: 240,
      minHeight: 140,
      x: bounds.x,
      y: bounds.y,
      show: !startInactive,
      frame: false,
      transparent: true,
      resizable: true,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // Windows DWM 在 hasShadow 为 true 时会给透明窗口绘制矩形边框；
      // macOS 在 ghost 模式下关闭阴影，避免出现半透明矩形轮廓。
      hasShadow: isMac && this.floatingConfig.mode === 'card',
      ...(icon ? { icon } : {}),
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false
      }
    });

    // 提高到 screen-saver 层级，确保悬浮窗在全屏会议或浏览器之上保持可见。
    this.floatingWindow.setAlwaysOnTop?.(true, 'screen-saver');
    if (isMac) {
      this.floatingWindow.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    }

    if (this.contentProtection) {
      this.floatingWindow.setContentProtection(true);
    }

    if (this.isClickThrough) {
      this.floatingWindow.setIgnoreMouseEvents(true, { forward: true });
    }

    this.bindDisplayListeners();
    this.ensureFloatingBoundsVisible();

    if (startInactive) {
      if (this.floatingWindow.showInactive) {
        this.floatingWindow.showInactive();
      } else {
        this.floatingWindow.show();
      }
    }

    this.hardenWindowNavigation(this.floatingWindow);
    this.loadContent(this.floatingWindow, true);

    this.floatingWindow.on('moved', () => this.scheduleSaveFloatingBounds());
    this.floatingWindow.on('resized', () => this.scheduleSaveFloatingBounds());
    this.floatingWindow.on('show', () => this.emitFloatingState());
    this.floatingWindow.on('hide', () => this.emitFloatingState());
    this.floatingWindow.on('close', () => this.flushBoundsPersistence());
    this.floatingWindow.on('closed', () => {
      // 窗口关闭前先刷写挂起的位置快照，再重置运行态引用，避免丢失最后一次拖拽坐标。
      this.flushBoundsPersistence();
      this.floatingWindow = null;
      this.floatingScroll = { ...DEFAULT_FLOATING_SCROLL };
      this.emitFloatingState();
    });

    if (shouldBroadcast) {
      this.emitFloatingState();
    }
    return this.floatingWindow;
  }

  /** 返回悬浮窗当前是否存在且可见。 */
  public isFloatingVisible(): boolean {
    return Boolean(this.floatingWindow && !this.floatingWindow.isDestroyed() && this.floatingWindow.isVisible());
  }

  /**
   * 设置悬浮窗显隐状态；需要显示但窗口未创建时会自动创建。
   *
   * @param visible 是否显示悬浮窗。
   * @param shouldBroadcast 状态变更后是否立即向所有窗口广播。
   * @returns 更新后的实际可见状态。
   */
  public setFloatingVisible(visible: boolean, shouldBroadcast = true): boolean {
    if (visible) {
      if (this.floatingWindow && !this.floatingWindow.isDestroyed()) {
        this.ensureFloatingBoundsVisible();
        if (!this.floatingWindow.isVisible()) {
          if (this.floatingConfig.mode === 'ghost' && this.isClickThrough && this.floatingWindow.showInactive) {
            this.floatingWindow.showInactive();
          } else {
            this.floatingWindow.show();
          }
        }
      } else {
        this.createFloatingWindow(shouldBroadcast);
        return this.isFloatingVisible();
      }
    } else if (this.floatingWindow && !this.floatingWindow.isDestroyed() && this.floatingWindow.isVisible()) {
      this.floatingWindow.hide();
    }
    if (shouldBroadcast) {
      this.emitFloatingState();
    }
    return this.isFloatingVisible();
  }

  /**
   * 切换悬浮窗显隐状态。
   *
   * @returns 切换后的实际可见状态。
   */
  public toggleFloatingWindow(): boolean {
    return this.setFloatingVisible(!this.isFloatingVisible());
  }

  /** 返回当前悬浮窗配置副本，避免外部直接修改内部状态。 */
  public getFloatingConfig(): FloatingConfig {
    return { ...this.floatingConfig };
  }

  /** 返回聚合了生效透明度、显隐、穿透与滚动指标的悬浮窗完整状态。 */
  public getFloatingState(): FloatingState {
    return {
      ...this.floatingConfig,
      opacity: activeFloatingOpacity(this.floatingConfig),
      visible: this.isFloatingVisible(),
      clickThrough: this.isClickThrough,
      scroll: { ...this.floatingScroll }
    };
  }

  /**
   * 局部更新悬浮窗配置，同步应用穿透、阴影、显隐与持久化。
   *
   * @param patch 待合并的配置补丁。
   * @returns 更新后的完整悬浮窗状态。
   */
  public updateFloatingConfig(patch: FloatingConfigPatch): FloatingState {
    const prevMode = this.floatingConfig.mode;
    const prevClickThrough = this.isClickThrough;
    const nextConfig = sanitizeFloatingConfig(patch, this.floatingConfig);
    this.floatingConfig = nextConfig;

    let nextClickThrough = this.isClickThrough;
    if (typeof patch.clickThrough === 'boolean') {
      nextClickThrough = patch.clickThrough;
    } else if (prevMode !== nextConfig.mode) {
      // 进入 ghost 模式时默认开启鼠标穿透隐身；切回 card 模式时恢复可交互。
      nextClickThrough = nextConfig.mode === 'ghost';
    }

    if (nextClickThrough !== prevClickThrough) {
      this.applyClickThrough(nextClickThrough, false);
    }

    if (this.floatingWindow && !this.floatingWindow.isDestroyed() && process.platform === 'darwin') {
      this.floatingWindow.setHasShadow?.(nextConfig.mode === 'card');
    }

    if (typeof patch.visible === 'boolean') {
      this.setFloatingVisible(patch.visible, false);
    } else if (this.floatingWindow && !this.floatingWindow.isDestroyed() && this.floatingWindow.isVisible()) {
      this.ensureFloatingBoundsVisible();
    }

    this.onFloatingConfigPersist?.(this.getFloatingConfig());

    if (nextClickThrough !== prevClickThrough) {
      this.broadcast('window:click-through-changed', this.isClickThrough);
    }
    this.emitFloatingState();
    return this.getFloatingState();
  }

  /** 将悬浮窗配置重置为默认值并关闭鼠标穿透。 */
  public resetFloatingConfig(): FloatingState {
    return this.updateFloatingConfig({
      ...DEFAULT_FLOATING_CONFIG,
      clickThrough: false
    });
  }

  /**
   * 校验并向悬浮窗发送滚动控制指令。
   *
   * @param rawAction 原始滚动动作。
   * @returns 动作合法且已尝试下发时返回 true。
   */
  public scrollFloatingWindow(rawAction: FloatingScrollAction): boolean {
    const action = sanitizeScrollAction(rawAction);
    if (!action) return false;
    sendToWindow(this.floatingWindow, 'window:floating-scroll', action);
    return true;
  }

  /**
   * 接收悬浮窗上报的滚动指标，仅在发生实质变化时广播以减少 IPC 噪音。
   *
   * @param rawMetrics 渲染进程上报的原始滚动指标。
   */
  public reportFloatingScroll(rawMetrics: FloatingScrollMetrics): void {
    const next = sanitizeScrollMetrics(rawMetrics);
    const prev = this.floatingScroll;
    const changed =
      prev.page !== next.page ||
      prev.totalPages !== next.totalPages ||
      Math.abs(prev.progress - next.progress) >= 0.01 ||
      prev.scrollHeight !== next.scrollHeight ||
      prev.clientHeight !== next.clientHeight;
    if (!changed) return;
    this.floatingScroll = next;
    this.emitFloatingState();
  }

  /** 设置当前模式下的悬浮窗透明度。 */
  public setOpacity(opacity: number) {
    this.updateFloatingConfig({ opacity });
  }

  /** 返回当前生效的悬浮窗透明度。 */
  public getOpacity(): number {
    return activeFloatingOpacity(this.floatingConfig);
  }

  /** 更新鼠标穿透状态；开启 forward 可在忽略点击的同时保留悬停事件转发。 */
  private applyClickThrough(enable: boolean, shouldBroadcast: boolean) {
    this.isClickThrough = Boolean(enable);
    if (this.floatingWindow && !this.floatingWindow.isDestroyed()) {
      this.floatingWindow.setIgnoreMouseEvents(this.isClickThrough, { forward: true });
    }
    if (shouldBroadcast) {
      // 无论悬浮窗是否已创建，都统一广播穿透状态变更，保持与 updateFloatingConfig 行为一致。
      this.broadcast('window:click-through-changed', this.isClickThrough);
      this.emitFloatingState();
    }
  }

  /** 设置悬浮窗鼠标穿透开关并广播状态变更。 */
  public setClickThrough(enable: boolean) {
    this.applyClickThrough(enable, true);
  }

  /**
   * 切换悬浮窗鼠标穿透状态。
   *
   * @returns 切换后的鼠标穿透状态。
   */
  public toggleClickThrough(): boolean {
    this.setClickThrough(!this.isClickThrough);
    return this.isClickThrough;
  }

  /** 返回悬浮窗当前是否处于鼠标穿透状态。 */
  public getIsClickThrough(): boolean {
    return this.isClickThrough;
  }

  /** 对主窗口与悬浮窗统一开关系统级防截屏/内容保护。 */
  public setContentProtection(enable: boolean) {
    this.contentProtection = enable;
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.setContentProtection(enable);
    }
    if (this.floatingWindow && !this.floatingWindow.isDestroyed()) {
      this.floatingWindow.setContentProtection(enable);
    }
  }

  /** 返回当前是否启用内容保护。 */
  public getContentProtection(): boolean {
    return this.contentProtection;
  }

  /** 向所有窗口及监听器广播最新的悬浮窗聚合状态，对连续相同的状态快照自动去重。 */
  private emitFloatingState() {
    const state = this.getFloatingState();
    const serialized = JSON.stringify(state);
    if (serialized === this.lastFloatingStateJson) return;
    this.lastFloatingStateJson = serialized;
    this.broadcast('window:floating-state', state);
  }

  /**
   * 向主窗口、悬浮窗及已注册的外部监听器广播 IPC 事件。
   *
   * @param channel 事件通道名称。
   * @param args 事件参数列表。
   */
  public broadcast(channel: string, ...args: any[]) {
    sendToWindow(this.mainWindow, channel, ...args);
    sendToWindow(this.floatingWindow, channel, ...args);
    for (const listener of this.broadcastListeners) {
      try {
        listener(channel, args);
      } catch (error) {
        console.warn('[WindowManager] broadcast listener failed:', error);
      }
    }
  }

  /** 获取主窗口实例；尚未创建或已关闭时返回 null。 */
  public getMainWindow(): BrowserWindow | null {
    return this.mainWindow;
  }

  /** 获取悬浮窗实例；尚未创建或已关闭时返回 null。 */
  public getFloatingWindow(): BrowserWindow | null {
    return this.floatingWindow;
  }
}
