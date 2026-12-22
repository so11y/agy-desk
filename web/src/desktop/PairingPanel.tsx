import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Button, Popconfirm, Segmented, Spin } from 'antd';
import { ChevronRight, Copy, ExternalLink, Globe, QrCode, RefreshCw, Wifi, X } from 'lucide-react';
import { copyTextReliable } from '../shared/clipboard';
import type { PanelProps } from './types';

interface PairingPanelProps extends PanelProps {
  onClose?: () => void;
}

export function PairingPanel({ snapshot, call, flash, onClose }: PairingPanelProps) {
  const tunnelState = snapshot?.tunnel;
  const devtunnelAuth = tunnelState?.devtunnelAuth;
  const pairingUrl = tunnelState?.pairingUrl;
  const [qr, setQr] = useState<{ key: string; src: string } | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [pendingPublic, setPendingPublic] = useState(false);
  const [choseLan, setChoseLan] = useState(false);
  const [wantPublicLogin, setWantPublicLogin] = useState(false);

  const qrSrc = qr && qr.key === pairingUrl ? qr.src : '';
  const checking = devtunnelAuth?.status === 'checking';
  const isLoggingIn = devtunnelAuth?.status === 'logging_in';
  const isStarting = (tunnelState?.mode === 'devtunnel' && tunnelState.status === 'starting') || pendingPublic;
  const isRunning = tunnelState?.mode === 'devtunnel' && tunnelState.status === 'running';
  const isTunnelActive = isLoggingIn || isStarting || isRunning;
  const isLoggedIn = !!devtunnelAuth?.loggedIn;
  const tunnelUnavailable = !snapshot?.devtunnelAvailable;

  // Show compact chooser when devtunnel is not logged in yet and user hasn't picked LAN
  const showChooser =
    !!snapshot &&
    !isLoggedIn &&
    !isTunnelActive &&
    !choseLan &&
    !tunnelUnavailable &&
    devtunnelAuth?.status !== 'checking' &&
    devtunnelAuth?.status !== 'unknown';

  const publicSelected = isTunnelActive || wantPublicLogin;

  useEffect(() => {
    setQr(null);
    if (!pairingUrl || showChooser) return;
    let active = true;
    invoke<string>('get_qr_data_url')
      .then(src => {
        if (active) setQr({ key: pairingUrl, src });
      })
      .catch(() => {
        if (active) flash('二维码加载失败');
      });
    return () => {
      active = false;
    };
  }, [pairingUrl, showChooser, flash]);

  useEffect(() => {
    if (isTunnelActive || isLoggedIn) setWantPublicLogin(false);
  }, [isTunnelActive, isLoggedIn]);

  const { status, userCode, verificationUrl, provider } = devtunnelAuth ?? {};
  useEffect(() => {
    if (status !== 'logging_in' || !userCode || !verificationUrl) return;
    let active = true;
    void Promise.allSettled([copyTextReliable(userCode), openUrl(verificationUrl)]).then(([copy, open]) => {
      if (!active) return;
      const label = provider === 'GitHub' ? 'GitHub' : '微软';
      const page = open.status === 'fulfilled' ? `已打开 ${label} 登录页` : '请手动打开登录页';
      flash(page + (copy.status === 'fulfilled' ? '，验证码已复制' : '，请手动复制验证码'));
    });
    return () => {
      active = false;
    };
  }, [status, userCode, verificationUrl, provider, flash]);

  async function startTunnel(selected: 'github' | 'microsoft' = 'microsoft') {
    setRequesting(true);
    setPendingPublic(true);
    setWantPublicLogin(false);
    await call('start_devtunnel', { provider: selected });
    setPendingPublic(false);
    setRequesting(false);
  }

  async function selectLan() {
    setWantPublicLogin(false);
    setPendingPublic(false);
    setChoseLan(true);
    if (!isTunnelActive) return;
    setRequesting(true);
    await call('stop_tunnel', undefined, '已切回局域网模式');
    setRequesting(false);
  }

  async function selectPublic() {
    if (isTunnelActive || tunnelUnavailable || !snapshot) return;
    if (isLoggedIn || checking || !devtunnelAuth || devtunnelAuth.status === 'unknown') {
      await startTunnel('microsoft');
    } else {
      setWantPublicLogin(true);
    }
  }

  async function logoutTunnel() {
    setRequesting(true);
    setWantPublicLogin(false);
    setChoseLan(false);
    await call('logout_devtunnel', undefined, '已退出隧道登录');
    setRequesting(false);
  }

  async function rotatePairing() {
    await call('rotate_pairing', undefined, '已刷新配对码并断开旧设备');
  }

  // Compact chooser before first login (or after token expiry)
  if (showChooser) {
    return (
      <section className="p-4 flex flex-col gap-3 min-w-0 bg-white">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[13px] font-medium text-[#1F2329]">
            <QrCode size={14} className="text-[#4B5563]" />
            <span>手机扫码连接</span>
          </div>
          {onClose && (
            <Button
              type="text"
              size="small"
              shape="circle"
              aria-label="关闭弹窗"
              onClick={onClose}
              className="!text-[#8C94A3]"
              icon={<X size={13} />}
            />
          )}
        </div>

        <button
          type="button"
          onClick={() => setChoseLan(true)}
          className="group w-full text-left rounded-xl border border-[#EAECF0] bg-[#FAFBFD] hover:bg-[#F3F4F6] hover:border-[#D0D5DD] px-3 py-2.5 flex items-center justify-between gap-2.5 transition duration-150 cursor-pointer"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-lg bg-white border border-[#EAECF0] flex items-center justify-center text-[#1F2329] shrink-0 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <Wifi size={15} />
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[#1F2329]">局域网扫码</div>
              <div className="text-[11.5px] text-[#6B7280]">同一 Wi-Fi 下直接扫码，无需登录</div>
            </div>
          </div>
          <ChevronRight
            size={15}
            className="text-[#9CA3AF] group-hover:text-[#4B5563] group-hover:translate-x-0.5 transition shrink-0"
          />
        </button>

        <div className="rounded-xl border border-[#EAECF0] bg-[#FAFBFD] p-3 flex flex-col gap-2.5">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-lg bg-white border border-[#EAECF0] flex items-center justify-center text-[#1F2329] shrink-0 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <Globe size={15} />
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[#1F2329]">公网远程访问</div>
              <div
                className={`text-[11.5px] ${
                  devtunnelAuth?.error ? 'text-[#B45309]' : 'text-[#6B7280]'
                }`}
              >
                {devtunnelAuth?.error || '首次授权一次即可随时外网扫码'}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="primary"
              loading={requesting}
              onClick={() => void startTunnel('microsoft')}
            >
              微软登录
            </Button>
            <Button
              loading={requesting}
              onClick={() => void startTunnel('github')}
            >
              GitHub 登录
            </Button>
          </div>
        </div>

        {tunnelState?.error && <div className="text-xs text-[#DC2626]">{tunnelState.error}</div>}
      </section>
    );
  }

  return (
    <section className="p-4 flex flex-col gap-3 min-w-0 bg-white">
      {/* Header + Animated Segmented LAN/Public Switch + Close */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[13px] font-medium text-[#1F2329]">扫码连接</span>
          {(snapshot?.clients.remote ?? 0) > 0 && (
            <span className="rounded-full bg-[#F3F4F6] px-2 py-0.5 text-[11px] text-[#5C6472]">
              {snapshot?.clients.remote} 设备
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <Segmented
            size="small"
            value={publicSelected ? 'public' : 'lan'}
            onChange={val => {
              if (val === 'lan') void selectLan();
              else void selectPublic();
            }}
            options={[
              { label: '局域网', value: 'lan' },
              {
                label: '公网',
                value: 'public',
                disabled: !snapshot || tunnelUnavailable,
              },
            ]}
          />
          {onClose && (
            <Button
              type="text"
              size="small"
              shape="circle"
              aria-label="关闭弹窗"
              onClick={onClose}
              className="!text-[#8C94A3]"
              icon={<X size={13} />}
            />
          )}
        </div>
      </div>

      {/* Inline Tunnel Login / Starting States */}
      {wantPublicLogin && !isTunnelActive && (
        <div className="rounded-xl bg-[#F8F9FB] border border-[#E5E7EB] p-3 flex flex-col gap-2">
          <div className="text-xs text-[#4B5563]">首次开启公网需授权一次，之后一键直连：</div>
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="primary"
              size="small"
              loading={requesting}
              onClick={() => void startTunnel('microsoft')}
            >
              微软登录
            </Button>
            <Button
              size="small"
              loading={requesting}
              onClick={() => void startTunnel('github')}
            >
              GitHub 登录
            </Button>
          </div>
        </div>
      )}

      {isLoggingIn && devtunnelAuth && (
        <div className="rounded-xl bg-[#F8F9FB] border border-[#E5E7EB] p-3 flex flex-col gap-2">
          <div className="text-xs text-[#4B5563] leading-snug">
            请在 {devtunnelAuth.provider === 'GitHub' ? 'GitHub' : '微软'} 页面输入验证码完成授权：
          </div>
          <div className="text-base font-semibold tracking-wider text-[#1F2329] font-mono select-text">
            {devtunnelAuth.userCode || '正在获取验证码…'}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="primary"
              size="small"
              disabled={!devtunnelAuth.userCode}
              onClick={() => {
                if (devtunnelAuth.userCode) {
                  void copyTextReliable(devtunnelAuth.userCode)
                    .then(() => flash(`已复制验证码：${devtunnelAuth.userCode}`))
                    .catch(() => flash('复制失败'));
                }
              }}
            >
              复制验证码
            </Button>
            <Button
              size="small"
              disabled={!devtunnelAuth.verificationUrl}
              onClick={() => {
                if (devtunnelAuth.verificationUrl) {
                  void openUrl(devtunnelAuth.verificationUrl).catch(() => flash('无法打开浏览器'));
                }
              }}
            >
              打开登录页
            </Button>
          </div>
        </div>
      )}

      {isStarting && (
        <div className="rounded-xl bg-[#F8F9FB] border border-[#E5E7EB] px-3 py-2 flex items-center justify-between text-xs text-[#4B5563]">
          <span className="inline-flex items-center gap-2">
            <Spin size="small" />
            <span>正在建立公网隧道…</span>
          </span>
          <Button type="link" size="small" onClick={() => void selectLan()} className="!px-1 !text-[#6B7280]">
            取消
          </Button>
        </div>
      )}

      {devtunnelAuth?.error && <div className="text-xs text-[#B45309]">{devtunnelAuth.error}</div>}
      {tunnelState?.error && <div className="text-xs text-[#DC2626]">{tunnelState.error}</div>}

      {/* Clickable QR Code with AntD Popconfirm */}
      <div className="flex justify-center">
        <Popconfirm
          title="刷新配对码？"
          description="刷新后已连接的手机设备将被断开"
          okText="确认刷新"
          cancelText="取消"
          okButtonProps={{ danger: true }}
          placement="top"
          disabled={!snapshot}
          onConfirm={() => void rotatePairing()}
        >
          <button
            type="button"
            disabled={!snapshot}
            aria-label="刷新配对码并踢出已连接设备"
            className="group relative bg-white border border-[#EAECF0] rounded-2xl p-3 transition duration-150 hover:border-[#D0D5DD] hover:shadow-[0_4px_14px_rgba(15,23,42,0.06)] cursor-pointer disabled:cursor-not-allowed"
          >
            {qrSrc ? (
              <img src={qrSrc} alt="配对二维码" className="w-[176px] h-[176px] block" />
            ) : (
              <div className="w-[176px] h-[176px] bg-[#F7F8FA] rounded-xl flex items-center justify-center">
                <Spin size="small" />
              </div>
            )}
            {qrSrc && (
              <span className="pointer-events-none absolute inset-0 rounded-2xl bg-white/90 backdrop-blur-[2px] opacity-0 group-hover:opacity-100 transition flex flex-col items-center justify-center gap-1.5 text-[#1F2329]">
                <RefreshCw size={18} className="text-[#1F2329]" />
                <span className="text-xs font-medium">点击刷新配对码</span>
                <span className="text-[11px] text-[#6B7280]">将断开已连接设备</span>
              </span>
            )}
          </button>
        </Popconfirm>
      </div>

      {/* URL & Actions */}
      <div className="flex flex-col gap-2">
        <div className="rounded-xl bg-[#F7F8FA] border border-[#EAECF0] px-2.5 py-1.5 text-[11px] text-[#5C6472] font-mono break-all select-text">
          {tunnelState?.pairingUrl ?? '等待生成链接…'}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <Button
            type="primary"
            disabled={!tunnelState}
            icon={<Copy size={13} />}
            onClick={() =>
              pairingUrl &&
              copyTextReliable(pairingUrl)
                .then(() => flash('已复制配对链接'))
                .catch(() => flash('复制失败'))
            }
          >
            复制链接
          </Button>
          <Button
            disabled={!tunnelState}
            icon={<ExternalLink size={13} />}
            onClick={() =>
              pairingUrl && openUrl(pairingUrl).catch(() => flash('无法打开浏览器'))
            }
          >
            浏览器打开
          </Button>
        </div>

        {isLoggedIn && isTunnelActive && (
          <Button
            type="text"
            size="small"
            loading={requesting}
            onClick={() => void logoutTunnel()}
            className="self-center !text-[11.5px] !text-[#9CA3AF] hover:!text-[#4B5563]"
          >
            退出隧道账号
          </Button>
        )}
      </div>
    </section>
  );
}
