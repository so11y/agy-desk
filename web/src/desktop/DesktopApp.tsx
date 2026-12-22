import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { ArrowDownToLine, Copy, Minus, QrCode, RefreshCw, Square, X } from 'lucide-react';
import { PairingPanel } from './PairingPanel';
import type { DesktopSnapshot, HubState, PanelProps } from './types';

export type { DesktopSnapshot } from './types';

function hubSubtitle(hub: HubState | undefined, hasPath: boolean): string {
  if (!hub || hub.status === 'starting') return '启动中…';
  if (hub.status === 'running') return '';
  if (hub.status === 'error') return hub.error || '启动失败';
  return hasPath ? '未运行' : '未找到 agy';
}

export function DesktopApp() {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [notice, setNotice] = useState('');
  const [pairingOpen, setPairingOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [maximized, setMaximized] = useState(false);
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

    const appWindow = getCurrentWindow();
    const syncMaximized = () => {
      void appWindow.isMaximized().then(v => { if (active) setMaximized(v); }).catch(() => {});
    };
    syncMaximized();
    window.addEventListener('resize', syncMaximized);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPairingOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);

    check().then(u => {
      if (active && u) setUpdateInfo(u);
    }).catch(() => {});

    return () => {
      active = false;
      window.removeEventListener('resize', syncMaximized);
      window.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(noticeTimerRef.current);
      unlisten?.();
    };
  }, [applySnapshot, flash]);

  const call: PanelProps['call'] = async (cmd, args, msg) => {
    try {
      const next = await invoke<DesktopSnapshot>(cmd, args);
      applySnapshot(next);
      if (msg && !next.tunnel.error) flash(msg);
      return next;
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onDragMouseDown = (event: MouseEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button')) return;
    const appWindow = getCurrentWindow();
    if (event.detail === 2) {
      void appWindow.toggleMaximize().then(() => appWindow.isMaximized().then(setMaximized)).catch(() => {});
    } else {
      void appWindow.startDragging().catch(() => {});
    }
  };

  const onMinimize = () => {
    void getCurrentWindow().minimize().catch(() => {});
  };

  const onToggleMaximize = () => {
    const appWindow = getCurrentWindow();
    void appWindow.toggleMaximize().then(() => appWindow.isMaximized().then(setMaximized)).catch(() => {});
  };

  const onClose = () => {
    void getCurrentWindow().close().catch(() => {});
  };

  const onInstallUpdate = async () => {
    if (!updateInfo || updating) return;
    setUpdating(true);
    flash(`正在下载更新 v${updateInfo.version}…`);
    try {
      await updateInfo.downloadAndInstall();
      await relaunch();
    } catch (err) {
      flash('更新失败：' + (err instanceof Error ? err.message : String(err)));
      setUpdating(false);
    }
  };

  const onRestartHub = async () => {
    if (restarting) return;
    setRestarting(true);
    try {
      const next = await invoke<DesktopSnapshot>('restart_hub');
      applySnapshot(next);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    } finally {
      setRestarting(false);
    }
  };

  const hub = snapshot?.hub;
  const hasPath = !!snapshot?.agyPath;
  const isRunning = hub?.status === 'running' && !!hub.frameUrl;
  const isStarting = !hub || hub.status === 'starting' || restarting;
  const isError = hub?.status === 'error' || (!!snapshot && !hasPath);
  const publicRunning = snapshot?.tunnel.mode === 'devtunnel' && snapshot.tunnel.status === 'running';
  const isLoggingIn = snapshot?.tunnel.devtunnelAuth?.status === 'logging_in';
  const remoteCount = snapshot?.clients.remote ?? 0;

  const statusText = hubSubtitle(hub, hasPath);
  const tooltip = [
    snapshot?.agyPath || '未检测到 agy.exe',
    hub?.url || undefined,
    hub?.error || undefined,
  ].filter(Boolean).join(' · ');

  return (
    <div className="h-full w-full flex flex-col bg-white overflow-hidden">
      {/* Single 36px Frameless Header */}
      <header
        onMouseDown={onDragMouseDown}
        className="h-9 w-full shrink-0 flex items-center justify-between gap-2 pl-3 pr-1.5 bg-white border-b border-[#F0F2F5] select-none cursor-default relative z-50"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1" title={tooltip}>
          <img src="/assets/icon.png" alt="" className="w-4 h-4 rounded-[4px] shrink-0" />
          <span className="text-[13px] font-normal text-[#1F2329] shrink-0">Agy Up</span>
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              isRunning
                ? 'bg-[#10B981]'
                : isError
                  ? 'bg-[#DC2626]'
                  : isStarting
                    ? 'bg-[#F59E0B] animate-pulse'
                    : 'bg-[#CBD5E1]'
            }`}
          />
          {statusText && (
            <span className={`text-xs truncate ${isError ? 'text-[#DC2626]' : 'text-[#8C94A3]'}`}>
              {statusText}
            </span>
          )}
          {(isError || hub?.status === 'stopped') && (
            <button
              type="button"
              disabled={restarting}
              onClick={() => void onRestartHub()}
              className="shrink-0 rounded-md bg-[#FEF2F2] border border-[#FECACA] px-2 py-0.5 text-[11px] text-[#DC2626] hover:bg-[#FEE2E2] cursor-pointer disabled:opacity-50"
            >
              {restarting ? '启动中…' : '重试'}
            </button>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {updateInfo && (
            <button
              type="button"
              disabled={updating}
              onClick={() => void onInstallUpdate()}
              className="mr-1 inline-flex items-center gap-1 rounded-full bg-[#EFF6FF] border border-[#BFDBFE] px-2 py-0.5 text-[11px] font-medium text-[#1D4ED8] hover:bg-[#DBEAFE] cursor-pointer disabled:opacity-50"
            >
              {updating ? <RefreshCw size={11} className="animate-spin" /> : <ArrowDownToLine size={11} />}
              <span>{updating ? '更新中' : `v${updateInfo.version}`}</span>
            </button>
          )}

          <button
            type="button"
            aria-expanded={pairingOpen}
            aria-label="扫码连接"
            title={
              publicRunning
                ? `扫码连接（公网隧道运行中，${remoteCount} 台设备）`
                : `扫码连接（${remoteCount} 台设备）`
            }
            onClick={() => setPairingOpen(v => !v)}
            className={`relative h-7 rounded-full inline-flex items-center justify-center gap-1 transition cursor-pointer ${
              remoteCount > 0 ? 'px-2' : 'w-7'
            } ${
              pairingOpen
                ? 'bg-[#E5E7EB] text-[#111827]'
                : 'text-[#374151] hover:bg-[#F1F3F5] hover:text-[#111827]'
            }`}
          >
            <QrCode size={15} strokeWidth={1.7} />
            {remoteCount > 0 && (
              <span className="text-[11px] font-normal text-[#374151] leading-none">
                {remoteCount}
              </span>
            )}
            {publicRunning && (
              <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-[#10B981] ring-2 ring-white" />
            )}
          </button>

          <button
            type="button"
            onClick={onMinimize}
            aria-label="最小化"
            title="最小化"
            className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#4B5563] hover:bg-[#F1F3F5] hover:text-[#111827] transition cursor-pointer"
          >
            <Minus size={14} strokeWidth={1.65} />
          </button>

          <button
            type="button"
            onClick={onToggleMaximize}
            aria-label={maximized ? '还原窗口' : '最大化'}
            title={maximized ? '还原' : '最大化'}
            className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#4B5563] hover:bg-[#F1F3F5] hover:text-[#111827] transition cursor-pointer"
          >
            {maximized ? <Copy size={12} strokeWidth={1.65} /> : <Square size={12} strokeWidth={1.65} />}
          </button>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭窗口"
            title="关闭"
            className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#4B5563] hover:bg-[#FEE2E2] hover:text-[#DC2626] transition cursor-pointer"
          >
            <X size={15} strokeWidth={1.65} />
          </button>
        </div>
      </header>

      {/* Main Content: Official Antigravity Hub iframe */}
      <main className="flex-1 min-h-0 relative bg-[#F6F7F9]">
        {isRunning && hub?.frameUrl ? (
          <iframe
            key={hub.url ?? hub.frameUrl}
            src={hub.frameUrl}
            title="Antigravity Hub"
            allow="clipboard-read; clipboard-write; microphone"
            className="w-full h-full border-0 block bg-white"
          />
        ) : (
          <div className="h-full w-full flex flex-col items-center justify-center gap-3 p-6 text-center">
            {isError ? (
              <>
                <div className="text-sm font-medium text-[#DC2626]">Antigravity Hub 启动失败</div>
                <div className="max-w-md text-xs text-[#6B7280] leading-relaxed">
                  {hub?.error || '未检测到 agy.exe，请先安装并运行 agy login。'}
                </div>
                <button
                  type="button"
                  disabled={restarting}
                  onClick={() => void onRestartHub()}
                  className="mt-1 rounded-xl bg-[#1F2329] px-4 py-2 text-xs font-medium text-white hover:bg-[#333945] cursor-pointer disabled:opacity-50"
                >
                  {restarting ? '正在重试…' : '重新启动'}
                </button>
              </>
            ) : (
              <>
                <div className="w-7 h-7 rounded-full border-2 border-[#E2E8F0] border-t-[#2563EB] animate-spin" />
                <div className="text-sm font-medium text-[#1F2329]">正在启动 Antigravity Hub…</div>
                <div className="text-xs text-[#6B7280]">启动完成后会自动加载官方工作台</div>
              </>
            )}
          </div>
        )}
      </main>

      {/* Pure HTML Tooltip-Style QR Popover (Zero extra OS windows) */}
      {pairingOpen && (
        <>
          <div
            aria-hidden="true"
            className="fixed inset-0 z-40"
            onClick={() => {
              if (!isLoggingIn) setPairingOpen(false);
            }}
          />
          <div
            role="dialog"
            aria-label="扫码连接"
            className="fixed top-[42px] right-3 z-50 w-[332px] rounded-2xl bg-white border border-[#E5E7EB] shadow-[0_12px_32px_rgba(15,23,42,0.12)] overflow-hidden"
          >
            {notice && (
              <div className="px-3.5 py-1.5 bg-[#EFF6FF] border-b border-[#DBEAFE] text-xs text-[#1D4ED8] truncate">
                {notice}
              </div>
            )}
            <PairingPanel
              snapshot={snapshot}
              flash={flash}
              call={call}
              onClose={() => setPairingOpen(false)}
            />
          </div>
        </>
      )}
    </div>
  );
}
