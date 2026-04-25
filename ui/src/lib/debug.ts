// Debug logging gate — on by default for localhost / 127.x, opt-in via
// ?debug=1 elsewhere, suppressible with ?debug=0.

const DEBUG: boolean = (() => {
  if (typeof window === 'undefined') return false;
  const flag = new URLSearchParams(window.location.search).get('debug');
  if (flag === '1') return true;
  if (flag === '0') return false;
  return ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);
})();

export function dlog(...args: unknown[]): void {
  if (DEBUG) console.log('[studio]', ...args);
}

export function isDebug(): boolean { return DEBUG; }
