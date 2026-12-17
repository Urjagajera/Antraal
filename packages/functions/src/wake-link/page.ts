import { EXPECTED_WAKE_SECONDS } from '@antraal/core';

/**
 * The public wake page (CLAUDE.md §10.7, decision D3): plain HTML + a little JS, no login,
 * served by the wake-link Lambda. It polls `<this path>/status` and redirects when the app
 * answers. Without JavaScript it refreshes itself every 15 s (the link redirects once awake).
 */

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export type WakePageState =
  /** Wake started or running: show progress and poll. */
  | { kind: 'waking'; projectName: string; secondsLeft: number }
  /** Being put to sleep right now; the page waits, then reloads (which starts a wake). */
  | { kind: 'sleeping-in-progress'; projectName: string }
  /** Wake failed or the project is in an error state. */
  | { kind: 'error'; projectName: string; message: string }
  | { kind: 'not-found' };

const STYLE = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f3ec;color:#1d2626;
font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;padding:24px}
main{width:100%;max-width:440px;text-align:center}
.mark{width:44px;height:44px;margin:0 auto 28px}
h1{font-size:22px;font-weight:600;letter-spacing:-.01em;margin:0 0 8px}
p{margin:0;color:#667070;font-size:15px;line-height:1.55}
.bar{height:6px;border-radius:99px;background:#e3ddcf;overflow:hidden;margin:32px 0 12px}
.fill{height:100%;width:4%;background:#1f3a3d;border-radius:99px;transition:width 1s linear}
.meta{display:flex;justify-content:space-between;font-size:13px;color:#667070}
.err{margin-top:28px;padding:14px 16px;border:1px solid rgba(166,61,50,.3);background:#f8e5e1;color:#a63d32;border-radius:10px;font-size:14px;text-align:left}
.foot{margin-top:40px;font-size:12px;color:#8a9292}
.foot b{font-weight:600;color:#667070}
button{margin-top:16px;font:inherit;font-size:14px;padding:8px 16px;border-radius:8px;border:1px solid #e3ddcf;background:#fffdf8;cursor:pointer}
@media (prefers-reduced-motion:reduce){.fill{transition:none}}
`;

const MARK = `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#1f3a3d"/><path d="M9 22V10M23 22V10" stroke="#e9e4d8" stroke-width="3" stroke-linecap="round"/><circle cx="16" cy="16" r="2" fill="#d9a441"/></svg>`;

/** Polls the status endpoint; redirects only to http(s) URLs. */
function script(totalSeconds: number, secondsLeft: number): string {
  return `
(function(){
  var statusUrl = location.pathname.replace(/\\/+$/, '') + '/status';
  var total = ${totalSeconds}, left = ${secondsLeft}, start = Date.now();
  var fill = document.getElementById('fill'), msg = document.getElementById('msg'), eta = document.getElementById('eta');
  var errBox = document.getElementById('err'), reloads = 0;
  function show(){
    var done = Math.min(0.95, 1 - Math.max(0, left - (Date.now() - start) / 1000) / total);
    fill.style.width = Math.max(4, Math.round(done * 100)) + '%';
    var s = Math.max(0, Math.round(left - (Date.now() - start) / 1000));
    eta.textContent = s > 0 ? 'about ' + (s >= 60 ? Math.ceil(s / 60) + ' min' : s + ' s') + ' left' : 'almost there…';
  }
  function fail(text){ errBox.textContent = text; errBox.hidden = false; }
  function poll(){
    fetch(statusUrl, { cache: 'no-store' }).then(function(r){ return r.json(); }).then(function(d){
      if (d.status === 'awake' && d.appUrl && /^https?:\\/\\//.test(d.appUrl)) {
        fill.style.width = '100%'; msg.textContent = 'Ready. Taking you there…';
        location.replace(d.appUrl); return;
      }
      if (d.status === 'error') { fail(d.message || 'Something went wrong while waking up.'); return; }
      if (d.status === 'sleeping' && reloads < 3) { reloads++; location.reload(); return; }
      if (typeof d.estimatedSecondsLeft === 'number') { left = d.estimatedSecondsLeft; start = Date.now(); }
      if (d.message) msg.textContent = d.message;
      setTimeout(poll, 4000);
    }).catch(function(){ setTimeout(poll, 6000); });
  }
  setInterval(show, 1000); show(); setTimeout(poll, 2500);
})();`;
}

function shell(title: string, body: string, opts: { refresh?: boolean; script?: string } = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
${opts.refresh ? '<noscript><meta http-equiv="refresh" content="15"></noscript>' : ''}
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${MARK}
${body}
<p class="foot">This project rests between visits to save cost. Powered by <b>Antraal</b>.</p>
</main>
${opts.script ? `<script>${opts.script}</script>` : ''}
</body>
</html>`;
}

export function renderWakePage(state: WakePageState): string {
  switch (state.kind) {
    case 'waking': {
      const name = escapeHtml(state.projectName);
      return shell(
        `Waking up ${state.projectName}`,
        `<h1>Waking up ${name}…</h1>
<p id="msg">Starting the server again. You'll be taken to the app as soon as it answers.</p>
<div class="bar" role="progressbar" aria-label="Wake progress"><div class="fill" id="fill"></div></div>
<div class="meta"><span>Usually about ${Math.round(EXPECTED_WAKE_SECONDS / 60)} minutes</span><span id="eta" aria-live="polite"></span></div>
<div class="err" id="err" role="alert" hidden></div>`,
        { refresh: true, script: script(EXPECTED_WAKE_SECONDS, Math.max(5, state.secondsLeft)) },
      );
    }
    case 'sleeping-in-progress': {
      const name = escapeHtml(state.projectName);
      return shell(
        `${state.projectName} is going to sleep`,
        `<h1>${name} is going to sleep right now</h1>
<p id="msg">It will wake up again as soon as it has finished. This page keeps checking.</p>
<div class="bar" role="progressbar" aria-label="Progress"><div class="fill" id="fill"></div></div>
<div class="meta"><span>Please keep this page open</span><span id="eta" aria-live="polite"></span></div>
<div class="err" id="err" role="alert" hidden></div>`,
        { refresh: true, script: script(EXPECTED_WAKE_SECONDS, EXPECTED_WAKE_SECONDS) },
      );
    }
    case 'error': {
      const name = escapeHtml(state.projectName);
      return shell(
        `${state.projectName} could not wake up`,
        `<h1>${name} could not wake up</h1>
<p>Sorry, the app did not come back this time. The owner can see what went wrong in their Antraal dashboard.</p>
<div class="err" role="alert">${escapeHtml(state.message)}</div>
<button onclick="location.reload()">Try again</button>`,
      );
    }
    case 'not-found':
      return shell(
        'Project not found',
        `<h1>This link doesn't lead anywhere</h1>
<p>There is no project behind this wake link. Check the address, or ask the owner for a new link.</p>`,
      );
  }
}
