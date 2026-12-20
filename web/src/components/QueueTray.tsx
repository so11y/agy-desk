import { X } from 'lucide-react';
import { action } from '../api/client';
import { useGateway } from '../stores/gatewayStore';

export function QueueTray() {
  const queue = useGateway(s => s.snapshot?.agy.queuedPrompts);
  if (!queue?.length) return null;
  return <section className="queue-tray" aria-label="排队消息">
    <div className="queue-head">排队中 · {queue.length}</div>
    {queue.map(item => <div className="queue-row" key={item.id}>
      <span className="queue-text">
        {!!item.attachments?.length && '[' + item.attachments.length + ' 个附件] '}{item.text}
      </span>
      <button className="queue-remove" aria-label="取消排队" title="取消排队"
        onClick={() => void action('/api/chat/queue/remove', { id: item.id })}><X size={14} /></button>
    </div>)}
  </section>;
}
