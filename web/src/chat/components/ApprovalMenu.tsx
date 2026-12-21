import { Check, ChevronDown, ShieldCheck, Shield } from 'lucide-react';
import { action } from '../api/client';
import { useGateway } from '../stores/gatewayStore';
import { useUi } from '../stores/uiStore';

const options = [
  { policy: 'ask', title: '逐次审批', detail: '执行命令或敏感操作前弹窗确认' },
  { policy: 'turbo', title: 'Turbo（全自动）', detail: '当前会话自动放行单次权限审批' },
];

export function ApprovalMenu() {
  const enabled = useGateway(s => s.online && !!s.snapshot?.agy.sessionId);
  const selected = useGateway(s => s.snapshot?.agy.approvalPolicy || 'ask');
  const open = useUi(s => s.popover === 'approval');
  const turbo = selected === 'turbo';
  return <>
    <button className="approval-trigger" id="approvalTrigger" data-popover disabled={!enabled}
      title="工具与命令授权策略" aria-controls="approvalPopover" aria-expanded={open}
      onClick={() => useUi.getState().togglePopover('approval')}>
      {turbo ? <ShieldCheck size={15} /> : <Shield size={15} />}
      {turbo ? 'Turbo' : '审批'}<ChevronDown className="trigger-caret" size={13} />
    </button>
    {open && <div className="approval-popover" id="approvalPopover" data-popover>
      {options.map(({ policy, title, detail }) => <button key={policy}
        className={'approval-option' + (selected === policy ? ' active' : '')}
        disabled={!enabled} aria-pressed={selected === policy} onClick={() => {
          useUi.getState().togglePopover(null);
          void action('/api/session/approval-policy', { policy });
        }}>
        <span><span className="approval-opt-title">{title}</span><span className="approval-opt-desc">{detail}</span></span>
        <Check className="approval-check" size={15} />
      </button>)}
    </div>}
  </>;
}
