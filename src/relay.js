// Cross-device relay for "throw from your phone".
//
// Inside the Claude artifact viewer we use the platform's `room` capability:
// every open copy of the page can emit/hear moments in a named room, across
// devices, with nothing to host. Outside it (local dev) we fall back to a
// BroadcastChannel, which only reaches other tabs in the same browser.
//
// connectRelay(code, role) resolves immediately with a relay whose transport
// lights up when ready: { send(topic, data), on(topic, fn), onPeers(fn), kind }.

export function connectRelay(code, role) {
  const handlers = new Map();
  const peerFns = new Set();
  let send = () => false;
  const relay = {
    kind: 'connecting',
    send: (topic, data) => send(topic, data),
    on(topic, fn) { if (!handlers.has(topic)) handlers.set(topic, new Set()); handlers.get(topic).add(fn); return relay; },
    onPeers(fn) { peerFns.add(fn); return relay; },
    onKind: null,
  };
  const deliver = (topic, data) => handlers.get(topic)?.forEach((fn) => { try { fn(data); } catch (e) { console.error(e); } });
  const setKind = (k) => { relay.kind = k; relay.onKind?.(k); };

  // Local fallback straight away, so same-browser testing works without waiting.
  let bc = null;
  if ('BroadcastChannel' in window) {
    bc = new BroadcastChannel(`popfill-relay-${code}`);
    bc.onmessage = (e) => e.data?.topic && deliver(e.data.topic, e.data.data);
    send = (topic, data) => { bc.postMessage({ topic, data }); return true; };
    setKind('local');
  }

  (async () => {
    try {
      if (!window.claude?.use) return;
      const base = await window.claude.use('room');
      if (!base) return;
      const room = await base.join(`popfill-${code}`);
      room.presence({ role });
      room.onPeers((peers) => peerFns.forEach((fn) => fn(peers)));
      for (const topic of ['throw', 'hello']) room.on(topic, (data) => deliver(topic, data));
      // Handlers registered later on topics we didn't pre-subscribe still get wired:
      const origOn = relay.on;
      relay.on = (topic, fn) => { if (!['throw', 'hello'].includes(topic)) room.on(topic, (d) => deliver(topic, d)); return origOn(topic, fn); };
      send = (topic, data) => { try { room.emit(topic, data); } catch (e) { console.warn('[popfill] room emit failed', e); } bc?.postMessage({ topic, data }); return true; };
      setKind('room');
    } catch (e) {
      console.warn('[popfill] room unavailable, using local relay only', e);
    }
  })();
  return relay;
}

/** Short room code, kept for this tab so a reload keeps the same QR. */
export function roomCode() {
  try {
    const saved = sessionStorage.getItem('popfill-room');
    if (saved) return saved;
  } catch {}
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let c = '';
  for (let i = 0; i < 6; i++) c += abc[(Math.random() * abc.length) | 0];
  try { sessionStorage.setItem('popfill-room', c); } catch {}
  return c;
}

/** The URL a phone should open. Inside the artifact viewer the page runs in a
 *  sandboxed frame, so we link to the artifact itself. */
export const ARTIFACT_URL = 'https://claude.ai/artifact/MHtrLk6xXtGYJFGvYyVDBS';
export function controllerUrl(code) {
  let inFrame = true;
  try { inFrame = window.self !== window.top; } catch {}
  const base = inFrame ? ARTIFACT_URL : location.origin + location.pathname;
  return `${base}#throw-${code}`;
}
