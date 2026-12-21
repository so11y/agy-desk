import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { ArrowDownToLine, RefreshCw } from 'lucide-react';
import type { AgentSummary } from '../shared/types';
import { AgentPanel } from './AgentPanel';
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

export function DesktopApp() {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [notice, setNotice] = useState('');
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

  const call: PanelProps['call'] = async (cmd, args, notice) => {
    try {
      const next = await invoke<DesktopSnapshot>(cmd, args);
      applySnapshot(next);
      if (notice && !next.agy.error) flash(notice);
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
  const port = snapshot?.tunnel.port ?? 3188;

  return (
    <div className="flex flex-col h-full bg-[#F6F7F9]">
      {/* Header */}
      <header className="flex items-center justify-between px-5 py-3 bg-white border-b border-[#E6E8EE] shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${snapshot ? 'bg-[#10B981]' : 'bg-[#DC2626]'}`} />
          <span className="text-[15px] font-semibold text-[#1F2329] shrink-0">Agy Desk</span>
          <span className="text-xs text-[#8C94A3] truncate">
            {snapshot
              ? [`网关 :${port}`, agyState?.account?.email, agyState?.tier?.name].filter(Boolean).join(' · ')
              : '正在启动本地网关...'}
          </span>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          {notice && <span className="text-xs text-[#2563EB] max-w-[240px] truncate">{notice}</span>}
          {updateInfo && (
            <button
              type="button"
              disabled={updating}
              onClick={() => void onInstallUpdate()}
              className="inline-flex items-center gap-1 rounded-full bg-[#EFF6FF] border border-[#BFDBFE] px-2.5 py-1 text-xs font-medium text-[#1D4ED8] hover:bg-[#DBEAFE] cursor-pointer disabled:opacity-50"
            >
              {updating ? <RefreshCw size={12} className="animate-spin" /> : <ArrowDownToLine size={12} />}
              <span>{updating ? '更新中...' : `更新 v${updateInfo.version}`}</span>
            </button>
          )}
          <span className="rounded-full bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-1 text-xs text-[#5C6472]">
            已连接设备：{snapshot?.clients.remote ?? 0}
          </span>
        </div>
      </header>

      {agyState?.error && (
        <div className="px-5 py-2 bg-[#FEF2F2] border-b border-[#FECACA] text-xs text-[#DC2626] shrink-0">
          {agyState.error}
        </div>
      )}

      {/* Main Two-Column Console */}
      <main className="flex-1 overflow-y-auto p-5">
        <div className="flex gap-5 items-start">
          <AgentPanel snapshot={snapshot} flash={flash} call={call} />
          <PairingPanel snapshot={snapshot} flash={flash} call={call} />
        </div>
      </main>
    </div>
  );
}
