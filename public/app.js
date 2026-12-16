import { mountField } from './scene.js';

const $ = (s) => document.querySelector(s);
const api = (p, o) => fetch(p, o).then((r) => (r.ok ? r.json() : r.json().then((e) => Promise.reject(e))));
const fmt = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

// Viewport-bound hook: fire cb(index) when a section crosses the viewport midline.
function useSectionScene(cb) {
  const io = new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && cb(Number(e.target.dataset.scene))), { rootMargin: '-45% 0px -45% 0px' });
  document.querySelectorAll('[data-scene]').forEach((s) => io.observe(s));
}
// Glass tilt + specular follow, rAF-coalesced.
function useTilt(sel) {
  let pend = null;
  addEventListener('pointermove', (e) => { pend = e; }, { passive: true });
  (function f() {
    if (pend) { for (const el of document.querySelectorAll(sel)) { const r = el.getBoundingClientRect(); const x = (pend.clientX - r.left) / r.width, y = (pend.clientY - r.top) / r.height;
      if (x > -0.2 && x < 1.2 && y > -0.2 && y < 1.2) { el.style.setProperty('--mx', `${x * 100}%`); el.style.setProperty('--my', `${y * 100}%`); el.style.setProperty('--rx', `${(x - 0.5) * 4}deg`); el.style.setProperty('--ry', `${(0.5 - y) * 4}deg`); }
      else { el.style.setProperty('--rx', '0deg'); el.style.setProperty('--ry', '0deg'); } } pend = null; }
    requestAnimationFrame(f);
  })();
}
// Count-up with ease-out cubic.
function countTo(el, v) { const t0 = performance.now(); const f = (t) => { const k = Math.min(1, (t - t0) / 1200); el.textContent = fmt.format(Math.round(v * (1 - (1 - k) ** 3))); if (k < 1) requestAnimationFrame(f); }; requestAnimationFrame(f); }
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const debounce = (fn, ms) => { let h; return (...a) => { clearTimeout(h); h = setTimeout(() => fn(...a), ms); }; };

try { const field = mountField($('#field')); useSectionScene((i) => field.morph(i)); } catch (e) { console.warn('WebGL unavailable', e); }
useTilt('.g');

async function stats() {
  const s = await api('/v1/stats');
  countTo($('#s-experts'), s.experts.active ?? 0); countTo($('#s-subs'), s.submissions); countTo($('#s-rows'), s.datasets.rows);
  const order = ['sourced', 'interviewing', 'review', 'qualified', 'hired', 'rejected'], max = Math.max(1, ...Object.values(s.funnel));
  $('#funnel').innerHTML = order.filter((k) => s.funnel[k] != null).map((k, i) => `<div><span>${k}</span><i style="width:${(100 * s.funnel[k]) / max}%;animation-delay:${i * 90}ms"></i><b>${s.funnel[k]}</b></div>`).join('') || '<p class="dim">no requisitions yet — run <code>npm run seed</code></p>';
  const items = [`talent graph ${fmt.format(s.talent)}`, `tasks ${fmt.format(s.tasks.n)}`, `completed ${fmt.format(s.tasks.done ?? 0)}`, `datasets ${s.datasets.n}`, `publications ${s.publications}`, 'consensus: dawid–skene em', 'trust: beta posterior', 'koni: human-reviewed rejections'];
  $('#ticker').textContent = Array(4).fill(items.join('  ◆  ')).join('  ◆  ');
  $('#ticker').animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-50%)' }], { duration: 60000, iterations: Infinity });
}

async function pubs() {
  const { data } = await api('/v1/lab/publications');
  $('#pubs').innerHTML = data.map((p) => `<button class="g" data-slug="${esc(p.slug)}"><span class="area">${esc(p.area)}</span><h4>${esc(p.title)}</h4><p class="dim">${esc(p.abstract)}</p></button>`).join('');
  $('#pubs').onclick = async (e) => {
    const b = e.target.closest('[data-slug]'); if (!b) return;
    const p = await api(`/v1/lab/publications/${b.dataset.slug}`);
    const art = $('#pub article'); art.replaceChildren();
    const h = document.createElement('h2'); h.textContent = p.title;
    const body = document.createElement('div'); body.className = 'body'; body.textContent = p.body;
    const pre = document.createElement('pre'); pre.textContent = JSON.stringify(p.results, null, 2);
    art.append(h, body, pre); $('#pub').showModal();
  };
}

const wer = debounce(async () => {
  try {
    const r = await api('/v1/lab/eval/asr', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pairs: [{ ref: $('#ref').value, hyp: $('#hyp').value }] }) });
    $('#wer').innerHTML = `<b>${(r.wer * 100).toFixed(1)}%</b> WER · CER ${(r.cer * 100).toFixed(1)}% · S${r.breakdown.substitutions} D${r.breakdown.deletions} I${r.breakdown.insertions} / N${r.breakdown.ref_words}`;
  } catch (e) { $('#wer').textContent = e.error?.message ?? 'error'; }
}, 250);
$('#ref').oninput = $('#hyp').oninput = wer;

async function routes() {
  const spec = await api('/openapi.json');
  const lines = Object.entries(spec.paths).flatMap(([p, ops]) => Object.entries(ops).map(([m, o]) => `<span class="m">${m.toUpperCase().padEnd(5)}</span>${p}  <span class="t">${o.security ? o.security[0].bearer[0] : 'public'}</span>`));
  $('#routes').innerHTML = lines.join('\n');
}

Promise.allSettled([stats(), pubs(), routes()]).then(() => wer());
setInterval(() => document.visibilityState === 'visible' && stats().catch(() => ($('#pulse').textContent = '○ offline')), 15000);
