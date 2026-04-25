// Small string + value helpers shared by both admin pages.

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

export function arnEnc(a) {
  return encodeURIComponent(a);
}

// Short ARN suitable for a channel menu label (8…8 chars max).
export function arnTail(a) {
  if (!a) return '';
  const t = a.split('/').pop() || a;
  return t.length > 18 ? t.slice(0, 8) + '…' + t.slice(-8) : t;
}

export function shortArn(a) {
  return (a || '').split('/').pop() || '';
}

export function fmtBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / (1024 * 1024)).toFixed(1) + ' MB';
}

export async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch { return false; }
}
