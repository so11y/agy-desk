import { useState } from 'react';
import { api } from '../api/client';
import { useGateway } from '../stores/gatewayStore';

export function AuthOverlay() {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [pairing, setPairing] = useState(false);
  return <div className="auth-overlay show">
    <form className="auth-box" role="dialog" aria-label="配对验证" aria-modal="true" onSubmit={async e => {
      e.preventDefault();
      if (!token.trim() || pairing) return;
      setPairing(true);
      setError('');
      try {
        if (await api('/api/auth/pair', { token: token.trim() })) useGateway.getState().paired();
      } catch (err) {
        setError(err instanceof Error ? err.message : '配对失败');
      } finally { setPairing(false); }
    }}>
      <h2>需要配对验证</h2>
      <p>请扫描电脑端 Agy Desk 二维码打开，或在下方粘贴配对码。</p>
      <input className="field-input" value={token} onChange={e => setToken(e.target.value)}
        aria-label="配对码" placeholder="粘贴 token 配对码" autoComplete="off" />
      {error && <div className="inline-error" role="alert">{error}</div>}
      <button className="primary" disabled={pairing}>验证并进入</button>
    </form>
  </div>;
}
