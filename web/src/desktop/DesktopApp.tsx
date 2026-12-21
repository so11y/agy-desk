import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { ArrowDownToLine, RefreshCw } from 'lucide-react';
import { connected, type AgentSummary } from '../shared/types';
import { PairingPanel } from './PairingPanel';

export interface DesktopDevtunnelAuth {
  status: 'unknown' | 'checking' | 'logged_out' | 'logging_in' | 'logged_in' | 'error';
  loggedIn: boolean;
  provider: string | null;
  verificationUrl?: string | null;
  userCode?: string | null;
  error: string | null;
}

export interface DesktopSnapshot {
  instanceId: string;
  revision: number;
  agyPath: string | null;
  devtunnelAvailable: boolean;
  agy: AgentSummary;
  tunnel: {
    port: number;
    mode: string;
    status: string;
    publicUrl: string | null;
    pairingUrl: string;
    error: string | null;
    devtunnelAuth?: DesktopDevtunnelAuth;
  };
  clients: {
    remote: number;
  };
}

export interface PanelProps {
  snapshot: DesktopSnapshot | null;
  flash: (message: string) => void;
  call: (cmd: string, args?: Record<string, unknown>, notice?: string) => Promise<DesktopSnapshot | undefined>;
}

function statusLabel(status: string, hasPath: boolean): string {
  if (status === 'connected') return '已连接';
  if (status === 'connecting') return '连接中...';
  if (status === 'busy') return '执行中';
  if (status === 'error') return '异常';
  return hasPath ? '未连接' : '未找到 agy';
}

export function DesktopApp() {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [notice, setNotice] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<Update | null>(null);
  const [updating, setUpdating] = useState(false);
  const accepted = useRef<DesktopSnapshot | null>(null);
  const noticeTimerRef = useRef<number | undefined>(undefined);

  const flash = useCallback((msg: string) => {
    setNotice(msg);
    window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(prev => (prev === msg ? '' : prev));
    }, 3500);
  }, []);

  const applySnapshot = useCallback((next: DesktopSnapshot) => {
    const prev = accepted.current;
    if (prev && prev.instanceId === next.instanceId && next.revision <= prev.revision) return false;
    accepted.current = next;
    setSnapshot(next);
    return true;
  }, []);

  useEffect(() => {
    let active = true;
    invoke<DesktopSnapshot>('get_desktop_snapshot')
      .then(s => { if (active) applySnapshot(s); })
      .catch(err => { if (active) flash(String(err)); });

    let unlisten: (() => void) | undefined;
    void listen<DesktopSnapshot>('desktop-snapshot', event => {
      if (active && event.payload) applySnapshot(event.payload);
    }).then(fn => {
      if (active) unlisten = fn;
      else fn();
    }).catch(err => { if (active) flash(String(err)); });

    // Silently check for updates in the background if updater pubkey is configured.
    check().then(u => {
      if (active && u) setUpdateInfo(u);
    }).catch(() => {});

    return () => {
      active = false;
      window.clearTimeout(noticeTimerRef.current);
      unlisten?.();
    };
  }, [applySnapshot, flash]);

  const call: PanelProps['call'] = async (cmd, args, msg) => {
    try {
      const next = await invoke<DesktopSnapshot>(cmd, args);
      applySnapshot(next);
      if (msg && !next.agy.error) flash(msg);
      return next;
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onInstallUpdate = async () => {
    if (!updateInfo || updating) return;
    setUpdating(true);
    flash(`正在下载更新 v${updateInfo.version}...`);
    try {
      await updateInfo.downloadAndInstall();
      await relaunch();
    } catch (err) {
      flash('更新失败：' + (err instanceof Error ? err.message : String(err)));
      setUpdating(false);
    }
  };

  const agyState = snapshot?.agy;
  const isAgyConnected = connected(agyState?.status);
  const hasPath = !!snapshot?.agyPath;
  const status = agyState?.status ?? 'disconnected';
  const busyConnecting = connecting || status === 'connecting';

  const toggleConnection = async () => {
    if (busyConnecting) return;
    setConnecting(true);
    const command = isAgyConnected ? 'disconnect_agy' : 'connect_agy';
    const msg = isAgyConnected ? '已断开 Antigravity' : 'Antigravity 已连接';
    await call(command, undefined, msg);
    setConnecting(false);
  };

  const headerTitle = [
    snapshot?.agyPath || '未检测到 agy.exe',
    agyState?.account?.email,
    agyState?.tier?.name,
  ].filter(Boolean).join(' · ');

  return (
    <div className="flex flex-col h-full bg-[#F6F7F9]">
      {/* Single Unified Header */}
      <header className="flex items-center justify-between gap-2 px-4 py-2.5 bg-white border-b border-[#E6E8EE] shrink-0">
        <div className="flex items-center gap-2 min-w-0" title={headerTitle}>
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              isAgyConnected
                ? 'bg-[#10B981]'
                : status === 'error' || (snapshot && !hasPath)
                  ? 'bg-[#DC2626]'
                  : 'bg-[#CBD5E1]'
            }`}
          />
          <span className="text-sm font-semibold text-[#1F2329] shrink-0">Antigravity</span>
          <span
            className={`text-xs truncate ${
              isAgyConnected
                ? 'text-[#059669] font-medium'
                : status === 'error' || (snapshot && !hasPath)
                  ? 'text-[#DC2626]'
                  : 'text-[#8C94A3]'
            }`}
          >
            {snapshot ? statusLabel(status, hasPath) : '启动中...'}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {updateInfo && (
            <button
              type="button"
              disabled={updating}
              onClick={() => void onInstallUpdate()}
              className="inline-flex items-center gap-1 rounded-full bg-[#EFF6FF] border border-[#BFDBFE] px-2 py-1 text-xs font-medium text-[#1D4ED8] hover:bg-[#DBEAFE] cursor-pointer disabled:opacity-50"
            >
              {updating ? <RefreshCw size={11} className="animate-spin" /> : <ArrowDownToLine size={11} />}
              <span>{updating ? '更新中' : `v${updateInfo.version}`}</span>
            </button>
          )}
          <button
            type="button"
            disabled={!snapshot || busyConnecting || (!isAgyConnected && !hasPath)}
            onClick={() => void toggleConnection()}
            className={`rounded-lg px-2.5 py-1 text-xs font-medium transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
              isAgyConnected
                ? 'bg-[#F4F6F9] border border-[#E6E8EE] text-[#1F2329] hover:bg-[#EBEEF4]'
                : 'bg-[#2563EB] text-white hover:bg-[#1D4ED8]'
            }`}
          >
            {isAgyConnected ? '断开' : busyConnecting ? '连接中...' : '连接'}
          </button>
          <span
            title="已连接远程设备数"
            className="rounded-full bg-[#F4F6F9] border border-[#E6E8EE] px-2 py-1 text-xs text-[#5C6472]"
          >
            {snapshot?.clients.remote ?? 0} 设备
          </span>
        </div>
      </header>

      {notice && (
        <div className="px-4 py-1.5 bg-[#EFF6FF] border-b border-[#DBEAFE] text-xs text-[#1D4ED8] shrink-0 truncate">
          {notice}
        </div>
      )}

      {agyState?.error && (
        <div className="px-4 py-1.5 bg-[#FEF2F2] border-b border-[#FECACA] text-xs text-[#DC2626] shrink-0">
          {agyState.error}
        </div>
      )}

      {/* Compact Single-Column Console */}
      <main className="flex-1 overflow-y-auto p-3.5 flex flex-col gap-3">
        {!!agyState?.pendingPermissions.length && (
          <div className="flex flex-col gap-2">
            {agyState.pendingPermissions.map(p => (
              <div key={p.id} className="rounded-2xl bg-[#FFFBEB] border border-[#FDE68A] p-3 flex flex-col gap-2">
                <div className="text-xs font-semibold text-[#B45309]">待审批：{p.title}</div>
                {p.rawInput != null && (
                  <div className="text-[11px] text-[#78350F] font-mono break-all">
                    {p.rawInput}
                  </div>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {p.options.map(opt => (
                    <button
                      key={opt.optionId}
                      type="button"
                      onClick={() => void call('resolve_permission', { id: p.id, optionId: opt.optionId })}
                      className="rounded-lg bg-[#1F2329] px-2.5 py-1 text-xs text-white hover:bg-[#333945] cursor-pointer"
                    >
                      {opt.name || opt.optionId}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
        <PairingPanel snapshot={snapshot} flash={flash} call={call} />
      </main>
    </div>
  );
}
