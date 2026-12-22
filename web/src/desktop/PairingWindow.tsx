import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { PairingPanel } from './PairingPanel';
import type { DesktopSnapshot, PanelProps } from './types';

export function PairingWindow() {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [notice, setNotice] = useState('');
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
      if (msg && !next.tunnel.error) flash(msg);
      return next;
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex flex-col h-full bg-[#F6F7F9]">
      <header className="flex items-center justify-between gap-2 px-4 py-2.5 bg-white border-b border-[#E6E8EE] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              snapshot?.hub.status === 'running' ? 'bg-[#10B981]' : 'bg-[#CBD5E1]'
            }`}
          />
          <span className="text-sm font-semibold text-[#1F2329]">远程连接</span>
          <span className="text-xs text-[#8C94A3]">:{snapshot?.tunnel.port ?? 3188}</span>
        </div>
        <span
          title="活跃远程设备数"
          className="rounded-full bg-[#F4F6F9] border border-[#E6E8EE] px-2 py-0.5 text-xs text-[#5C6472]"
        >
          {snapshot?.clients.remote ?? 0} 设备
        </span>
      </header>

      {notice && (
        <div className="px-4 py-1.5 bg-[#EFF6FF] border-b border-[#DBEAFE] text-xs text-[#1D4ED8] shrink-0 truncate">
          {notice}
        </div>
      )}

      <main className="flex-1 overflow-y-auto p-3.5 flex flex-col gap-3">
        <PairingPanel snapshot={snapshot} flash={flash} call={call} />
      </main>
    </div>
  );
}
