import { PanelLeft, X } from 'lucide-react';
import { useGateway } from '../stores/gatewayStore';
import { sidebarExpanded, useUi } from '../stores/uiStore';
import { connected, workspaceLabel } from '../types/gateway';

function ErrorBanner() {
  const online = useGateway(s => s.online);
  const local = useGateway(s => s.localError);
  const remote = useGateway(s => s.snapshot?.agy.error);
  const message = local || (!online ? '与电脑端连接已断开，正在尝试重新连接…' : remote);
  return message ? <div id="errorBanner" className="error-banner" role="alert">
    <span>{message}</span>
    {local && <button className="mini-action" aria-label="关闭提示"
      onClick={() => useGateway.getState().setError('')}><X size={15} /></button>}
  </div> : null;
}

export function Topbar() {
  const expanded = useUi(sidebarExpanded);
  const open = useUi(s => s.popover === 'account');
  const online = useGateway(s => s.online);
  const account = useGateway(s => s.snapshot?.agy.account);
  const tier = useGateway(s => s.snapshot?.agy.tier?.name);
  const title = useGateway(s => s.snapshot?.agy.sessionTitle);
  const cwd = useGateway(s => s.snapshot?.agy.cwd);
  const projects = useGateway(s => s.snapshot?.agy.projects);
  const started = useGateway(s => (s.snapshot?.agy.messages.length ?? 0) > 0);
  const ready = useGateway(s => connected(s.snapshot?.agy.status));
  const workspace = ready && started ? workspaceLabel(cwd, projects) : '';
  const heading = ready ? title || '新对话' : 'Agy Desk';
  const shortTier = ['Ultra', 'Pro', 'Enterprise', 'Team', 'Free'].find(t => tier?.toLowerCase().includes(t.toLowerCase()));
  return <>
    <header className="topbar">
      <div className="topbar-left">
        <button id="menuBtn" className="icon-btn menu-btn" title={expanded ? '收起侧栏' : '展开侧栏'}
          aria-label="切换侧栏" aria-controls="sidebar" aria-expanded={expanded} onClick={() => {
            document.getElementById('promptInput')?.blur();
            useUi.getState().toggleSidebar();
          }}><PanelLeft size={19} /></button>
        <h1 className="chat-title" title={workspace ? `${workspace} / ${heading}` : heading}>
          {workspace && <>
            <span className="chat-title-workspace">{workspace}</span>
            <span className="chat-title-sep" aria-hidden="true">/</span>
          </>}
          <span className="chat-title-text">{heading}</span>
        </h1>
      </div>
      <button className={online ? 'pro-pill' : 'pro-pill offline'} data-popover
        title="账号与订阅信息" aria-controls="accountPopover" aria-expanded={open}
        onClick={() => useUi.getState().togglePopover('account')}>
        {!online ? '离线' : ready && tier ? shortTier || tier : '账号'}
      </button>
    </header>
    {open && <aside className="account-popover" id="accountPopover" data-popover>
      <div className="account-name">{account?.name || 'Antigravity'}</div>
      <div className="account-email">{account?.email || '未检测到本地登录邮箱'}</div>
      <div className="account-tags">
        {ready && tier && <span className="badge ok">{tier}</span>}
        <span className="badge">{!online ? '网关离线' : ready ? 'Antigravity 在线' : 'Antigravity 未连接'}</span>
      </div>
    </aside>}
    <ErrorBanner />
  </>;
}
