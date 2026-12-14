import { PopFill } from './popfill.js';
import { InputRouter } from './input.js';
import { SHAPES, drawShapeIcon } from './shapes.js';
import { PALETTES } from './palette.js';
import { connectRelay, roomCode, controllerUrl, countRole } from './relay.js';
import qrcode from './vendor/qrcode.js';

const canvas = document.getElementById('view');
const params = new URLSearchParams(location.search);

let pf;
try {
  pf = await PopFill.create(canvas, {
    capacity: Number(params.get('capacity')) || 8000,
    palette: params.get('palette') || 'blossom',
    shapes: params.get('shapes')?.split(',') ?? null,
    offscreen: params.has('offscreen'),
    params: params.has('ss') ? { renderScale: Number(params.get('ss')) } : {},
  });
} catch (err) {
  document.getElementById('fallback').hidden = false;
  document.getElementById('fallback-msg').textContent = err.message;
  throw err;
}

// ---------------- actions ----------------
// Everything the UI, keyboard and gamepad can do goes through these names.

const input = new InputRouter();
let demoGen = 0;

input
  .define('burst', (a) => pf.burst(a), { label: 'Burst' })
  .define('bloom', (a) => pf.bloom(a), { label: 'Bloom' })
  .define('fill', (a) => pf.fill(a), { label: 'Fill' })
  .define('shake', (a) => pf.shake(a.strength), { label: 'Shake' })
  .define('clear', () => { demoGen++; pf.clear(); }, { label: 'Clear' })
  .define('demo', () => runDemo(), { label: 'Replay' })
  .define('toggleShape', ({ id }) => {
    const on = new Set(pf.activeShapes.map((i) => SHAPES[i].id));
    on.has(id) ? on.delete(id) : on.add(id);
    if (on.size) pf.setShapes([...on]);
  })
  .define('setShapes', ({ ids }) => pf.setShapes(ids))
  .define('palette', ({ id }) => pf.setPalette(id))
  .define('set', (a) => pf.set(a))
  .define('throw', (a) => pf.throwIn(a), { label: 'Throw' })
  .define('phone', () => togglePhone(), { label: 'Phone' });

input
  .bindKey('Space', 'burst')
  .bindKey('KeyB', 'bloom')
  .bindKey('KeyF', 'fill')
  .bindKey('KeyS', 'shake')
  .bindKey('KeyC', 'clear')
  .bindKey('KeyR', 'demo')
  .bindKey('KeyP', 'phone');
SHAPES.forEach((s, i) => input.bindKey(`Digit${i + 1}`, 'toggleShape', { id: s.id }));

// Standard gamepad: A burst, B shake, X fill, Y bloom, Back clear, Start replay.
input.bindPad(0, 'burst').bindPad(1, 'shake').bindPad(2, 'fill').bindPad(3, 'bloom').bindPad(8, 'clear').bindPad(9, 'demo');
input.attach();

/** The reference clip as a sequence: a floaty bloom that grows, then gravity and a fill until packed. */
function runDemo() {
  const gen = ++demoGen;
  const live = (fn) => () => gen === demoGen && fn();
  pf.clear({ stagger: 0.3 });
  pf.after(0.5, live(() => {
    pf.set({ gravity: 1.5, cohesion: 0.08 });
    pf.bloom({ at: [0, 2.2, 0], count: Math.round(pf.fillTarget() * 0.55), duration: 4.2 });
  }));
  pf.after(4.2, live(() => pf.set({ gravity: 14, cohesion: 0.04 })));
  pf.after(4.4, live(() => pf.fill({ duration: 4.5 })));
}

// ---------------- throw from a phone ----------------
// The screen joins a room named by a short code; the phone opens the same page
// with #throw-<code> (from the QR) and sends 'throw' moments. They go through the
// input router like any other button.
const code = roomCode();
const relay = connectRelay(code, 'screen');
const sanitizeThrow = (d) => ({
  shapes: (Array.isArray(d?.shapes) ? d.shapes : [d?.shape]).filter((id) => SHAPES.some((s) => s.id === id)).slice(0, SHAPES.length),
  count: Number.isFinite(d?.count) ? Math.max(1, Math.min(40, Math.round(d.count))) : 1,
  x: Number.isFinite(d?.x) ? Math.min(1, Math.max(0, d.x)) : 0.5,
  vx: Number.isFinite(d?.vx) ? Math.max(-4, Math.min(4, d.vx)) : 0,
  vy: Number.isFinite(d?.vy) ? Math.max(0, Math.min(8, d.vy)) : 3,
  coat: typeof d?.coat === 'boolean' ? d.coat : null,
});
relay.on('throw', (d) => input.trigger('throw', sanitizeThrow(d), 'phone'));

const qrBox = document.getElementById('qr');
let phones = 0;
function renderQr() {
  const url = controllerUrl(code);
  const q = qrcode(0, 'M');
  q.addData(url);
  q.make();
  document.getElementById('qr-code').innerHTML = q.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
  document.getElementById('qr-url').textContent = url;
  updatePhoneStatus();
}
function updatePhoneStatus() {
  const el = document.getElementById('qr-status');
  if (relay.kind === 'room') el.textContent = phones ? `${phones} phone${phones > 1 ? 's' : ''} connected` : 'Waiting for a phone…';
  else el.textContent = 'Open this page in Claude to connect a phone. Here it only reaches other tabs in this browser.';
}
relay.onKind = updatePhoneStatus;
relay.onPeers((peers) => { phones = countRole(peers, 'phone'); updatePhoneStatus(); });
function togglePhone(show = qrBox.hidden) {
  qrBox.hidden = !show;
  if (show) renderQr();
}
document.getElementById('qr-close').onclick = () => togglePhone(false);

canvas.addEventListener('pointerdown', (e) => {
  input.trigger('burst', { at: pf.screenToWorld(e.clientX, e.clientY), count: 28 }, 'pointer');
});

// ---------------- UI ----------------

const chips = document.getElementById('shapes');
const chipEls = new Map();
SHAPES.forEach((s, i) => {
  const b = document.createElement('button');
  b.className = 'chip';
  b.title = `${s.label} (key ${i + 1})`;
  const c = document.createElement('canvas');
  c.width = c.height = 56;
  const g = c.getContext('2d', { willReadFrequently: true });
  const colours = ['#f3a9c6', '#ec6fa3', '#a6cf4c', '#f6823a', '#ef4a2c', '#c2b0ea', '#f5d3e1'];
  drawShapeIcon(g, s, 28, 28, 22, colours[i % colours.length], '#f5891f');
  const label = document.createElement('span');
  label.textContent = s.label;
  b.append(c, label);
  b.onclick = () => input.trigger('toggleShape', { id: s.id }, 'ui');
  chips.append(b);
  chipEls.set(s.id, b);
});

document.querySelectorAll('[data-action]').forEach((el) => {
  el.addEventListener('click', () => input.trigger(el.dataset.action, {}, 'ui'));
});

const pal = document.getElementById('palette');
for (const [id, p] of Object.entries(PALETTES)) pal.append(new Option(p.label, id));
pal.onchange = () => input.trigger('palette', { id: pal.value }, 'ui');

const sliders = [
  ['gravity', 0, 30, 0.5],
  ['size', 0.15, 0.6, 0.01],
  ['popDuration', 0.15, 1.2, 0.01],
  ['faceCamera', 0, 2, 0.05],
  ['cohesion', 0, 0.3, 0.01],
  ['coat', 0, 1, 0.05, 'clear coat'],
  ['envIntensity', 0, 3, 0.05, 'hdri light'],
  ['envRotation', -180, 180, 1, 'hdri spin'],
  ['occlusion', 0, 2, 0.05, 'occlusion'],
];
const sliderBox = document.getElementById('sliders');
const sliderEls = {};
for (const [key, min, max, step, name] of sliders) {
  const row = document.createElement('label');
  row.innerHTML = `<span>${name ?? key.replace(/([A-Z])/g, ' $1').toLowerCase()}</span><input type="range" min="${min}" max="${max}" step="${step}"><output></output>`;
  const inp = row.querySelector('input'), out = row.querySelector('output');
  inp.oninput = () => input.trigger('set', { [key]: Number(inp.value) }, 'ui');
  sliderEls[key] = { inp, out };
  sliderBox.append(row);
}

// HDRI: load a Radiance .hdr from a file picker or by dropping it on the page.
const hdrInput = document.getElementById('hdr-file');
const hdrName = document.getElementById('hdr-name');
async function useHdr(file) {
  if (!file) return;
  hdrName.textContent = 'Loading…';
  try {
    await pf.loadHdri(file);
    hdrName.textContent = file.name;
  } catch (err) {
    hdrName.textContent = `Couldn't read that file (${err.message})`;
  }
}
hdrInput.onchange = () => useHdr(hdrInput.files[0]);
document.getElementById('hdr-studio').onclick = () => { pf.resetHdri(); hdrName.textContent = 'Built-in studio'; };
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); useHdr([...e.dataTransfer.files].find((f) => /\.hdr$/i.test(f.name))); });
input.define('loadHdri', ({ file }) => useHdr(file));

const stats = document.getElementById('stats');
function syncUi() {
  const on = new Set(pf.activeShapes.map((i) => SHAPES[i].id));
  for (const [id, el] of chipEls) el.classList.toggle('on', on.has(id));
  pal.value = pf.paletteId;
  for (const [key, { inp, out }] of Object.entries(sliderEls)) {
    inp.value = pf.params[key];
    out.textContent = Number(pf.params[key]).toFixed(key === 'envRotation' ? 0 : 2);
  }
}
pf.onChange(syncUi);
syncUi();

document.getElementById('toggle-ui').onclick = () => document.body.classList.toggle('ui-hidden');
input.bindKey('KeyH', 'toggleUi');
input.define('toggleUi', () => document.body.classList.toggle('ui-hidden'));
if (params.has('kiosk')) document.body.classList.add('ui-hidden');

// Expose for console use, automation and future hardware bridges.
window.popfill = {
  system: pf,
  input,
  trigger: (n, a) => input.trigger(n, a, 'api'),
  /** Advance n fixed frames and wait for the GPU (used by the headless test with ?manual). */
  async step(n = 1, dt = 1 / 60, render = true) {
    for (let i = 0; i < n; i++) {
      pf.frame(dt, render);
      await pf.device.queue.onSubmittedWorkDone();
    }
  },
};

// ---------------- loop ----------------

let last = performance.now();
let fpsAcc = 0, fpsN = 0;
function loop(now) {
  const dt = (now - last) / 1000;
  last = now;
  input.poll();
  pf.frame(dt);
  fpsAcc += dt; fpsN++;
  if (fpsAcc > 0.5) {
    stats.textContent = `${pf.aliveCount} shapes · ${Math.round(fpsN / fpsAcc)} fps`;
    fpsAcc = 0; fpsN = 0;
  }
  requestAnimationFrame(loop);
}
if (!params.has('manual')) requestAnimationFrame(loop);

if (!params.has('nodemo')) runDemo();
