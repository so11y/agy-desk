import { useState } from 'react';
import { Check, ChevronDown, Folder, GitBranch } from 'lucide-react';
import { action } from '../api/client';
import { useGateway } from '../stores/gatewayStore';
import { useUi } from '../stores/uiStore';
import { connected, workspaceLabel } from '../types/gateway';

export function WorkspaceBar() {
  const [customCwd, setCustomCwd] = useState('');
  const online = useGateway(s => s.online);
  const status = useGateway(s => s.snapshot?.agy.status);
  const cwd = useGateway(s => s.snapshot?.agy.cwd);
  const branch = useGateway(s => s.snapshot?.agy.branch);
  const projects = useGateway(s => s.snapshot?.agy.projects);
  const open = useUi(s => s.popover === 'workspace');
  const pinned = projects?.filter(p => p.pinned !== false) ?? [];
  const list = pinned.length ? pinned : (projects ?? []);
  const activeName = workspaceLabel(cwd, list) || '未选择工作区';
  const busy = status === 'busy' || status === 'connecting';
  const disabled = !online || busy;

  const selectWorkspace = (targetCwd: string) => {
    useUi.getState().togglePopover(null);
    if (connected(status)) {
      void action('/api/session/new', { cwd: targetCwd });
    } else {
      void action('/api/agents/agy/connect', { cwd: targetCwd });
    }
  };

  return <div className="composer-context-bar">
    <button type="button" className="workspace-trigger" data-popover
      aria-label="切换工作区" aria-haspopup="menu" aria-expanded={open}
      title={cwd || '选择工作区'} disabled={disabled}
      onClick={() => useUi.getState().togglePopover('workspace')}>
      <Folder size={13} />
      <span className="workspace-name">{activeName}</span>
      <span className="trigger-caret"><ChevronDown size={13} /></span>
    </button>
    {branch && <span className="workspace-branch" title={'Git 分支：' + branch}>
      <GitBranch size={13} />
      <span>{branch}</span>
    </span>}
    {open && <div className="workspace-menu" data-popover role="menu" aria-label="工作区列表">
      <div className="workspace-menu-head">工作区</div>
      <div className="workspace-menu-list">
        {list.length ? list.map(project => <button type="button" role="menuitem"
          key={project.cwd} className={'workspace-item' + (project.active ? ' active' : '')}
          title={project.cwd} disabled={disabled}
          onClick={() => selectWorkspace(project.cwd)}>
          <Folder size={14} className="workspace-item-icon" />
          <span className="workspace-item-main">
            <span className="workspace-item-name">{project.name}</span>
            <span className="workspace-item-path">{project.cwd}</span>
          </span>
          <span className="workspace-item-check">{project.active && <Check size={14} />}</span>
        </button>) : <div className="workspace-empty">暂无工作区目录</div>}
      </div>
      <form className="workspace-add" onSubmit={async event => {
        event.preventDefault();
        const trimmed = customCwd.trim();
        if (!trimmed) return;
        const ok = await action('/api/projects/add', { cwd: trimmed, switchNow: true });
        if (ok) {
          setCustomCwd('');
          useUi.getState().togglePopover(null);
        }
      }}>
        <input className="workspace-add-input" aria-label="添加其他目录"
          placeholder="添加其他目录路径..." value={customCwd}
          onChange={e => setCustomCwd(e.target.value)} />
        <button type="submit" className="workspace-add-btn" disabled={!online || !customCwd.trim()}>添加</button>
      </form>
    </div>}
  </div>;
}
