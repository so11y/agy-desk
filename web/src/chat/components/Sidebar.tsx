import { useEffect, useState } from 'react';
import { Archive, ArchiveRestore, LoaderCircle, MoreVertical, Plus, Settings, Trash2 } from 'lucide-react';
import { action } from '../api/client';
import { formatShortAge } from '../lib/time';
import { useGateway } from '../stores/gatewayStore';
import { sidebarExpanded, useUi } from '../stores/uiStore';
import { connected, type Session } from '../types/gateway';

const statusText = { busy: '运行中', connected: '已连接', connecting: '连接中', error: '异常', disconnected: '未连接' };

interface SessionMenuState {
  id: string;
  up: boolean;
}

async function navigate(path: string, body: object) {
  if (!await action(path, body)) return false;
  useUi.getState().closeDrawer();
  return true;
}

function SessionRow({
  session,
  archived = false,
  menu,
  onOpenMenu,
}: {
  session: Session;
  archived?: boolean;
  menu: SessionMenuState | null;
  onOpenMenu: (state: SessionMenuState | null) => void;
}) {
  const online = useGateway(s => s.online);
  const status = useGateway(s => s.snapshot?.agy.status);
  const current = useGateway(s => s.snapshot?.agy.sessionId === session.sessionId);
  const running = current && status === 'busy';
  const { sessionId, cwd, title } = session;
  const menuOpen = menu?.id === sessionId;
  const label = archived ? '取消归档' : '归档会话';
  return <div className={'session-row' + (current ? ' active' : '') + (menuOpen ? ' menu-open' : '')}>
    <button className="session-item" title={cwd || title || sessionId} disabled={!online || !connected(status) || (status === 'busy' && !current)}
      onClick={() => current ? useUi.getState().closeDrawer() : void navigate('/api/session/load', { sessionId, cwd, title })}>
      <span className="session-main">
        {running && <span className="session-spinner" title="执行中"><LoaderCircle size={13} /></span>}
        <span className="session-title">{title || sessionId}</span>
      </span>
      <span className="session-time">{formatShortAge(session.updatedAt)}</span>
    </button>
    {!running && <div className="session-actions">
      <button className="session-action-btn" title={label} aria-label={label} disabled={!online}
        onClick={() => void action('/api/session/archive', { sessionId, archived: !archived })}>
        {archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
      </button>
      <button className="session-action-btn" title="更多操作" aria-label="更多操作"
        aria-haspopup="menu" aria-expanded={menuOpen} disabled={!online}
        onClick={e => {
          e.stopPropagation();
          if (menuOpen) {
            onOpenMenu(null);
            return;
          }
          const rect = e.currentTarget.getBoundingClientRect();
          const bottom = e.currentTarget.closest('.project-history')!.getBoundingClientRect().bottom;
          onOpenMenu({ id: sessionId, up: rect.bottom + 110 > bottom });
        }}>
        <MoreVertical size={14} />
      </button>
    </div>}
    {menuOpen && <div className={'session-menu' + (menu.up ? ' up' : '')} role="menu" onClick={e => e.stopPropagation()}>
      <button type="button" role="menuitem" className="session-menu-item"
        onClick={() => {
          onOpenMenu(null);
          void action('/api/session/archive', { sessionId, archived: !archived });
        }}>
        {archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
        <span>{archived ? '取消归档' : '归档'}</span>
      </button>
      <div className="session-menu-sep" />
      <button type="button" role="menuitem" className="session-menu-item danger"
        onClick={() => {
          onOpenMenu(null);
          if (window.confirm(`确定彻底删除「${title || sessionId}」？删除后无法恢复。`)) {
            void action('/api/session/delete', { sessionId });
          }
        }}>
        <Trash2 size={14} />
        <span>删除</span>
      </button>
    </div>}
  </div>;
}

export function Sidebar() {
  const [menu, setMenu] = useState<SessionMenuState | null>(null);
  const [, setTime] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setTime(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
    };
  }, [menu]);
  const expanded = useUi(sidebarExpanded);
  const open = useUi(s => s.drawerOpen);
  const online = useGateway(s => s.online);
  const status = useGateway(s => s.snapshot?.agy.status || 'disconnected');
  const currentCwd = useGateway(s => s.snapshot?.agy.cwd || '');
  const currentSessionId = useGateway(s => s.snapshot?.agy.sessionId);
  const projects = useGateway(s => s.snapshot?.agy.projects);
  const archived = useGateway(s => s.snapshot?.agy.archivedSessions);
  const sessions: Session[] = [];
  const seen = new Set<string>();
  for (const project of projects ?? []) {
    for (const session of project.sessions) {
      if (seen.has(session.sessionId)) continue;
      seen.add(session.sessionId);
      sessions.push(session);
    }
  }
  sessions.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const running = status === 'busy' && currentSessionId
    ? sessions.filter(s => s.sessionId === currentSessionId)
    : [];
  const idle = status === 'busy' && currentSessionId
    ? sessions.filter(s => s.sessionId !== currentSessionId)
    : sessions;
  return <aside id="sidebar" className={'sidebar' + (open ? ' open' : '')} inert={!expanded}>
    <div className="sidebar-top">
      <button type="button" className="new-chat-btn" disabled={!online || status !== 'connected'}
        onClick={() => void navigate('/api/session/new', { cwd: currentCwd })}>
        <Plus size={15} />
        <span>新对话</span>
      </button>
    </div>
    <nav className="project-history" aria-label="对话列表" onScroll={() => { if (menu) setMenu(null); }}>
      <div className="session-groups">
        {!!running.length && <section className="session-group" aria-label="Running">
          <div className="sidebar-group-label">Running</div>
          {running.map(s => <SessionRow session={s} key={s.sessionId} menu={menu} onOpenMenu={setMenu} />)}
        </section>}
        <section className="session-group" aria-label="Idle">
          <div className="sidebar-group-label">Idle</div>
          {idle.length ? idle.map(s => <SessionRow session={s} key={s.sessionId}
            menu={menu} onOpenMenu={setMenu} />)
            : <div className="session-hint muted">暂无历史对话</div>}
        </section>
        {!!archived?.length && <details className="archived-section">
          <summary className="archived-summary">已归档 ({archived.length})</summary>
          <div className="archived-list">{archived.map(s => <SessionRow key={s.sessionId} session={s} archived
            menu={menu} onOpenMenu={setMenu} />)}</div>
        </details>}
      </div>
    </nav>
    <footer className="sidebar-footer">
      <button className="sidebar-settings-btn" id="settingsTrigger" aria-controls="settingsPanel"
        onClick={() => useUi.getState().showSheet('settings')}>
        <span className="sidebar-settings-left"><Settings size={16} />设置</span>
        <span className="sidebar-acp-status">
          <span className={'status-dot ' + (status === 'connected' ? 'online' : status)} />
          {online ? statusText[status] : '网关离线'}
        </span>
      </button>
    </footer>
  </aside>;
}
