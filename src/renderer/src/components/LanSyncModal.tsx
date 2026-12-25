/** @fileoverview 手机局域网联动配对、防火墙放行与权限控制弹窗。 */

import React, { useMemo, useState } from 'react';
import {
  Smartphone,
  X,
  Copy,
  Check,
  RefreshCw,
  Power,
  Unplug,
  Wifi,
  ShieldCheck,
  ShieldAlert,
  Loader2
} from 'lucide-react';
import type { LanSyncStatus } from '../../../shared/lanSync';
import { Badge, Notice, button, cx, selectField } from './ui';

interface LanSyncModalProps {
  status: LanSyncStatus | null;
  onClose: () => void;
  onStatusChange: (status: LanSyncStatus) => void;
}

function formatPairCode(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  return code || '--- ---';
}

/** 管理局域网联动服务开关、扫码配对、网卡选择及远程控制权限。 */
export const LanSyncModal: React.FC<LanSyncModalProps> = ({ status, onClose, onStatusChange }) => {
  const [busy, setBusy] = useState(false);
  const [firewallBusy, setFirewallBusy] = useState(false);
  const [copiedField, setCopiedField] = useState<'url' | 'pairUrl' | 'code' | 'fwCmd' | null>(null);
  const [error, setError] = useState('');

  const api = (window as any).api;

  const MANUAL_FW_CMD =
    'New-NetFirewallRule -DisplayName "ShaBiMianShi-LanSync" -Direction Inbound -Protocol TCP -LocalPort 52180-52199 -Action Allow -Profile Private,Public';

  // 将 SVG 二维码转为 data URL，确保离线渲染且不依赖外部图片请求。
  const qrDataUrl = useMemo(() => {
    if (!status?.qrSvg) return '';
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(status.qrSvg)}`;
  }, [status?.qrSvg]);

  const runAction = async (fn: () => Promise<LanSyncStatus>) => {
    // 防止连续点击触发并发启停或刷新状态冲突。
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await fn();
      onStatusChange(next);
    } catch (err: any) {
      setError(err?.message || '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (text: string, field: 'url' | 'pairUrl' | 'code' | 'fwCmd') => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      // 仅在仍指向同一字段时清除“已复制”状态，避免覆盖后续复制反馈。
      setTimeout(() => setCopiedField(prev => (prev === field ? null : prev)), 1800);
    } catch {
      setError('复制失败，请手动选中复制');
    }
  };

  const handleEnsureFirewall = async () => {
    if (firewallBusy) return;
    setFirewallBusy(true);
    setError('');
    try {
      const res = await api.lanSyncEnsureFirewall();
      if (res?.status) onStatusChange(res.status);
      if (!res?.ok && res?.error) {
        setError(res.error);
      }
    } catch (err: any) {
      setError(err?.message || '放行防火墙失败，请重试');
    } finally {
      setFirewallBusy(false);
    }
  };

  const enabled = Boolean(status?.enabled);
  const interfaces = status?.interfaces ?? [];
  const hasRealLan = interfaces.some(i => !i.virtual);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 backdrop-blur-[2px] p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[540px] rounded-2xl bg-elevated border border-separator shadow-pop overflow-hidden animate-fade-up"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="手机局域网联动"
      >
        {/* 弹窗头部 */}
        <div className="px-5 py-4 border-b border-separator flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-xl bg-accent-soft text-accent-text flex items-center justify-center shrink-0">
              <Smartphone size={17} strokeWidth={1.9} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-[14px] font-semibold text-label">手机局域网联动</h2>
                <Badge tone={enabled ? 'success' : 'neutral'}>
                  {enabled && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" />}
                  {enabled ? `已开启 · ${status?.connectedClients ?? 0} 台在线` : '未开启'}
                </Badge>
              </div>
              <p className="text-[11.5px] text-label-2 mt-0.5">
                仅通过局域网 / 手机热点直连，不经过任何外部服务器
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction(() => (enabled ? api.lanSyncStop() : api.lanSyncStart()))}
              className={cx(
                enabled ? button.danger : button.primary,
                'h-8 px-3 text-[12px] rounded-lg'
              )}
            >
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Power size={13} />}
              <span>{enabled ? '关闭联动' : '开启联动'}</span>
            </button>
            <button type="button" onClick={onClose} className={button.icon} title="关闭弹窗">
              <X size={16} />
            </button>
          </div>
        </div>

        {/* 弹窗主体 */}
        <div className="p-5 space-y-4">
          {(error || status?.error) && <Notice tone="danger">{error || status?.error}</Notice>}

          {enabled && status ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-[176px_1fr] gap-5 items-start">
                {/* 二维码卡片 */}
                <div className="flex flex-col items-center rounded-xl border border-separator bg-surface p-3 shadow-card">
                  {qrDataUrl ? (
                    <img
                      src={qrDataUrl}
                      alt="手机扫码连接二维码"
                      className="w-[148px] h-[148px] rounded-md select-none"
                    />
                  ) : (
                    <div className="w-[148px] h-[148px] rounded-md bg-fill flex items-center justify-center text-[11px] text-label-3">
                      正在生成二维码
                    </div>
                  )}
                  <span className="mt-2 text-[11px] text-label-2 text-center">
                    手机相机 / 浏览器扫码直连
                  </span>
                </div>

                {/* 连接信息与控制项 */}
                <div className="space-y-3 min-w-0">
                  {/* 网卡地址选择 */}
                  <div className="space-y-1">
                    <label className="flex items-center gap-1.5 text-[11.5px] font-medium text-label-2">
                      <Wifi size={12} />
                      <span>局域网网卡地址</span>
                    </label>
                    <select
                      value={status.selectedAddress}
                      disabled={busy || interfaces.length === 0}
                      onChange={e => void runAction(() => api.lanSyncSetAddress(e.target.value))}
                      className={cx(selectField, 'w-full h-8 text-[12px]')}
                    >
                      {interfaces.length === 0 ? (
                        <option value="127.0.0.1">未检测到局域网网卡 (127.0.0.1)</option>
                      ) : (
                        interfaces.map(iface => (
                          <option key={iface.address} value={iface.address}>
                            {iface.address} · {iface.name}
                            {iface.preferred ? ' (推荐)' : iface.virtual ? ' (虚拟网卡)' : ''}
                          </option>
                        ))
                      )}
                    </select>
                  </div>

                  {/* 局域网地址复制 */}
                  <div className="space-y-1">
                    <div className="text-[11.5px] font-medium text-label-2">手机网页地址</div>
                    <div className="flex items-center gap-1.5">
                      <code className="flex-1 min-w-0 truncate rounded-lg bg-code border border-separator px-2.5 h-8 leading-8 font-mono text-[12px] text-label select-text">
                        {status.url}
                      </code>
                      <button
                        type="button"
                        onClick={() => void handleCopy(status.url, 'url')}
                        className={cx(button.secondary, 'h-8 px-2.5 text-[12px] shrink-0')}
                        title="复制局域网地址（需输配对码）"
                      >
                        {copiedField === 'url' ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                        <span>{copiedField === 'url' ? '已复制' : '复制'}</span>
                      </button>
                    </div>
                  </div>

                  {/* 6 位配对码 */}
                  <div className="rounded-xl bg-fill/70 border border-separator px-3 py-2.5 flex items-center justify-between gap-2">
                    <div>
                      <div className="text-[11px] text-label-2">6 位手动配对码</div>
                      <div className="font-mono text-[20px] font-bold tracking-[0.14em] text-label leading-tight mt-0.5 select-text">
                        {formatPairCode(status.pairCode)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void handleCopy(status.pairCode, 'code')}
                        className={cx(button.secondary, 'h-7 px-2 text-[11.5px]')}
                        title="复制配对码"
                      >
                        {copiedField === 'code' ? <Check size={12} className="text-success" /> : <Copy size={12} />}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void runAction(() => api.lanSyncRegenerate())}
                        className={cx(button.secondary, 'h-7 px-2.5 text-[11.5px]')}
                        title="刷新二维码和配对码，并断开旧设备"
                      >
                        <RefreshCw size={12} />
                        <span>刷新</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {!hasRealLan && (
                <Notice tone="warning">
                  未检测到物理 Wi-Fi / 热点局域网 IP。请确认电脑已连接 Wi-Fi 或手机个人热点后重新打开弹窗。
                </Notice>
              )}

              {/* Windows 防火墙状态与一键放行 */}
              {status.firewall?.platform === 'win32' && (
                <div
                  className={cx(
                    'rounded-xl border px-3.5 py-2.5 space-y-2',
                    status.firewall.state === 'allowed'
                      ? 'border-success/25 bg-success-soft/50'
                      : 'border-warning/35 bg-warning-soft/60'
                  )}
                >
                  <div className="flex items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2 min-w-0">
                      {status.firewall.state === 'allowed' ? (
                        <ShieldCheck size={15} className="text-success shrink-0" />
                      ) : (
                        <ShieldAlert size={15} className="text-warning shrink-0" />
                      )}
                      <span className="text-[12px] text-label leading-snug">
                        {status.firewall.message}
                      </span>
                    </div>
                    {status.firewall.state !== 'allowed' && (
                      <button
                        type="button"
                        disabled={firewallBusy}
                        onClick={() => void handleEnsureFirewall()}
                        className={cx(button.primary, 'h-7 px-2.5 text-[11.5px] rounded-lg shrink-0')}
                      >
                        {firewallBusy ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                        <span>{firewallBusy ? '等待系统授权…' : '一键放行防火墙'}</span>
                      </button>
                    )}
                  </div>
                  {status.firewall.state !== 'allowed' && (
                    <div className="flex items-center justify-between gap-2 text-[11px] text-label-2">
                      <span>点“一键放行”后在系统弹窗点“是”，一次生效永久免配。</span>
                      <button
                        type="button"
                        onClick={() => void handleCopy(MANUAL_FW_CMD, 'fwCmd')}
                        className="text-accent-text hover:underline shrink-0"
                      >
                        {copiedField === 'fwCmd' ? '已复制备用命令' : '复制手动命令'}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* 远程控制权限与已连接设备 */}
              <div className="rounded-xl border border-separator bg-surface px-3.5 py-3 flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-[12.5px] text-label cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={status.allowControl}
                    disabled={busy}
                    onChange={e => void runAction(() => api.lanSyncSetAllowControl(e.target.checked))}
                    className="h-4 w-4 accent-[var(--accent)]"
                  />
                  <span>允许手机双向遥控（提问 / 截屏识题 / 收音 / 切会话 / 改记忆）</span>
                </label>

                <button
                  type="button"
                  disabled={busy || status.connectedClients === 0}
                  onClick={() => void runAction(() => api.lanSyncDisconnectAll())}
                  className={cx(button.secondary, 'h-7 px-2.5 text-[11.5px]')}
                >
                  <Unplug size={12} />
                  <span>断开全部 ({status.connectedClients})</span>
                </button>
              </div>
            </>
          ) : (
            <div className="rounded-xl border border-separator bg-surface p-5 text-center space-y-3">
              <div className="mx-auto h-11 w-11 rounded-2xl bg-accent-soft text-accent-text flex items-center justify-center">
                <Smartphone size={22} />
              </div>
              <div className="space-y-1">
                <div className="text-[14px] font-semibold text-label">把手机变成实时副屏与无线遥控器</div>
                <p className="text-[12px] text-label-2 max-w-[380px] mx-auto leading-relaxed">
                  开启后将在本机局域网启动加密同步服务：手机浏览器扫码即可实时同步 AI 流式回答、语音字幕、历史题单与会话记忆，并支持一键截屏识题、立即回答与远程收音控制。
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runAction(() => api.lanSyncStart())}
                className={cx(button.primary, 'h-9 px-5 text-[13px] rounded-xl')}
              >
                {busy ? <Loader2 size={14} className="animate-spin" /> : <Power size={14} />}
                <span>立即开启手机联动</span>
              </button>
            </div>
          )}

          {/* 连接与隐私提示 */}
          <div className="rounded-xl bg-fill/60 px-3.5 py-2.5 text-[11.5px] text-label-2 space-y-1 leading-relaxed">
            <div className="flex items-center gap-1.5 font-medium text-label">
              <ShieldCheck size={13} className="text-success shrink-0" />
              <span>连接与隐私提示</span>
            </div>
            <p>• 首次开启时软件会自动检测 Windows 防火墙并弹出一次系统授权，点“是”后永久自动放行。</p>
            <p>• 若手机开了代理/VPN 导致访问超时，请临时关闭代理或将局域网网段设为直连。</p>
            <p>• 若公司/学校 Wi-Fi 开启了 AP 隔离，推荐让<strong>电脑连接手机个人热点</strong>，延迟最低且同网段仅你一台设备。</p>
          </div>
        </div>
      </div>
    </div>
  );
};
