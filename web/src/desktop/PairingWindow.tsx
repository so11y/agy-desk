import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { LogicalSize } from '@tauri-apps/api/dpi';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { PairingPanel } from './PairingPanel';
import type { DesktopSnapshot, PanelProps } from './types';

export function PairingWindow() {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [notice, setNotice] = useState('');
  const accepted = useRef<DesktopSnapshot | null>(null);
  const noticeTimerRef = useRef<number | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement | null>(null);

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

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        void getCurrentWindow().close().catch(() => {});
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      active = false;
      window.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(noticeTimerRef.current);
      unlisten?.();
    };
  }, [applySnapshot, flash]);

  // Fit frameless popover height to its content cleanly
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let last = 0;
    const sync = () => {
      const h = Math.max(180, Math.min(540, Math.ceil(el.scrollHeight)));
      if (h !== last) {
        last = h;
        void getCurrentWindow().setSize(new LogicalSize(336, h)).catch(() => {});
      }
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [snapshot, notice]);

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

  const onClose = () => {
    void getCurrentWindow().close().catch(() => {});
  };

  return (
    <div ref={rootRef} className="w-full bg-white border border-[#E5E7EB] overflow-hidden">
      {notice && (
        <div className="px-3.5 py-1.5 bg-[#EFF6FF] border-b border-[#DBEAFE] text-xs text-[#1D4ED8] truncate">
          {notice}
        </div>
      )}
      <PairingPanel snapshot={snapshot} flash={flash} call={call} onClose={onClose} />
    </div>
  );
}
