// Input router: maps any "button" source to named actions.
//
// Sources supported now: on-screen buttons, keyboard, gamepads, pointer clicks,
// a JS API (window.popfill.trigger), postMessage and a BroadcastChannel named
// "popfill" (so another tab, a kiosk controller page or a small WebSocket/serial
// bridge can fire actions without touching this code).
//
// An action is just a name plus optional args, e.g.
//   trigger('burst', { shapes: ['heart'], count: 40 })

export class InputRouter {
  constructor() {
    this.actions = new Map();
    this.keyBindings = new Map();
    this.padBindings = new Map();
    this.padState = new Map();
    this.log = [];
    this.listeners = new Set();
  }

  /** Register an action handler: fn(args, meta). */
  define(name, fn, { label = name } = {}) {
    this.actions.set(name, { fn, label });
    return this;
  }

  trigger(name, args = {}, source = 'api') {
    const a = this.actions.get(name);
    if (!a) { console.warn(`[popfill] unknown action "${name}"`); return false; }
    a.fn(args, { source });
    for (const fn of this.listeners) fn(name, args, source);
    return true;
  }

  onTrigger(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  /** Bind a KeyboardEvent.code (e.g. "Space", "KeyB", "Digit1"). */
  bindKey(code, action, args = {}) { this.keyBindings.set(code, { action, args }); return this; }

  /** Bind a standard-gamepad button index (0 = A/Cross, 1 = B/Circle, ...). */
  bindPad(button, action, args = {}) { this.padBindings.set(button, { action, args }); return this; }

  attach(target = window) {
    target.addEventListener('keydown', (e) => {
      if (e.repeat || e.target?.closest?.('input, select, textarea')) return;
      const b = this.keyBindings.get(e.code);
      if (!b) return;
      e.preventDefault();
      this.trigger(b.action, resolve(b.args), 'keyboard');
    });
    window.addEventListener('message', (e) => {
      if (e.data && e.data.popfill) this.trigger(e.data.popfill, e.data.args ?? {}, 'postMessage');
    });
    if ('BroadcastChannel' in window) {
      this.channel = new BroadcastChannel('popfill');
      this.channel.onmessage = (e) => e.data?.action && this.trigger(e.data.action, e.data.args ?? {}, 'broadcast');
    }
    return this;
  }

  /** Call once per frame: edge-detects gamepad button presses. */
  poll() {
    if (!navigator.getGamepads) return;
    for (const pad of navigator.getGamepads()) {
      if (!pad) continue;
      const prev = this.padState.get(pad.index) ?? [];
      const now = pad.buttons.map((b) => b.pressed);
      now.forEach((pressed, i) => {
        if (pressed && !prev[i]) {
          const b = this.padBindings.get(i);
          if (b) this.trigger(b.action, resolve(b.args), 'gamepad');
        }
      });
      this.padState.set(pad.index, now);
    }
  }

  bindings() {
    return {
      keys: [...this.keyBindings].map(([code, b]) => ({ code, ...b })),
      gamepad: [...this.padBindings].map(([button, b]) => ({ button, ...b })),
    };
  }
}

const resolve = (args) => (typeof args === 'function' ? args() : args);
