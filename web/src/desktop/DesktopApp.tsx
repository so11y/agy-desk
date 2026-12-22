import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { App as AntdApp, Button, ConfigProvider, Popover, Spin, Tooltip } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { ArrowDownToLine, Copy, Minus, QrCode, RefreshCw, Square, X } from 'lucide-react';
import { PairingPanel } from './PairingPanel';
import type { DesktopSnapshot, HubState, PanelProps } from './types';

export type { DesktopSnapshot } from './types';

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
    Tooltip: {
      colorBgSpotlight: '#1F2329',
      borderRadius: 8,
      fontSize: 12,
    },
  },
};

function hubSubtitle(hub: HubState | undefined, hasPath: boolean): string {
  if (!hub || hub.status === 'starting') return '启动中…';
  if (hub.status === 'running') return '';
  if (hub.status === 'error') return hub.error || '启动失败';
  return hasPath ? '未运行' : '未找到 agy';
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
    const target = event.target;
    if (!(target instanceof Element) || !event.currentTarget.contains(target)) return;
    if (target.closest('button, a, input, label, [role="button"]')) return;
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

  const hub = snapshot?.hub;
  const hasPath = !!snapshot?.agyPath;
  const isRunning = hub?.status === 'running' && !!hub.frameUrl;
  const isError = hub?.status === 'error' || (!!snapshot && !hasPath);
  const publicRunning = snapshot?.tunnel.mode === 'devtunnel' && snapshot.tunnel.status === 'running';
  const isLoggingIn = snapshot?.tunnel.devtunnelAuth?.status === 'logging_in';
  const remoteCount = snapshot?.clients.remote ?? 0;

  const statusText = hubSubtitle(hub, hasPath);
  const qrTip = publicRunning
    ? `扫码连接 · 公网运行中${remoteCount > 0 ? `（${remoteCount} 设备）` : ''}`
    : remoteCount > 0
      ? `扫码连接（${remoteCount} 设备）`
      : '手机扫码连接';

  return (
    <div className="h-full w-full flex flex-col bg-white overflow-hidden">
      {/* Single 36px Frameless Header */}
      <header
        onMouseDown={onDragMouseDown}
        className="h-9 w-full shrink-0 flex items-center justify-between gap-2 pl-3 pr-1.5 bg-white border-b border-[#F0F2F5] select-none cursor-default relative z-50"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <img src="/assets/icon.png" alt="" className="w-4 h-4 rounded-[4px] shrink-0" />
          <span className="text-[13px] font-normal text-[#1F2329] shrink-0">Antigravity</span>
          {statusText && (
            <span className={`text-xs truncate ${isError ? 'text-[#DC2626]' : 'text-[#8C94A3]'}`}>
              {statusText}
            </span>
          )}
          {(isError || hub?.status === 'stopped') && (
            <Button
              size="small"
              danger
              loading={restarting}
              onClick={() => void onRestartHub()}
            >
              重试
            </Button>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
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
            <Tooltip title={pairingOpen ? '' : qrTip} placement="bottom">
              <Button
                type="text"
                size="small"
                shape={remoteCount > 0 ? 'round' : 'circle'}
                aria-label="扫码连接"
                className={pairingOpen ? '!bg-[#F0F2F5] !text-[#111827]' : '!text-[#374151]'}
                icon={<QrCode size={15} strokeWidth={1.7} />}
              >
                {remoteCount > 0 ? remoteCount : null}
              </Button>
            </Tooltip>
          </Popover>

          <Tooltip title="最小化" placement="bottom">
            <Button
              type="text"
              size="small"
              shape="circle"
              aria-label="最小化"
              onClick={onMinimize}
              className="!text-[#4B5563]"
              icon={<Minus size={14} strokeWidth={1.65} />}
            />
          </Tooltip>

          <Tooltip title={maximized ? '还原' : '最大化'} placement="bottom">
            <Button
              type="text"
              size="small"
              shape="circle"
              aria-label={maximized ? '还原窗口' : '最大化'}
              onClick={onToggleMaximize}
              className="!text-[#4B5563]"
              icon={
                maximized ? <Copy size={12} strokeWidth={1.65} /> : <Square size={12} strokeWidth={1.65} />
              }
            />
          </Tooltip>

          <Tooltip title="关闭" placement="bottom">
            <Button
              type="text"
              size="small"
              shape="circle"
              aria-label="关闭窗口"
              onClick={onClose}
              className="agy-close-btn !text-[#4B5563]"
              icon={<X size={15} strokeWidth={1.65} />}
            />
          </Tooltip>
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
                <Button
                  type="primary"
                  loading={restarting}
                  icon={!restarting ? <RefreshCw size={13} /> : undefined}
                  onClick={() => void onRestartHub()}
                  className="mt-1"
                >
                  重新启动
                </Button>
              </>
            ) : (
              <>
                <Spin />
                <div className="text-sm font-medium text-[#1F2329]">正在启动 Antigravity…</div>
                <div className="text-xs text-[#6B7280]">启动完成后会自动加载官方工作台</div>
              </>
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
