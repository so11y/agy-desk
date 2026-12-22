import './pair.css';

const form = document.getElementById('pair-form') as HTMLFormElement | null;
const input = document.getElementById('token-input') as HTMLInputElement | null;
const errorEl = document.getElementById('pair-error') as HTMLDivElement | null;
const submitBtn = document.getElementById('pair-submit') as HTMLButtonElement | null;

function showError(message: string) {
  if (!errorEl) return;
  errorEl.textContent = message;
  errorEl.hidden = !message;
}

form?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = input?.value.trim() ?? '';
  if (!token) {
    showError('请输入配对码');
    input?.focus();
    return;
  }
  showError('');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = '验证中…';
  }
  try {
    const res = await fetch('/__agy_up/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (res.ok) {
      if (window.location.pathname === '/__agy_up/pair') {
        window.location.replace('/');
      } else {
        window.location.reload();
      }
      return;
    }
    let message = '配对码无效或已刷新';
    try {
      const data = await res.json();
      if (data && typeof data.error === 'string' && data.error) {
        message = data.error;
      }
    } catch {
      // ignore parse errors
    }
    showError(message);
  } catch {
    showError('网络错误，无法连接到电脑端 Agy Up');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '验证并进入工作台';
    }
  }
});
