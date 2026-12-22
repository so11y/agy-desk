import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { App as AntdApp, Button, ConfigProvider, Popover } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { ArrowDownToLine, Copy, Minus, QrCode, RefreshCw, Square, X } from 'lucide-react';
import { PairingPanel } from './PairingPanel';
import type { DesktopSnapshot, PanelProps } from './types';

const THEME = {
  token: {
    colorPrimary: '#1F2329',
    colorInfo: '#1F2329',
    colorText: '#1F2329',
    colorTextSecondary: '#6B7280',
    colorBorder: '#E5E7EB',
    colorBorderSecondary: '#F0F2F5',
    borderRadius: 10,
    borderRadiusLG: 14,
    borderRadiusSM: 8,
    controlHeight: 32,
    controlHeightSM: 26,
    fontSize: 13,
    fontFamily: '"Microsoft YaHei UI", "PingFang SC", "Segoe UI", system-ui, -apple-system, sans-serif',
    boxShadowSecondary: '0 4px 14px rgba(15, 23, 42, 0.06)',
  },
  components: {
    Button: {
      defaultShadow: 'none',
      primaryShadow: 'none',
      dangerShadow: 'none',
    },
    Segmented: {
      trackBg: '#F3F4F6',
      itemSelectedBg: '#FFFFFF',
      itemSelectedColor: '#1F2329',
      itemColor: '#6B7280',
      itemHoverColor: '#1F2329',
      trackPadding: 2,
    },
  },
};

const BASE_RIGHT_INSET = 126;
const RIGHT_INSET_DELTA = 6;

function frameOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function DesktopShell() {
  const { message } = AntdApp.useApp();
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<Update | null>(null);
  const [updating, setUpdating] = useState(false);
  const accepted = useRef<DesktopSnapshot | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);

  const flash = useCallback(
    (msg: string) => {
      if (msg.includes('失败') || msg.includes('无法') || msg.includes('过期')) {
        void message.warning(msg);
      } else {
        void message.success(msg);
      }
    },
    [message],
  );

  const applySnapshot = useCallback((next: DesktopSnapshot): void => {
    const prev = accepted.current;
    if (prev && prev.instanceId === next.instanceId && next.revision <= prev.revision) return;
    accepted.current = next;
    setSnapshot(next);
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
      unlisten?.();
    };
  }, [applySnapshot, flash]);

  const hub = snapshot?.hub;
  const expectedOrigin = frameOrigin(hub?.frameUrl);

  const onToggleMaximize = useCallback(() => {
    const appWindow = getCurrentWindow();
    void appWindow.toggleMaximize()
      .then(() => appWindow.isMaximized())
      .then(setMaximized)
      .catch(() => {});
  }, []);

  const syncHeaderInset = useCallback(() => {
    if (!expectedOrigin) return;
    const win = iframeRef.current?.contentWindow;
    const el = controlsRef.current;
    if (!win || !el) return;
    const width = el.getBoundingClientRect().width;
    const right = width > 0
      ? Math.max(BASE_RIGHT_INSET, Math.ceil(width) - RIGHT_INSET_DELTA)
      : BASE_RIGHT_INSET;
    win.postMessage({ type: 'agy-up-inset', right }, expectedOrigin);
  }, [expectedOrigin]);

  // Receive drag / double-click-maximize / ready intents from the hub iframe
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!expectedOrigin || event.origin !== expectedOrigin) return;
      if (iframeRef.current && event.source !== iframeRef.current.contentWindow) return;
      const type = (event.data as { type?: string } | null)?.type;
      if (type === 'agy-up-drag') {
        void getCurrentWindow().startDragging().catch(() => {});
      } else if (type === 'agy-up-maximize') {
        onToggleMaximize();
      } else if (type === 'agy-up-ready') {
        syncHeaderInset();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [expectedOrigin, onToggleMaximize, syncHeaderInset]);

  const remoteCount = snapshot?.clients.remote ?? 0;

  useEffect(() => {
    syncHeaderInset();
    const el = controlsRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncHeaderInset());
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncHeaderInset, updateInfo, updating, remoteCount]);

  const call: PanelProps['call'] = async (cmd, args, msg) => {
    try {
      const next = await invoke<DesktopSnapshot>(cmd, args);
      applySnapshot(next);
      if (msg && !next.tunnel.error) flash(msg);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onDragMouseDown = (event: MouseEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element) || !event.currentTarget.contains(target)) return;
    if (target.closest('button, a, input, label, [role="button"]')) return;
    if (event.detail === 2) {
      onToggleMaximize();
    } else {
      void getCurrentWindow().startDragging().catch(() => {});
    }
  };

  const onMinimize = () => {
    void getCurrentWindow().minimize().catch(() => {});
  };

  const onClose = () => {
    void getCurrentWindow().close().catch(() => {});
  };

  const onInstallUpdate = async () => {
    if (!updateInfo || updating) return;
    setUpdating(true);
    void message.loading({ content: `正在下载更新 v${updateInfo.version}…`, key: 'update', duration: 0 });
    try {
      await updateInfo.downloadAndInstall();
      await relaunch();
    } catch (err) {
      void message.error({
        content: '更新失败：' + (err instanceof Error ? err.message : String(err)),
        key: 'update',
      });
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

  const hasPath = !!snapshot?.agyPath;
  const isError = hub?.status === 'error' || (!!snapshot && !hasPath);
  const publicRunning = snapshot?.tunnel.mode === 'devtunnel' && snapshot.tunnel.status === 'running';
  const isLoggingIn = snapshot?.tunnel.devtunnelAuth.status === 'logging_in';

  const qrTip = publicRunning
    ? `扫码连接（公网运行中${remoteCount > 0 ? `，${remoteCount} 设备` : ''}）`
    : remoteCount > 0
      ? `扫码连接（${remoteCount} 设备）`
      : '扫码连接';

  return (
    <div className="h-full w-full relative bg-white overflow-hidden">
      {/* Full-height Antigravity Hub iframe (merged into one top bar) */}
      <main className="h-full w-full relative bg-white">
        {hub?.status === 'running' && hub.frameUrl ? (
          <iframe
            ref={iframeRef}
            key={hub.url ?? hub.frameUrl}
            src={hub.frameUrl}
            title="Antigravity Hub"
            allow="clipboard-read; clipboard-write; microphone"
            onLoad={syncHeaderInset}
            className="w-full h-full border-0 block bg-white"
          />
        ) : (
          <div className="h-full w-full relative bg-white flex flex-col items-center justify-center p-6 text-center">
            <div
              onMouseDown={onDragMouseDown}
              className="absolute top-0 inset-x-0 h-10 select-none cursor-default"
            />
            {isError ? (
              <div className="flex flex-col items-center gap-3">
                <div className="text-sm font-medium text-[#DC2626]">Antigravity Hub 启动失败</div>
                <div className="max-w-md text-xs text-[#6B7280] leading-relaxed">
                  {hub?.error || '未检测到 agy.exe，请先安装并运行 agy login。'}
                </div>
                <Button
                  type="primary"
                  loading={restarting}
                  icon={!restarting ? <RefreshCw size={13} /> : undefined}
                  onClick={() => void onRestartHub()}
                  className="mt-1"
                >
                  重新启动
                </Button>
              </div>
            ) : (
              <img
                src="/assets/splash-mark.png"
                alt="Agy Up"
                draggable={false}
                className="w-12 h-12 select-none"
              />
            )}
          </div>
        )}

        {/* Cross-origin iframe click catcher so clicking inside Antigravity dismisses the Popover */}
        {pairingOpen && (
          <div
            aria-hidden="true"
            className="absolute inset-0 z-40"
            onClick={() => {
              if (!isLoggingIn) setPairingOpen(false);
            }}
          />
        )}
      </main>

      {/* Top-right single-row overlay controls aligned with Antigravity's 40px header */}
      <div
        ref={controlsRef}
        data-testid="top-controls"
        className="fixed top-0 right-0 h-10 pr-1.5 flex items-center gap-0.5 z-50 select-none"
      >
        {updateInfo && (
          <Button
            size="small"
            shape="round"
            loading={updating}
            icon={!updating ? <ArrowDownToLine size={12} /> : undefined}
            onClick={() => void onInstallUpdate()}
            className="mr-1"
          >
            {updating ? '更新中' : `v${updateInfo.version}`}
          </Button>
        )}

        <Popover
          open={pairingOpen}
          onOpenChange={open => {
            if (!open && isLoggingIn) return;
            setPairingOpen(open);
          }}
          trigger="click"
          placement="bottomRight"
          arrow={false}
          styles={{
            container: {
              padding: 0,
              borderRadius: 14,
              border: '1px solid #E5E7EB',
              boxShadow: '0 4px 14px rgba(15, 23, 42, 0.06)',
              overflow: 'hidden',
            },
          }}
          content={
            <div className="w-[312px]" onMouseDown={event => event.stopPropagation()}>
              <PairingPanel
                snapshot={snapshot}
                flash={flash}
                call={call}
                onClose={() => setPairingOpen(false)}
              />
            </div>
          }
        >
          <button
            type="button"
            aria-label="扫码连接"
            title={pairingOpen ? undefined : qrTip}
            data-active={pairingOpen ? 'true' : undefined}
            className={`agy-win-btn agy-win-round ${remoteCount > 0 ? '!w-auto px-2' : ''}`}
          >
            <QrCode size={15} strokeWidth={1.7} />
            {remoteCount > 0 && (
              <span className="text-[11px] font-normal leading-none">{remoteCount}</span>
            )}
          </button>
        </Popover>

        <button
          type="button"
          aria-label="最小化"
          title="最小化"
          onClick={onMinimize}
          className="agy-win-btn"
        >
          <Minus size={14} strokeWidth={1.65} />
        </button>

        <button
          type="button"
          aria-label={maximized ? '还原窗口' : '最大化'}
          title={maximized ? '还原' : '最大化'}
          onClick={onToggleMaximize}
          className="agy-win-btn"
        >
          {maximized ? <Copy size={12} strokeWidth={1.65} /> : <Square size={12} strokeWidth={1.65} />}
        </button>

        <button
          type="button"
          aria-label="关闭窗口"
          title="关闭"
          onClick={onClose}
          className="agy-win-btn agy-win-close"
        >
          <X size={15} strokeWidth={1.65} />
        </button>
      </div>
    </div>
  );
}

export function DesktopApp() {
  return (
    <ConfigProvider locale={zhCN} theme={THEME}>
      <AntdApp className="h-full w-full">
        <DesktopShell />
      </AntdApp>
    </ConfigProvider>
  );
}
