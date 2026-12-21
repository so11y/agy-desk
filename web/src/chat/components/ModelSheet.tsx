import { ChevronDown } from 'lucide-react';
import { action } from '../api/client';
import { useGateway } from '../stores/gatewayStore';
import { useUi } from '../stores/uiStore';
import { connected, type ConfigOption } from '../types/gateway';
import { Sheet } from './Sheet';

function currentLabel(configs: ConfigOption[] = [], id: string) {
  const cfg = configs.find(c => c.id === id);
  return cfg?.options.find(o => o.value === cfg.currentValue)?.name || cfg?.currentValue;
}

export function ModelTrigger() {
  const configs = useGateway(s => s.snapshot?.agy.configOptions);
  const status = useGateway(s => s.snapshot?.agy.status);
  const online = useGateway(s => s.online);
  const available = connected(status) && configs?.some(c => c.id !== 'mode');
  return <button className="model-trigger" id="modelTrigger" aria-controls="sheetPanel"
    disabled={!online || !available || status === 'busy'} onClick={() => useUi.getState().showSheet('model')}>
    <img className="gemini-sparkle" src="/assets/gemini.svg" alt="" width="16" height="16" />
    <span className="model-name">{available ? currentLabel(configs, 'model') || 'Antigravity' : '未连接模型'}</span>
    <span className="model-sub">{available && currentLabel(configs, 'thought_level')}</span>
    <ChevronDown className="trigger-caret" size={13} />
  </button>;
}

const labels: Record<string, string> = { model: '选择模型', thought_level: '思考强度' };

export function ModelSheet() {
  const configs = useGateway(s => s.snapshot?.agy.configOptions);
  const sessionId = useGateway(s => s.snapshot?.agy.sessionId);
  const enabled = useGateway(s => s.online && s.snapshot?.agy.status === 'connected');
  const visible = configs?.filter(c => c.id !== 'mode');
  return <Sheet id="sheetPanel" title="模型设置">
    <div className="config-options">
      {!visible?.length && <div className="config-hint muted">连接 Antigravity 后可切换模型与思考强度</div>}
      {visible?.map(cfg => <div key={cfg.id}>
        <div className="cfg-group-title">{labels[cfg.id] || cfg.name || cfg.id}</div>
        <div className="cfg-chips">
          {cfg.options.map(opt => <button key={opt.value} disabled={!enabled || !sessionId}
            className={'cfg-chip' + (cfg.currentValue === opt.value ? ' selected' : '')}
            aria-pressed={cfg.currentValue === opt.value}
            onClick={() => void action('/api/session/config', { sessionId, configId: cfg.id, value: opt.value })}>
            {opt.name || opt.value}
          </button>)}
        </div>
      </div>)}
    </div>
  </Sheet>;
}
