import { action } from '../api/client';
import { useGateway } from '../stores/gatewayStore';

export function PermissionTray() {
  const permissions = useGateway(s => s.snapshot?.agy.pendingPermissions);
  return <section className="perm-tray" aria-label="待审批操作">
    {permissions?.map(p => <div key={p.id} className="perm-card">
      <div className="perm-title">需要确认：{p.title}</div>
      {p.rawInput != null && <div className="perm-raw">
        {typeof p.rawInput === 'string' ? p.rawInput : JSON.stringify(p.rawInput, null, 2)}
      </div>}
      <div className="perm-actions">
        {p.options.map(opt => <button key={opt.optionId}
          className={/allow/i.test(opt.kind) ? 'primary' : /reject/i.test(opt.kind) ? 'danger' : ''}
          onClick={() => void action('/api/permissions/' + encodeURIComponent(p.id), { optionId: opt.optionId })}>
          {opt.name || opt.optionId}
        </button>)}
      </div>
    </div>)}
  </section>;
}
