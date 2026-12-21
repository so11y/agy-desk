import { useState } from 'react';
import { connected } from '../shared/types';
import type { PanelProps } from './DesktopApp';

function statusLabel(status: string): string {
  if (status === 'connected') return '已连接';
  if (status === 'connecting') return '连接中...';
  if (status === 'busy') return '远程执行中';
  if (status === 'error') return '连接异常';
  return '未连接';
}

export function AgentPanel({ snapshot, call }: PanelProps) {
  const [cwdDraft, setCwdDraft] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const agyState = snapshot?.agy;
  const isAgyConnected = connected(agyState?.status);
  const isAgyBusy = agyState?.status === 'busy';
  const cwd = cwdDraft ?? agyState?.cwd ?? '';

  async function changeConnection(command: 'connect_agy' | 'disconnect_agy' | 'new_session') {
    if (connecting || agyState?.status === 'connecting') return;
    setConnecting(true);
    const disconnect = command === 'disconnect_agy';
    const notice = disconnect ? '已断开 Antigravity' : command === 'new_session'
      ? '已切换目录并新建会话' : 'Antigravity 已启动，手机可直接扫码对话';
    const next = await call(command, disconnect ? undefined : { cwd: cwd.trim() || null }, notice);
    if (next && !disconnect) setCwdDraft(current => current === cwdDraft ? null : current);
    setConnecting(false);
  }

  return (
    <div className="flex-1 flex flex-col gap-4 min-w-0">
      <section className="rounded-2xl bg-white border border-[#E6E8EE] p-4 flex flex-col gap-3">
        <h2 className="text-xs font-semibold text-[#8C94A3] m-0">1. 启动本机智能体</h2>

        {/* Antigravity */}
        <div
          className={`rounded-xl p-3.5 flex flex-col gap-2.5 border ${
            isAgyConnected ? 'bg-[#F8FAFF] border-[#93C5FD]' : 'bg-[#F8F9FB] border-[#E6E8EE]'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-[#1F2329]">Antigravity</span>
            <span className={`text-xs ${isAgyConnected ? 'font-medium text-[#059669]' : 'text-[#8C94A3]'}`}>
              {statusLabel(agyState?.status ?? 'disconnected')}
            </span>
          </div>
          <div className="text-xs text-[#8C94A3] break-all font-mono">
            {snapshot?.agyPath || '未在 PATH 中检测到 agy.exe'}
          </div>
          <button
            type="button"
            disabled={!snapshot || connecting || (!isAgyConnected && !snapshot.agyPath) || agyState?.status === 'connecting'}
            onClick={() => void changeConnection(isAgyConnected ? 'disconnect_agy' : 'connect_agy')}
            className={`w-full rounded-xl px-4 py-2 text-sm font-medium transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
              isAgyConnected
                ? 'bg-[#F4F6F9] border border-[#E6E8EE] text-[#1F2329] hover:bg-[#EBEEF4]'
                : 'bg-[#2563EB] text-white hover:bg-[#1D4ED8]'
            }`}
          >
            {isAgyConnected
              ? '断开 Antigravity'
              : agyState?.status === 'connecting'
                ? '正在启动 Antigravity...'
                : '连接 Antigravity'}
          </button>
        </div>
      </section>

      {/* Working Directory */}
      <section className="rounded-2xl bg-white border border-[#E6E8EE] p-4 flex flex-col gap-2.5">
        <h2 className="text-xs font-semibold text-[#8C94A3] m-0">2. 工作目录</h2>
        <input
          value={cwd}
          onChange={e => setCwdDraft(e.target.value)}
          placeholder="输入项目或工作目录路径"
          className="w-full rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-2 text-xs font-mono text-[#1F2329] outline-none focus:border-[#2563EB]"
        />
        <button
          type="button"
          disabled={!snapshot || isAgyBusy || connecting || agyState?.status === 'connecting'}
          onClick={() => void changeConnection(isAgyConnected ? 'new_session' : 'connect_agy')}
          className="w-full rounded-xl bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-2 text-xs font-medium text-[#1F2329] hover:bg-[#EBEEF4] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
        >
          {isAgyConnected ? '切换目录并新建会话' : '以此目录连接 Antigravity'}
        </button>
      </section>

      {/* Pending Approvals */}
      {!!agyState?.pendingPermissions.length && (
        <div className="flex flex-col gap-2">
          {agyState.pendingPermissions.map(p => (
            <div key={p.id} className="rounded-2xl bg-[#FFFBEB] border border-[#FDE68A] p-4 flex flex-col gap-2">
              <div className="text-sm font-semibold text-[#B45309]">待审批操作：{p.title}</div>
              {p.rawInput != null && (
                <div className="text-xs text-[#78350F] font-mono break-all">
                  {p.rawInput}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                {p.options.map(opt => (
                  <button
                    key={opt.optionId}
                    type="button"
                    onClick={() => void call('resolve_permission', { id: p.id, optionId: opt.optionId })}
                    className="rounded-lg bg-[#1F2329] px-3 py-1.5 text-xs text-white hover:bg-[#333945] cursor-pointer"
                  >
                    {opt.name || opt.optionId}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
