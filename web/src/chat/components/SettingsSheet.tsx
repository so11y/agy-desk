import { useState } from 'react';
import { action } from '../api/client';
import { useGateway } from '../stores/gatewayStore';
import { connected } from '../types/gateway';
import { Sheet } from './Sheet';

const descriptions = {
  busy: '已连接 · 正在生成回复，断开将中止当前任务',
  connected: '已连接 · 可随时断开释放本机 ACP 进程',
  connecting: '正在建立本机 ACP 连接…',
  error: '连接异常 · 点击重新连接 Antigravity',
  disconnected: '未连接 · 点击启动并连接本机 Antigravity',
};

export function SettingsSheet() {
  const online = useGateway(s => s.online && !!s.snapshot);
  const status = useGateway(s => s.snapshot?.agy.status || 'disconnected');
  const turbo = useGateway(s => s.snapshot?.agy.defaultApprovalPolicy === 'turbo');
  const [changing, setChanging] = useState(false);
  const [desired, setDesired] = useState<boolean | null>(null);
  const ready = connected(status);
  const connecting = status === 'connecting';
  return <Sheet id="settingsPanel" title="设置">
    <div className="settings-list">
      <div className="setting-row">
        <div className="setting-info">
          <div className="setting-title">Antigravity</div>
          <div className="setting-desc">{online ? descriptions[status] : '当前与电脑端网关断开，恢复后可操作'}</div>
        </div>
        <button id="settingsAcpBtn" className={'setting-action-btn ' + (ready ? 'disconnect' : 'connect')}
          disabled={!online || changing || connecting} onClick={async () => {
            setChanging(true);
            await action('/api/agents/agy/' + (ready ? 'disconnect' : 'connect'));
            setChanging(false);
          }}>
          {changing || connecting ? (ready ? '断开中…' : '连接中…') : ready ? '断开连接' : '连接'}
        </button>
      </div>
      <label className="setting-row setting-toggle-row" htmlFor="defaultTurboToggle">
        <span className="setting-info">
          <span className="setting-title">新会话默认开启 Turbo</span>
          <span className="setting-desc block">新建或载入会话时自动放行单次权限审批。当前会话可在输入框单独切换。</span>
        </span>
        <span className="switch">
          <input id="defaultTurboToggle" type="checkbox" role="switch" aria-label="新会话默认开启 Turbo"
            disabled={!online || desired !== null} checked={desired ?? turbo} onChange={async e => {
              const checked = e.target.checked;
              setDesired(checked);
              await action('/api/settings', { defaultApprovalPolicy: checked ? 'turbo' : 'ask' });
              setDesired(null);
            }} />
          <span className="switch-track" />
        </span>
      </label>
    </div>
  </Sheet>;
}
