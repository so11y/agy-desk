import { marked, Renderer, type Tokens } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import type { TextBlock } from '../types/gateway';

function escapeHtml(s: string) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fileReference(href: string, label?: string) {
  let path = href.replace(/^file:\/\//i, '').replace(/^\/(?=[a-z]:)/i, '');
  try { path = decodeURIComponent(path); } catch { /* Keep malformed escapes readable. */ }
  const name = label || escapeHtml(path.split(/[\\/]/).filter(Boolean).pop() || '文件');
  return '<span class="md-file-ref" title="' + escapeHtml(path) + '">' + name + '</span>';
}

class MessageRenderer extends Renderer {
  // Only the renderer can introduce controls, links and CSS classes.
  html() { return ''; }
  image({ text }: Tokens.Image) { return escapeHtml(text); }

  // GFM does not autolink bare file URLs. Leave code spans and fences untouched.
  text(token: Tokens.Text | Tokens.Escape) {
    if (token.type === 'escape' || token.tokens || token.escaped || !/file:\/\//i.test(token.text)) return super.text(token);
    const parts = token.text.split(/(\bfile:\/\/[^\s<>"'，。；、）)\]]+)/i);
    return parts.map((part, i) => i % 2 ? fileReference(part) : super.text({ type: 'text', raw: part, text: part })).join('');
  }

  link({ href, text, tokens }: Tokens.Link) {
    if (/^file:\/\//i.test(href)) {
      return fileReference(href, /^file:\/\//i.test(text) ? '' : this.parser.parseInline(tokens));
    }
    const label = this.parser.parseInline(tokens);
    if (/^https?:\/\//i.test(href)) {
      return '<a class="md-link" href="' + escapeHtml(href) +
        '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
    }
    return label;
  }

  code({ text, lang }: Tokens.Code) {
    const language = lang?.trim().split(/\s+/, 1)[0];
    const code = language && hljs.getLanguage(language)
      ? hljs.highlight(text, { language }).value
      : escapeHtml(text);
    return '<div class="md-code-wrap"><div class="md-code-bar">' +
      '<span class="md-code-lang">' + escapeHtml(language || 'code') + '</span>' +
      '<button type="button" class="md-code-copy">复制</button></div>' +
      '<pre><code class="hljs">' + code + '</code></pre></div>';
  }

  table(token: Tokens.Table) {
    return '<div class="md-table-wrap">' + super.table(token) + '</div>';
  }
}

const options = { async: false as const, gfm: true, breaks: true, renderer: new MessageRenderer() };
const sanitizeOptions = {
  ALLOWED_TAGS: [
    'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'del',
    'blockquote', 'ol', 'ul', 'li', 'input', 'a', 'span', 'div', 'button', 'pre', 'code',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
  ],
  ALLOWED_ATTR: [
    'class', 'title', 'href', 'target', 'rel', 'type', 'aria-label',
    'align', 'start', 'checked', 'disabled',
  ],
  ALLOW_DATA_ATTR: false,
};

export function renderMarkdown(text: string) {
  return DOMPurify.sanitize(marked.parse(String(text ?? ''), options), sanitizeOptions);
}

const completed = new WeakMap<TextBlock, string>();

export function completedMarkdown(block: TextBlock) {
  let html = completed.get(block);
  if (html === undefined) {
    html = renderMarkdown(block.text);
    completed.set(block, html);
  }
  return html;
}
