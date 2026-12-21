import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { copyTextReliable } from '../shared/clipboard';
import type { PanelProps } from './DesktopApp';

export function PairingPanel({ snapshot, call, flash }: PanelProps) {
  const tunnelState = snapshot?.tunnel;
  const devtunnelAuth = tunnelState?.devtunnelAuth;
  const pairingUrl = tunnelState?.pairingUrl;
  const [qr, setQr] = useState<{ key: string; src: string } | null>(null);
  const [requesting, setRequesting] = useState(false);
  const qrSrc = qr && qr.key === pairingUrl ? qr.src : '';
  const checking = devtunnelAuth?.status === 'checking';
  const disabled = requesting || checking || !snapshot?.devtunnelAvailable;
  const isTunnelActive =
    devtunnelAuth?.status === 'logging_in' ||
    (tunnelState?.mode === 'devtunnel' && (tunnelState.status === 'running' || tunnelState.status === 'starting'));

  useEffect(() => {
    setQr(null);
    if (!pairingUrl) return;
    let active = true;
    invoke<string>('get_qr_data_url').then(src => {
      if (active) setQr({ key: pairingUrl, src });
    }).catch(() => { if (active) flash('二维码加载失败'); });
    return () => { active = false; };
  }, [pairingUrl, flash]);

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
    return () => { active = false; };
  }, [status, userCode, verificationUrl, provider, flash]);

  async function start(provider: 'github' | 'microsoft' = 'microsoft') {
    setRequesting(true);
    await call('start_devtunnel', { provider });
    setRequesting(false);
  }

  async function logout() {
    setRequesting(true);
    await call('logout_devtunnel', undefined, '已退出隧道登录');
    setRequesting(false);
  }

  return (
    <aside className="w-[340px] shrink-0 rounded-2xl bg-white border border-[#E6E8EE] p-4 flex flex-col gap-3.5">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-[#8C94A3]">手机扫码连接</span>
          <span className="text-xs text-[#2563EB]">{tunnelState?.publicUrl ? '公网隧道' : '局域网'}</span>
        </div>

        {qrSrc ? (
          <div className="self-center bg-white border border-[#E6E8EE] rounded-xl p-2.5">
            <img src={qrSrc} alt="配对二维码" className="w-[184px] h-[184px] block" />
          </div>
        ) : (
          <div className="w-[184px] h-[184px] bg-[#F4F6F9] rounded-xl flex items-center justify-center self-center text-xs text-[#8C94A3]">
            等待网关就绪
          </div>
        )}

        <div className="rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-2 text-xs text-[#5C6472] font-mono break-all select-text">
          {tunnelState?.pairingUrl ?? '等待生成链接...'}
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            disabled={!tunnelState}
            onClick={() => pairingUrl && copyTextReliable(pairingUrl).then(() => flash('已复制配对链接')).catch(() => flash('复制失败'))}
            className="flex-1 rounded-xl bg-[#1F2329] px-3 py-2 text-xs font-medium text-white hover:bg-[#333945] cursor-pointer disabled:opacity-45"
          >
            复制配对链接
          </button>
          <button
            type="button"
            disabled={!tunnelState}
            onClick={() => pairingUrl && openUrl(pairingUrl).catch(() => flash('无法打开浏览器'))}
            className="flex-1 rounded-xl bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-2 text-xs font-medium text-[#1F2329] hover:bg-[#EBEEF4] cursor-pointer disabled:opacity-45"
          >
            浏览器打开
          </button>
        </div>
      </div>

      {/* Tunnel Controls */}
      <div className="pt-3 border-t border-[#E6E8EE] flex flex-col gap-2.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-[#8C94A3]">公网隧道</span>
          {devtunnelAuth?.loggedIn && (
            <button
              type="button"
              disabled={requesting}
              onClick={() => void logout()}
              className="rounded-md px-1.5 py-0.5 text-xs text-[#8C94A3] hover:text-[#1F2329] cursor-pointer"
            >
              退出登录
            </button>
          )}
        </div>

        {(devtunnelAuth?.status === 'logging_in' || !devtunnelAuth?.loggedIn) && (
          <p className="m-0 text-xs text-[#5C6472] leading-relaxed">
            {devtunnelAuth?.status === 'logging_in'
              ? `请在打开的 ${devtunnelAuth.provider === 'GitHub' ? 'GitHub' : '微软'} 页面粘贴下方验证码完成登录，成功后自动开启隧道：`
              : '首次任选微软或 GitHub 登录一次，之后一键直连'}
          </p>
        )}

        {devtunnelAuth?.status === 'logging_in' && (
          <div className="rounded-xl bg-[#EFF6FF] border border-[#BFDBFE] p-3 flex flex-col gap-2">
            <div className="text-xs text-[#1D4ED8] break-all">
              {devtunnelAuth.verificationUrl ?? '正在获取登录地址...'}
            </div>
            <div className="text-lg font-semibold text-[#1E3A8A] font-mono select-text">
              {devtunnelAuth.userCode ? `验证码：${devtunnelAuth.userCode}` : '正在获取验证码...'}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={!devtunnelAuth.userCode}
                onClick={() => {
                  if (devtunnelAuth.userCode) {
                    void copyTextReliable(devtunnelAuth.userCode).then(() => flash(`已复制验证码：${devtunnelAuth.userCode}`)).catch(() => flash('复制失败'));
                  }
                }}
                className="flex-1 rounded-lg bg-[#2563EB] px-2.5 py-1.5 text-xs font-medium text-white hover:bg-[#1D4ED8] cursor-pointer disabled:opacity-45"
              >
                复制验证码
              </button>
              <button
                type="button"
                disabled={!devtunnelAuth.verificationUrl}
                onClick={() => {
                  if (devtunnelAuth.verificationUrl) void openUrl(devtunnelAuth.verificationUrl).catch(() => flash('无法打开浏览器'));
                }}
                className="flex-1 rounded-lg bg-white border border-[#93C5FD] px-2.5 py-1.5 text-xs font-medium text-[#1D4ED8] hover:bg-[#DBEAFE] cursor-pointer disabled:opacity-45"
              >
                打开登录页
              </button>
            </div>
          </div>
        )}

        {devtunnelAuth?.error && <div className="text-xs text-[#DC2626]">{devtunnelAuth.error}</div>}
        {tunnelState?.error && <div className="text-xs text-[#DC2626]">{tunnelState.error}</div>}

        {checking ? <span className="text-xs text-[#8C94A3]">正在检查隧道登录状态…</span> : !devtunnelAuth?.loggedIn && !isTunnelActive ? (
          <div className="flex gap-2">
            <button
              type="button"
              disabled={disabled && !isTunnelActive}
              onClick={() => void start('microsoft')}
              className="flex-1 rounded-xl bg-[#2563EB] px-3 py-2 text-xs font-medium text-white hover:bg-[#1D4ED8] cursor-pointer disabled:opacity-45"
            >
              微软登录开启
            </button>
            <button
              type="button"
              disabled={disabled && !isTunnelActive}
              onClick={() => void start('github')}
              className="flex-1 rounded-xl bg-[#1F2329] px-3 py-2 text-xs font-medium text-white hover:bg-[#333945] cursor-pointer disabled:opacity-45"
            >
              GitHub 登录开启
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={disabled && !isTunnelActive}
            onClick={() => void (isTunnelActive ? call('stop_tunnel', undefined, '已切回局域网模式') : start('microsoft'))}
            className={`w-full rounded-xl px-3 py-2 text-xs font-medium cursor-pointer disabled:opacity-45 ${
              isTunnelActive
                ? 'bg-[#F4F6F9] border border-[#E6E8EE] text-[#1F2329] hover:bg-[#EBEEF4]'
                : 'bg-[#2563EB] text-white hover:bg-[#1D4ED8]'
            }`}
          >
            {!snapshot?.devtunnelAvailable
              ? '未检测到内置 devtunnel.exe'
              : devtunnelAuth?.status === 'logging_in'
                ? '取消登录'
                : tunnelState?.mode === 'devtunnel' && tunnelState.status === 'starting'
                  ? '正在连接公网隧道...（点击取消）'
                  : tunnelState?.mode === 'devtunnel' && tunnelState.status === 'running'
                    ? '停止公网隧道（切回局域网）'
                    : '一键开启公网隧道'}
          </button>
        )}

        <button
          type="button"
          disabled={!snapshot}
          onClick={() => void call('rotate_pairing', undefined, '已刷新二维码并断开旧设备会话')}
          className="w-full rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-1.5 text-xs text-[#5C6472] hover:bg-[#F1F3F7] cursor-pointer disabled:opacity-45"
        >
          刷新码 / 踢设备
        </button>
      </div>
    </aside>
  );
}
