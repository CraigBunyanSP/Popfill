// Cross-device relay for "throw from your phone".
//
// Inside the Claude artifact viewer we use the platform's `room` capability:
// every open copy of the page can emit/hear moments in a named room, across
// devices, with nothing to host. Outside it (local dev) we fall back to a
// BroadcastChannel, which only reaches other tabs in the same browser.
//
// connectRelay(code, role) returns at once; the transport lights up when ready:
//   send(topic, data), on(topic, fn(data)), onPeers(fn(peers)), kind, onKind

const TOPICS = ['throw'];

export function connectRelay(code, role) {
  const handlers = new Map();
  const peerFns = new Set();
  let transport = null; // (topic, data) => void
  const relay = {
    kind: 'connecting',
    onKind: null,
    send(topic, data) { if (!transport) return false; transport(topic, data); return true; },
    on(topic, fn) { if (!handlers.has(topic)) handlers.set(topic, new Set()); handlers.get(topic).add(fn); return relay; },
    onPeers(fn) { peerFns.add(fn); return relay; },
  };
  const deliver = (topic, data) => handlers.get(topic)?.forEach((fn) => { try { fn(data); } catch (e) { console.error(e); } });
  const setKind = (k) => { relay.kind = k; relay.onKind?.(k); };

  // Local fallback straight away, so same-browser testing works without waiting.
  let bc = null;
  if ('BroadcastChannel' in window) {
    bc = new BroadcastChannel(`popfill-relay-${code}`);
    bc.onmessage = (e) => { if (relay.kind === 'local' && e.data?.topic) deliver(e.data.topic, e.data.data); };
    transport = (topic, data) => bc.postMessage({ topic, data });
    setKind('local');
  }

  (async () => {
    try {
      if (!window.claude?.use) return;
      const base = await window.claude.use('room');
      if (!base) return;
      const room = await base.join(`popfill-${code}`);
      room.presence({ role }).catch(() => {});
      // Room messages arrive as { topic, data, peer, isMe, sameTab, ... }: hand on only `data`,
      // and skip our own echo.
      for (const topic of TOPICS) room.on(topic, (msg) => { if (!msg.sameTab) deliver(topic, msg.data); });
      room.onPeers((change) => peerFns.forEach((fn) => fn(change.peers)));
      transport = (topic, data) => { room.emit(topic, data).catch((e) => console.warn('[popfill] room emit failed', e)); };
      setKind('room');
    } catch (e) {
      console.warn('[popfill] room unavailable, using local relay only', e);
    }
  })();
  return relay;
}

/** Count peers in a role (peers from onPeers; presence is set by each page). */
export const countRole = (peers, role) => peers.filter((p) => p.presence?.role === role).length;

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
