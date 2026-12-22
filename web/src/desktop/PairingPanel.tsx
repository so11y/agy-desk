import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Globe, QrCode, RefreshCw, Wifi, X } from 'lucide-react';
import { copyTextReliable } from '../shared/clipboard';
import { Button } from './ui';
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
  const [choseLan, setChoseLan] = useState(false);
  const [wantPublicLogin, setWantPublicLogin] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);

  const qrSrc = qr && qr.key === pairingUrl ? qr.src : '';
  const checking = devtunnelAuth?.status === 'checking';
  const isLoggingIn = devtunnelAuth?.status === 'logging_in';
  const isStarting = tunnelState?.mode === 'devtunnel' && tunnelState.status === 'starting';
  const isRunning = tunnelState?.mode === 'devtunnel' && tunnelState.status === 'running';
  const isTunnelActive = isLoggingIn || isStarting || isRunning;
  const isLoggedIn = !!devtunnelAuth?.loggedIn;
  const tunnelUnavailable = !snapshot?.devtunnelAvailable;

  // Show compact tooltip-style chooser when devtunnel is not logged in yet and user hasn't picked LAN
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
    setWantPublicLogin(false);
    await call('start_devtunnel', { provider: selected });
    setRequesting(false);
  }

  async function selectLan() {
    setWantPublicLogin(false);
    setChoseLan(true);
    if (!isTunnelActive) return;
    setRequesting(true);
    await call('stop_tunnel', undefined, '已切回局域网模式');
    setRequesting(false);
  }

  async function selectPublic() {
    if (isTunnelActive || requesting || checking || tunnelUnavailable) return;
    if (isLoggedIn) {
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
    setConfirmRotate(false);
    await call('rotate_pairing', undefined, '已刷新配对码并断开旧设备');
  }

  // Compact tooltip-style chooser before first login
  if (showChooser) {
    return (
      <section className="p-3.5 flex flex-col gap-2.5 min-w-0 bg-white">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[13px] font-medium text-[#1F2329]">
            <QrCode size={14} className="text-[#4B5563]" />
            <span>手机扫码连接</span>
          </div>
          {onClose && (
            <Button variant="icon" size="icon" onClick={onClose} aria-label="关闭弹窗" className="w-6 h-6">
              <X size={13} />
            </Button>
          )}
        </div>

        <button
          type="button"
          onClick={() => setChoseLan(true)}
          className="w-full text-left rounded-xl border border-[#E6E8EE] bg-[#FAFBFD] hover:bg-[#F1F5F9] active:scale-[0.99] px-3 py-2.5 flex items-center gap-2.5 transition duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/30"
        >
          <span className="w-8 h-8 rounded-lg bg-white border border-[#E6E8EE] flex items-center justify-center text-[#1F2329] shrink-0">
            <Wifi size={15} />
          </span>
          <div className="min-w-0">
            <div className="text-xs font-medium text-[#1F2329]">局域网扫码</div>
            <div className="text-[11px] text-[#6B7280]">同一 Wi-Fi 下直接扫码，无需登录</div>
          </div>
        </button>

        <div className="rounded-xl border border-[#E6E8EE] bg-[#FAFBFD] p-3 flex flex-col gap-2.5">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-lg bg-[#EFF6FF] border border-[#DBEAFE] flex items-center justify-center text-[#2563EB] shrink-0">
              <Globe size={15} />
            </span>
            <div className="min-w-0">
              <div className="text-xs font-medium text-[#1F2329]">公网远程扫码</div>
              <div className="text-[11px] text-[#6B7280]">首次登录一次即可随时外网访问</div>
            </div>
          </div>
          <div className="flex gap-2">
            <Button
              variant="accent"
              size="sm"
              disabled={requesting}
              onClick={() => void startTunnel('microsoft')}
              className="flex-1"
            >
              微软登录
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={requesting}
              onClick={() => void startTunnel('github')}
              className="flex-1"
            >
              GitHub 登录
            </Button>
          </div>
        </div>

        {devtunnelAuth?.error && <div className="text-xs text-[#DC2626]">{devtunnelAuth.error}</div>}
        {tunnelState?.error && <div className="text-xs text-[#DC2626]">{tunnelState.error}</div>}
      </section>
    );
  }

  return (
    <section className="p-3.5 flex flex-col gap-2.5 min-w-0 bg-white">
      {/* Header + LAN/Public Switch + Close */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[13px] font-medium text-[#1F2329]">扫码连接</span>
          {(snapshot?.clients.remote ?? 0) > 0 && (
            <span className="rounded-full bg-[#F3F4F6] px-1.5 py-0.5 text-[11px] text-[#5C6472]">
              {snapshot?.clients.remote} 设备
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div
            role="group"
            aria-label="连接网络模式"
            className="inline-flex items-center rounded-full bg-[#F1F3F7] p-0.5 border border-[#E6E8EE]"
          >
            <button
              type="button"
              aria-pressed={!publicSelected}
              disabled={requesting}
              onClick={() => void selectLan()}
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium transition cursor-pointer disabled:opacity-50 ${
                !publicSelected
                  ? 'bg-white text-[#1F2329] shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                  : 'text-[#6B7280] hover:text-[#1F2329]'
              }`}
            >
              局域网
            </button>
            <button
              type="button"
              aria-pressed={publicSelected}
              disabled={requesting || checking || tunnelUnavailable}
              onClick={() => void selectPublic()}
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                publicSelected
                  ? 'bg-white text-[#1D4ED8] shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                  : 'text-[#6B7280] hover:text-[#1F2329]'
              }`}
            >
              公网
            </button>
          </div>
          {onClose && (
            <Button variant="icon" size="icon" onClick={onClose} aria-label="关闭弹窗" className="w-6 h-6">
              <X size={13} />
            </Button>
          )}
        </div>
      </div>

      {/* Inline Tunnel Login / Starting States */}
      {wantPublicLogin && !isTunnelActive && (
        <div className="rounded-xl bg-[#F8FAFF] border border-[#BFDBFE] p-2.5 flex flex-col gap-2">
          <div className="text-xs text-[#1E3A8A]">首次开启公网需登录一次，之后一键直连：</div>
          <div className="flex gap-2">
            <Button
              variant="accent"
              size="sm"
              disabled={requesting}
              onClick={() => void startTunnel('microsoft')}
              className="flex-1"
            >
              微软登录
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={requesting}
              onClick={() => void startTunnel('github')}
              className="flex-1"
            >
              GitHub 登录
            </Button>
          </div>
        </div>
      )}

      {isLoggingIn && devtunnelAuth && (
        <div className="rounded-xl bg-[#EFF6FF] border border-[#BFDBFE] p-2.5 flex flex-col gap-2">
          <div className="text-xs text-[#1D4ED8] leading-snug">
            请在 {devtunnelAuth.provider === 'GitHub' ? 'GitHub' : '微软'} 页面输入验证码完成登录：
          </div>
          <div className="text-base font-semibold text-[#1E3A8A] font-mono select-text">
            {devtunnelAuth.userCode || '正在获取验证码...'}
          </div>
          <div className="flex gap-2">
            <Button
              variant="accent"
              size="sm"
              disabled={!devtunnelAuth.userCode}
              onClick={() => {
                if (devtunnelAuth.userCode) {
                  void copyTextReliable(devtunnelAuth.userCode)
                    .then(() => flash(`已复制验证码：${devtunnelAuth.userCode}`))
                    .catch(() => flash('复制失败'));
                }
              }}
              className="flex-1"
            >
              复制验证码
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!devtunnelAuth.verificationUrl}
              onClick={() => {
                if (devtunnelAuth.verificationUrl) {
                  void openUrl(devtunnelAuth.verificationUrl).catch(() => flash('无法打开浏览器'));
                }
              }}
              className="flex-1 bg-white border-[#93C5FD] text-[#1D4ED8] hover:bg-[#DBEAFE]"
            >
              打开登录页
            </Button>
          </div>
        </div>
      )}

      {isStarting && (
        <div className="rounded-xl bg-[#F8FAFF] border border-[#DBEAFE] px-3 py-2 flex items-center justify-between text-xs text-[#1D4ED8]">
          <span>正在建立公网隧道…</span>
          <Button variant="ghost" size="sm" onClick={() => void selectLan()} className="h-6 px-2 text-xs">
            取消
          </Button>
        </div>
      )}

      {devtunnelAuth?.error && <div className="text-xs text-[#DC2626]">{devtunnelAuth.error}</div>}
      {tunnelState?.error && <div className="text-xs text-[#DC2626]">{tunnelState.error}</div>}

      {/* Clickable QR Code */}
      <button
        type="button"
        disabled={!snapshot}
        aria-label="刷新配对码并踢出已连接设备"
        onClick={() => setConfirmRotate(v => !v)}
        className="group relative self-center bg-white border border-[#ECEEF2] rounded-2xl p-2.5 transition duration-150 hover:border-[#CBD5E1] active:scale-[0.99] cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB]/30"
      >
        {qrSrc ? (
          <img src={qrSrc} alt="配对二维码" className="w-[172px] h-[172px] block" />
        ) : (
          <div className="w-[172px] h-[172px] bg-[#F4F6F9] rounded-xl flex items-center justify-center text-xs text-[#8C94A3]">
            等待网关就绪
          </div>
        )}
        {qrSrc && (
          <span className="pointer-events-none absolute inset-0 rounded-2xl bg-white/88 backdrop-blur-[1px] opacity-0 group-hover:opacity-100 transition flex flex-col items-center justify-center gap-1.5 text-[#1F2329]">
            <RefreshCw size={18} className="text-[#2563EB]" />
            <span className="text-xs font-medium">点击刷新配对码</span>
            <span className="text-[11px] text-[#6B7280]">将断开已连接设备</span>
          </span>
        )}
      </button>

      {confirmRotate && (
        <div className="rounded-xl bg-[#FFFBEB] border border-[#FDE68A] px-2.5 py-2 flex items-center justify-between gap-2">
          <span className="text-xs text-[#92400E]">刷新后踢出已连接设备？</span>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button variant="secondary" size="sm" onClick={() => setConfirmRotate(false)} className="h-6 px-2 bg-white">
              取消
            </Button>
            <Button variant="danger" size="sm" onClick={() => void rotatePairing()} className="h-6 px-2">
              确认
            </Button>
          </div>
        </div>
      )}

      {/* URL & Actions */}
      <div className="flex flex-col gap-2">
        <div className="rounded-xl bg-[#F8F9FB] border border-[#ECEEF2] px-2.5 py-1.5 text-[11px] text-[#5C6472] font-mono break-all select-text">
          {tunnelState?.pairingUrl ?? '等待生成链接...'}
        </div>

        <div className="flex gap-2">
          <Button
            variant="primary"
            disabled={!tunnelState}
            onClick={() =>
              pairingUrl &&
              copyTextReliable(pairingUrl)
                .then(() => flash('已复制配对链接'))
                .catch(() => flash('复制失败'))
            }
            className="flex-1"
          >
            复制链接
          </Button>
          <Button
            variant="secondary"
            disabled={!tunnelState}
            onClick={() =>
              pairingUrl && openUrl(pairingUrl).catch(() => flash('无法打开浏览器'))
            }
            className="flex-1"
          >
            浏览器打开
          </Button>
        </div>

        {isLoggedIn && isTunnelActive && (
          <Button
            variant="ghost"
            size="sm"
            disabled={requesting}
            onClick={() => void logoutTunnel()}
            className="self-center h-6 text-[11px] text-[#9CA3AF] hover:text-[#5C6472]"
          >
            退出隧道账号
          </Button>
        )}
      </div>
    </section>
  );
}
