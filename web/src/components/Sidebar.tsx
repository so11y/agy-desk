import { useEffect, useState } from 'react';
import { Archive, ArchiveRestore, Folder, LoaderCircle, Plus, Settings } from 'lucide-react';
import { action } from '../api/client';
import { formatShortAge } from '../lib/time';
import { useGateway } from '../stores/gatewayStore';
import { sidebarExpanded, useUi } from '../stores/uiStore';
import { connected, type Session } from '../types/gateway';

const statusText = { busy: '运行中', connected: '已连接', connecting: '连接中', error: '异常', disconnected: '未连接' };

async function navigate(path: string, body: object) {
  if (!await action(path, body)) return false;
  useUi.getState().closeDrawer();
  return true;
}

function SessionRow({ session, archived = false }: { session: Session; archived?: boolean }) {
  const online = useGateway(s => s.online);
  const status = useGateway(s => s.snapshot?.agy.status);
  const current = useGateway(s => s.snapshot?.agy.sessionId === session.sessionId);
  const running = current && status === 'busy';
  const { sessionId, cwd, title } = session;
  const label = archived ? '取消归档' : '归档会话';
  return <div className={'session-row' + (current ? ' active' : '')}>
    <button className="session-item" disabled={!online || !connected(status) || (status === 'busy' && !current)}
      onClick={() => current ? useUi.getState().closeDrawer() : void navigate('/api/session/load', { sessionId, cwd, title })}>
      <span className="session-main">
        {running && <span className="session-spinner" title="执行中"><LoaderCircle size={13} /></span>}
        <span className="session-title">{title || sessionId}</span>
      </span>
      <span className="session-time">{formatShortAge(session.updatedAt)}</span>
    </button>
    {!running && <button className="session-action-btn" title={label} aria-label={label} disabled={!online}
      onClick={() => void action('/api/session/archive', { sessionId, archived: !archived })}>
      {archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
    </button>}
  </div>;
}

export function Sidebar() {
  const [cwd, setCwd] = useState('');
  const [, setTime] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setTime(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const expanded = useUi(sidebarExpanded);
  const open = useUi(s => s.drawerOpen);
  const online = useGateway(s => s.online);
  const status = useGateway(s => s.snapshot?.agy.status || 'disconnected');
  const projects = useGateway(s => s.snapshot?.agy.projects);
  const archived = useGateway(s => s.snapshot?.agy.archivedSessions);
  return <aside id="sidebar" className={'sidebar' + (open ? ' open' : '')} inert={!expanded}>
    <section>
      <label className="section-title" htmlFor="cwdInput">添加项目目录</label>
      <form className="project-input" onSubmit={async event => {
        event.preventDefault();
        if (cwd.trim() && await navigate('/api/projects/add', { cwd: cwd.trim(), switchNow: true })) setCwd('');
      }}>
        <input className="field-input" id="cwdInput" placeholder="输入项目路径" value={cwd} onChange={e => setCwd(e.target.value)} />
        <button disabled={!online}>添加</button>
      </form>
    </section>
    <nav className="project-history" aria-label="项目与历史对话">
      <h2 className="section-title">项目与历史对话</h2>
      <div className="project-tree">
        {!projects?.length && !archived?.length && <div className="project-hint muted">暂无项目目录</div>}
        {projects?.map(project => <div className="project-group" key={project.cwd}>
          <div className={'project-header' + (project.active ? ' active' : '')} title={project.cwd}>
            <div className="project-name"><Folder size={15} />{project.name}</div>
            <button className="project-add-btn" title={'在 ' + project.name + ' 新建对话'}
              disabled={!online || status !== 'connected'} aria-label={'在 ' + project.name + ' 新建对话'}
              onClick={() => void navigate('/api/session/new', { cwd: project.cwd })}><Plus size={16} /></button>
          </div>
          {project.sessions.length ? project.sessions.map(s => <SessionRow session={s} key={s.sessionId} />)
            : <div className="session-hint muted">暂无历史对话</div>}
        </div>)}
        {!!archived?.length && <details className="archived-section">
          <summary className="archived-summary">已归档 ({archived.length})</summary>
          <div className="archived-list">{archived.map(s => <SessionRow key={s.sessionId} session={s} archived />)}</div>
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
