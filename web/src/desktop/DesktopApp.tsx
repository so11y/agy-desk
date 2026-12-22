import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { ArrowDownToLine, QrCode, RefreshCw, RotateCw } from 'lucide-react';
import type { DesktopSnapshot, HubState } from './types';

export type { DesktopSnapshot } from './types';

function hubLabel(hub: HubState | undefined, hasPath: boolean): string {
  if (!hub) return '启动中…';
  if (hub.status === 'running') return '已就绪';
  if (hub.status === 'starting') return '启动中…';
  if (hub.status === 'error') return hub.error || '启动失败';
  return hasPath ? '未运行' : '未找到 agy';
}

export function DesktopApp() {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [notice, setNotice] = useState('');
  const [restarting, setRestarting] = useState(false);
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

    check().then(u => {
      if (active && u) setUpdateInfo(u);
    }).catch(() => {});

    return () => {
      active = false;
      window.clearTimeout(noticeTimerRef.current);
      unlisten?.();
    };
  }, [applySnapshot, flash]);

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
      flash('正在重启 Antigravity Hub…');
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    } finally {
      setRestarting(false);
    }
  };

  const onReloadHub = async () => {
    try {
      await invoke('reload_hub');
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onOpenPairing = async () => {
    try {
      await invoke('open_pairing_window');
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const hub = snapshot?.hub;
  const hasPath = !!snapshot?.agyPath;
  const isRunning = hub?.status === 'running';
  const isStarting = !hub || hub.status === 'starting' || restarting;
  const isError = hub?.status === 'error' || (!!snapshot && !hasPath);
  const publicRunning = snapshot?.tunnel.mode === 'devtunnel' && snapshot.tunnel.status === 'running';
  const remoteCount = snapshot?.clients.remote ?? 0;

  const statusText = notice || hubLabel(hub, hasPath);
  const tooltip = [
    snapshot?.agyPath || '未检测到 agy.exe',
    hub?.url || undefined,
    hub?.error || undefined,
  ].filter(Boolean).join(' · ');

  return (
    <header className="h-full w-full flex items-center justify-between gap-2 px-3 bg-white border-b border-[#E6E8EE] select-none">
      {/* Left: Hub status */}
      <div className="flex items-center gap-2 min-w-0 flex-1" title={tooltip}>
        <span
          className={`w-2 h-2 rounded-full shrink-0 ${
            isRunning
              ? 'bg-[#10B981]'
              : isError
                ? 'bg-[#DC2626]'
                : isStarting
                  ? 'bg-[#F59E0B] animate-pulse'
                  : 'bg-[#CBD5E1]'
          }`}
        />
        <span className="text-[13px] font-semibold text-[#1F2329] shrink-0">Agy Up</span>
        <span
          className={`text-xs truncate ${
            notice
              ? 'text-[#1D4ED8]'
              : isRunning
                ? 'text-[#059669]'
                : isError
                  ? 'text-[#DC2626]'
                  : 'text-[#8C94A3]'
          }`}
        >
          {statusText}
        </span>
      </div>

      {/* Right: Controls */}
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
          disabled={!isRunning}
          onClick={() => void onReloadHub()}
          title="刷新页面"
          className="inline-flex items-center gap-1 rounded-lg bg-[#F4F6F9] border border-[#E6E8EE] px-2 py-1 text-xs text-[#374151] hover:bg-[#EBEEF4] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <RotateCw size={12} />
          <span>刷新</span>
        </button>

        <button
          type="button"
          disabled={restarting}
          onClick={() => void onRestartHub()}
          title="重启本地 Antigravity Hub"
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition cursor-pointer disabled:opacity-45 ${
            isError || hub?.status === 'stopped'
              ? 'bg-[#DC2626] text-white hover:bg-[#B91C1C]'
              : 'bg-[#F4F6F9] border border-[#E6E8EE] text-[#374151] hover:bg-[#EBEEF4]'
          }`}
        >
          <RefreshCw size={12} className={restarting ? 'animate-spin' : ''} />
          <span>重启 Hub</span>
        </button>

        <button
          type="button"
          onClick={() => void onOpenPairing()}
          title="打开手机扫码连接与公网隧道设置"
          className="inline-flex items-center gap-1.5 rounded-lg bg-[#1F2329] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#333945] transition cursor-pointer"
        >
          <QrCode size={13} />
          <span>扫码连接</span>
          {publicRunning && (
            <span
              title="公网隧道运行中"
              className="w-1.5 h-1.5 rounded-full bg-[#34D399]"
            />
          )}
          {remoteCount > 0 && (
            <span className="rounded-full bg-white/18 px-1.5 text-[11px] leading-4">
              {remoteCount}
            </span>
          )}
        </button>
      </div>
    </header>
  );
}
