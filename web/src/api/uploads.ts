import type { Attachment } from '../types/gateway';

export type UploadEvent =
  | { state: 'uploading'; progress: number }
  | { state: 'processing' }
  | { state: 'unauthorized' }
  | { state: 'aborted' }
  | { state: 'failed'; error: string }
  | { state: 'ready'; attachment: Attachment };

export function upload(xhr: XMLHttpRequest, file: File, sessionId: string, emit: (event: UploadEvent) => void) {
  let finished = false;
  const finish = (event: UploadEvent) => {
    if (finished) return;
    finished = true;
    emit(event);
  };
  try {
    xhr.open('POST', '/api/attachments/upload');
    xhr.responseType = 'json';
    xhr.timeout = 120000;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Upload-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Session-Id', sessionId);
    xhr.upload.onprogress = e => {
      if (finished || !e.lengthComputable || !e.total) return;
      if (e.loaded >= e.total) emit({ state: 'processing' });
      else emit({ state: 'uploading', progress: Math.min(99, Math.floor(e.loaded * 100 / e.total)) });
    };
    xhr.upload.onload = () => { if (!finished) emit({ state: 'processing' }); };
    xhr.onabort = () => finish({ state: 'aborted' });
    xhr.onerror = () => finish({ state: 'failed', error: '上传失败，请检查网络后重试' });
    xhr.ontimeout = () => finish({ state: 'failed', error: '上传超时，请重试' });
    xhr.onloadend = () => {
      if (finished) return;
      if (xhr.status === 401) return finish({ state: 'unauthorized' });
      const attachment = xhr.response?.attachment;
      if (xhr.status === 201 && typeof attachment?.id === 'string' && attachment.id.trim()) {
        finish({ state: 'ready', attachment });
      } else {
        const error = xhr.response?.error;
        finish({ state: 'failed', error: typeof error === 'string' ? error : '上传未获确认，请重试' });
      }
    };
    xhr.send(file);
  } catch {
    finish({ state: 'failed', error: '无法上传该文件，请重试' });
  }
}
