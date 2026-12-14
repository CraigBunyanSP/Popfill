// Phone controller: pick a shape, flick it up, and it flies onto the big screen.
// Sends { shape, x, vx, vy, spin, coat } over the relay; the screen routes it
// through the input router as the 'throw' action.

import { SHAPES, drawShapeIcon } from './shapes.js';
import { connectRelay } from './relay.js';

const COLOURS = ['#ef4a2c', '#f3a9c6', '#a6cf4c', '#8d6fd0', '#f6823a', '#ec6fa3', '#7cc6f5', '#ffd166', '#c2b0ea', '#f5d3e1'];

export function startController(code) {
  document.body.classList.add('controller');
  document.title = 'PopFill · throw';
  const relay = connectRelay(code, 'phone');

  const css = document.createElement('style');
  css.textContent = `
    body.controller { background: #f4eef4; overflow: hidden; touch-action: none; user-select: none; -webkit-user-select: none; }
    body.controller #view, body.controller .panel, body.controller #toggle-ui, body.controller #qr { display: none !important; }
    .ctl { position: fixed; inset: 0; display: grid; grid-template-rows: auto 1fr auto; padding: max(16px, env(safe-area-inset-top)) 16px max(16px, env(safe-area-inset-bottom)); }
    .ctl header { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .ctl h1 { font-size: 20px; margin: 0; }
    .ctl .status { font-size: 13px; opacity: .65; }
    .ctl .status.ok::before { content: ''; display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #2bb673; margin-right: 6px; }
    .stage { position: relative; display: grid; place-items: center; }
    .stage p { position: absolute; bottom: 8px; margin: 0; font-size: 15px; opacity: .55; }
    .token { width: min(56vw, 260px); aspect-ratio: 1; touch-action: none; will-change: transform; filter: drop-shadow(0 14px 22px rgba(74,61,72,.25)); }
    .token canvas { width: 100%; height: 100%; }
    .token.fly { transition: transform .35s cubic-bezier(.2,.7,.3,1), opacity .35s; opacity: 0; }
    .token.back { transition: transform .25s cubic-bezier(.3,1.4,.5,1); }
    .picker { display: flex; gap: 8px; overflow-x: auto; scroll-snap-type: x mandatory; padding: 4px 2px 10px; }
    .picker button { flex: none; scroll-snap-align: start; width: 64px; height: 72px; border-radius: 16px; border: 2px solid transparent; background: #fff; display: grid; place-items: center; font: 11px system-ui, sans-serif; color: #4a3d48; }
    .picker button.on { border-color: #ec6fa3; }
    .picker canvas { width: 36px; height: 36px; }
    .finish { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-top: 6px; }
    .finish button { min-height: 44px; border-radius: 12px; border: 1px solid rgba(74,61,72,.15); background: #fff; font: 600 15px system-ui, sans-serif; color: #4a3d48; }
    .finish button.on { background: #4a3d48; color: #fff; }
  `;
  document.head.append(css);

  const root = document.createElement('div');
  root.className = 'ctl';
  root.innerHTML = `
    <header><h1>Throw it</h1><span class="status">Connecting…</span></header>
    <div class="stage"><div class="token"><canvas width="360" height="360"></canvas></div><p>Flick up to throw onto the screen</p></div>
    <div><div class="picker"></div><div class="finish"><button data-coat="mix" class="on">Mix</button><button data-coat="gloss">Gloss</button><button data-coat="matte">Matte</button></div></div>`;
  document.body.append(root);

  const status = root.querySelector('.status');
  const token = root.querySelector('.token');
  const tokenCanvas = token.querySelector('canvas');
  const picker = root.querySelector('.picker');

  let shapeId = 'split';
  let colour = COLOURS[0];
  let coat = 'mix';

  const drawToken = () => {
    const g = tokenCanvas.getContext('2d', { willReadFrequently: true });
    g.clearRect(0, 0, 360, 360);
    const shape = SHAPES.find((s) => s.id === shapeId);
    drawShapeIcon(g, shape, 180, 180, 150, colour, '#ffffff');
  };

  SHAPES.forEach((s, i) => {
    const b = document.createElement('button');
    const c = document.createElement('canvas');
    c.width = c.height = 72;
    drawShapeIcon(c.getContext('2d', { willReadFrequently: true }), s, 36, 36, 30, COLOURS[i % COLOURS.length], '#ffffff');
    const label = document.createElement('span');
    label.textContent = s.label;
    b.append(c, label);
    b.onclick = () => {
      shapeId = s.id;
      picker.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      drawToken();
    };
    if (s.id === shapeId) b.classList.add('on');
    picker.append(b);
  });
  root.querySelectorAll('.finish button').forEach((b) => {
    b.onclick = () => {
      coat = b.dataset.coat;
      root.querySelectorAll('.finish button').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  drawToken();

  // Connection status: room = cross-device; local = this browser only.
  let screens = 0;
  const showStatus = () => {
    if (relay.kind === 'room') {
      status.textContent = screens ? 'Connected to screen' : 'Waiting for the screen…';
      status.classList.toggle('ok', screens > 0);
    } else {
      status.textContent = relay.kind === 'local' ? 'Same-browser mode' : 'Connecting…';
    }
  };
  relay.onKind = showStatus;
  relay.onPeers((peers) => { screens = peers.filter((p) => p.state?.role === 'screen' || p.presence?.role === 'screen').length; showStatus(); });
  showStatus();

  // ---- flick gesture ----
  let track = null;
  token.addEventListener('pointerdown', (e) => {
    token.setPointerCapture(e.pointerId);
    token.classList.remove('fly', 'back');
    track = { x0: e.clientX, y0: e.clientY, pts: [{ x: e.clientX, y: e.clientY, t: e.timeStamp }] };
  });
  token.addEventListener('pointermove', (e) => {
    if (!track) return;
    track.pts.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
    while (track.pts.length > 2 && e.timeStamp - track.pts[0].t > 90) track.pts.shift();
    const dx = e.clientX - track.x0, dy = e.clientY - track.y0;
    token.style.transform = `translate(${dx}px, ${dy}px) rotate(${dx * 0.08}deg)`;
  });
  const release = (e) => {
    if (!track) return;
    const pts = track.pts, a = pts[0], b = pts[pts.length - 1];
    const dt = Math.max(16, b.t - a.t) / 1000;
    const h = innerHeight;
    // Velocity in screen-heights per second (+y = up).
    const vx = (b.x - a.x) / dt / h, vy = -(b.y - a.y) / dt / h;
    const dx = e.clientX - track.x0, dy = e.clientY - track.y0;
    track = null;
    if (vy > 0.8 && vy > Math.abs(vx) * 0.5) {
      throwIt(vx, vy, e.clientX / innerWidth);
      token.classList.add('fly');
      token.style.transform = `translate(${dx + vx * 120}px, ${-h}px) rotate(${vx * 90}deg) scale(.6)`;
      setTimeout(() => {
        token.classList.remove('fly');
        token.style.transform = 'scale(.4)';
        colour = COLOURS[(Math.random() * COLOURS.length) | 0];
        drawToken();
        requestAnimationFrame(() => { token.classList.add('back'); token.style.transform = ''; });
      }, 360);
    } else {
      token.classList.add('back');
      token.style.transform = '';
    }
  };
  token.addEventListener('pointerup', release);
  token.addEventListener('pointercancel', release);

  function throwIt(vx, vy, x01) {
    relay.send('throw', {
      shape: shapeId,
      x: Math.min(1, Math.max(0, x01)),
      vx: Math.max(-4, Math.min(4, vx)),
      vy: Math.min(8, vy),
      coat: coat === 'mix' ? null : coat === 'gloss',
      t: Date.now(),
    });
    try { navigator.vibrate?.(12); } catch {}
  }
}
