// PopFill: realtime WebGPU "pop and fill" particle system.
//
// The GPU owns the simulation (position-based dynamics with a uniform grid).
// The CPU owns spawning: it writes new particles into free slots and keeps a
// per-shape list of slot ids so each shape mesh is drawn with one instanced call.
//
// Public API (all safe to call from buttons, keys, gamepads, network bridges):
//   burst({ at, count, shapes, speed, size })   pop a cluster at a point
//   bloom({ at, count, duration, shapes })      chain-grow from a seed, like the reference
//   fill({ count, duration, shapes })           rain shapes in until the box is packed
//   shake(strength)                             kick everything upward
//   clear()                                     pop everything out
//   setShapes(ids) / setPalette(id) / set(params) / loadHdri(file)

import { SIM_WGSL, RENDER_WGSL, AO_WGSL, MAX_PER_CELL } from './shaders.js';
import { studioHdri, createEnvTexture, parseHdr, fitWidth } from './environment.js';
import { SHAPES, buildShapeMesh, shapeIndex } from './shapes.js';
import { LOGO_SDF } from './logo-sdf.js';
import { PALETTES, hexToRgba8, hexToLinear, weightedPicker } from './palette.js';
import { perspective, lookAt, mul, invert, randomUnit, randomQuat } from './math.js';

const WORDS = 24; // 6 x vec4 per particle
const BYTES = WORDS * 4;

export const DEFAULT_PARAMS = {
  gravity: 14,         // units/s^2, downward
  drag: 0.6,
  friction: 0.06,
  faceCamera: 1.0,     // 0..1, how strongly settled shapes turn to face the viewer
  popDuration: 0.42,   // seconds for the scale spring
  size: 0.48,          // base collision radius (the visible mesh is drawn slightly smaller)
  collisionOffset: 0.07, // collider = mesh bounding sphere x (1 + offset)
  // Supersampling over the device pixel ratio: 2 on desktop, 1 on touch devices to save battery.
  renderScale: typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches ? 1 : 2,
  sizeJitter: 0.35,    // +/- fraction
  relaxation: 1.5,
  cohesion: 0.06,
  spinDamping: 0.12,
  maxSpeed: 40,
  packing: 0.68,       // fill() target: fraction of the box volume taken by colliders
  substeps: 4,
  iterations: 6,
  aoStrength: 1.0,     // baked + per-instance occlusion
  occlusion: 1.0,      // screen-space occlusion layer strength (0 = off)
  occlusionRadius: 0.55,
  coat: 0.4,           // share of shapes with a clear coat (0..1)
  envIntensity: 1.0,   // HDRI brightness
  envRotation: 0,      // HDRI rotation around the vertical axis, degrees
};

export class PopFill {
  static async create(canvas, opts = {}) {
    // Note: opts.offscreen skips canvas presentation (for headless testing).
    if (!navigator.gpu) throw new Error('WebGPU is not available in this browser.');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('No WebGPU adapter found.');
    const device = await adapter.requestDevice();
    const pf = new PopFill(canvas, device, opts);
    return pf;
  }

  constructor(canvas, device, { capacity = 8000, palette = 'blossom', shapes = null, params = {}, offscreen = false } = {}) {
    this.canvas = canvas;
    this.device = device;
    this.capacity = capacity;
    this.params = { ...DEFAULT_PARAMS, ...params };
    this.time = 0;
    this.pending = [];          // scheduled spawns: { t, fn }
    this.shakeImpulse = 0;
    this.listeners = new Set();

    // offscreen: render into an internal texture instead of presenting to the canvas
    // (used by the headless test, where canvas presentation is unavailable).
    this.offscreen = offscreen;
    if (offscreen) {
      this.format = 'rgba8unorm';
    } else {
      this.ctx = canvas.getContext('webgpu');
      this.format = navigator.gpu.getPreferredCanvasFormat();
      this.ctx.configure({ device, format: this.format, alphaMode: 'opaque', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    }

    // CPU bookkeeping.
    this.free = [];
    for (let i = capacity - 1; i >= 0; i--) this.free.push(i);
    this.slotShape = new Int16Array(capacity).fill(-1);
    this.slotPos = new Int32Array(capacity);     // index within its shape list
    this.slotBorn = new Float32Array(capacity);
    this.slotDying = new Float32Array(capacity).fill(-1);
    this.slotRadius = new Float32Array(capacity);
    this.lists = SHAPES.map(() => ({ ids: new Uint32Array(capacity), n: 0, dirty: false }));
    this.recent = [];            // recently spawned slots (bloom parents)

    this.setShapes(shapes ?? ['split', 'roundel']);
    this.setPalette(palette);
    this.uprightMask = SHAPES.reduce((m, sh, i) => (sh.upright ? m | (1 << i) : m), 0);
    this._initGpu();
    this.resize();
  }

  // ---------------- configuration ----------------

  get aliveCount() { return this.capacity - this.free.length; }

  setShapes(ids) {
    const valid = ids.map(shapeIndex).filter((i) => i >= 0);
    this.activeShapes = valid.length ? valid : [0];
    this._emit();
  }

  setPalette(id) {
    this.paletteId = PALETTES[id] ? id : 'blossom';
    const pal = PALETTES[this.paletteId];
    this.pickPetal = weightedPicker(pal.petals);
    this.pickCentre = weightedPicker(pal.centres);
    this.bg = pal.background.map(hexToLinear);
    this._emit();
  }

  set(params) {
    Object.assign(this.params, params);
    this._emit();
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit() { for (const fn of this.listeners) fn(this); }

  /** Inner box the particles fill, in world units. Height is fixed at 10; width follows the screen. */
  setBox(halfX, halfY, halfZ, corner = 0.5) {
    this.box = [halfX, halfY, halfZ, corner];
    const cell = this.params.size * (1 + this.params.sizeJitter) * 1.15 * 2 * 1.15;
    const margin = cell;
    this.gridOrigin = [-halfX - margin, -halfY - margin, -halfZ - margin];
    this.gridCell = cell;
    this.gridDims = [
      Math.ceil((2 * halfX + 2 * margin) / cell),
      Math.ceil((2 * halfY + 2 * margin) / cell),
      Math.ceil((2 * halfZ + 2 * margin) / cell),
    ];
    const cells = this.gridDims[0] * this.gridDims[1] * this.gridDims[2];
    if (!this.cellCount || this.cellCount.size < cells * 4) {
      this.cellCount?.destroy();
      this.cellItems?.destroy();
      this.cellCount = this.device.createBuffer({ size: cells * 4, usage: GPUBufferUsage.STORAGE });
      this.cellItems = this.device.createBuffer({ size: cells * MAX_PER_CELL * 4, usage: GPUBufferUsage.STORAGE });
      this._makeSimBindGroups();
    }
    this.cellTotal = cells;
  }

  // ---------------- spawning API ----------------

  /** Pop `count` shapes out of a point. `at` = [x,y,z] in world units (defaults to a random spot). */
  burst({ at = null, count = 24, shapes = null, speed = 6, size = 1, spread = 0.8, stagger = 0.25, coat = null } = {}) {
    const p = at ?? this.randomPoint(0.6);
    for (let k = 0; k < count; k++) {
      this.after((k / count) * stagger, () => {
        const dir = randomUnit();
        const off = dir.map((d) => d * spread * Math.random());
        this.spawn({
          pos: [p[0] + off[0], p[1] + off[1], p[2] + off[2]],
          vel: dir.map((d) => d * speed * (0.5 + Math.random())),
          shapes, size, coat,
        });
      });
    }
  }

  /**
   * Chain growth: each new shape sprouts off a random recent one, so the cluster
   * grows organically (the opening of the reference clip).
   */
  bloom({ at = null, count = 160, duration = 3.5, shapes = null, size = 1, speed = 2.5, coat = null } = {}) {
    const p = at ?? [0, this.box[1] * 0.35, 0];
    const family = [];
    const seed = this.spawn({ pos: p, vel: [0, 0, 0], shapes, size, coat });
    if (seed < 0) return;
    family.push(seed);
    for (let k = 1; k < count; k++) {
      // Accelerating rate: few at first, then a flurry.
      const t = duration * Math.pow(k / count, 0.55);
      this.after(t, () => {
        const ready = family.filter((s) => this.slotShape[s] >= 0 && this.slotDying[s] < 0 && this.time - this.slotBorn[s] > 0.05);
        if (!ready.length) return;
        const parent = ready[Math.max(0, ready.length - 1 - Math.floor(Math.random() * Math.min(ready.length, 24)))];
        const dir = randomUnit();
        const r = this.slotRadius[parent] * 1.6;
        const id = this.spawn({
          pos: dir.map((d) => d * r), vel: dir.map((d) => d * speed), parent, shapes, size, coat,
        });
        if (id >= 0) family.push(id);
      });
    }
  }

  /** Rain shapes in from the top until `count` more have been added. */
  fill({ count = null, duration = 4, shapes = null, size = 1, coat = null } = {}) {
    const n = Math.max(0, Math.min(count ?? this.fillTarget() - this.aliveCount, this.free.length));
    const [hx, hy, hz] = this.box;
    for (let k = 0; k < n; k++) {
      this.after(duration * (k / Math.max(1, n)), () => {
        const r = this.params.size;
        this.spawn({
          pos: [(Math.random() * 2 - 1) * (hx - r), hy - r * 1.5 - Math.random() * 1.5, (Math.random() * 2 - 1) * (hz - r)],
          vel: [(Math.random() - 0.5) * 2, -4 - Math.random() * 3, (Math.random() - 0.5) * 2],
          shapes, size, coat,
        });
      });
    }
  }

  /**
   * Throw one shape in from the bottom edge, as if flicked onto the screen.
   * x: 0..1 across the screen; vx, vy: flick velocity in screen-heights per second.
   */
  throwIn({ shapes = [], shape = null, count = 1, x = 0.5, vx = 0, vy = 3, coat = null, size = 1.15 } = {}) {
    const [hx, hy, hz] = this.box;
    const pool = shapes.length ? shapes : shape ? [shape] : null;
    const n = Math.max(1, Math.min(40, count | 0));
    const base = Math.min(this.params.maxSpeed * 0.9, 8 + vy * 5);
    for (let k = 0; k < n; k++) {
      // A bunch leaves as a loose spray: staggered, fanned out, a little faster or slower each.
      this.after(n > 1 ? (k / n) * 0.18 : 0, () => {
        this._makeRoom();
        const r = this.params.size * size;
        const fan = n > 1 ? (Math.random() * 2 - 1) : 0;
        const px = Math.max(-hx + r, Math.min(hx - r, (x * 2 - 1) * hx * 0.9 + fan * hx * 0.25));
        const speed = base * (n > 1 ? 0.8 + Math.random() * 0.35 : 1);
        this.spawn({
          pos: [px, -hy + r * 1.1, (Math.random() * 2 - 1) * hz * 0.5],
          vel: [vx * 6 + fan * 3, speed, (Math.random() - 0.5) * 2],
          shapes: pool, size: size * (n > 1 ? 0.85 + Math.random() * 0.3 : 1), coat,
          spin: [-(speed * 0.4), vx * 3 + fan * 2, vx * 4 + fan * 3],
        });
      });
    }
  }

  /** When the box is full, pop the oldest shape out so a new one has room (no forced overlaps). */
  _makeRoom() {
    let dying = 0;
    for (let i = 0; i < this.capacity; i++) if (this.slotDying[i] >= 0) dying++;
    if (this.aliveCount - dying < this.fillTarget()) return;
    let oldest = -1;
    for (let i = 0; i < this.capacity; i++)
      if (this.slotShape[i] >= 0 && this.slotDying[i] < 0 && (oldest < 0 || this.slotBorn[i] < this.slotBorn[oldest])) oldest = i;
    if (oldest >= 0) this.kill(oldest);
  }

  /** Estimate of how many particles pack the box. */
  fillTarget() {
    const [hx, hy, hz] = this.box;
    const r = this.params.size;
    const avgVol = (4 / 3) * Math.PI * r ** 3 * (1 + this.params.sizeJitter ** 2);
    // Walls exclude about half a radius of each side from the packable volume.
    const vol = 8 * (hx - r * 0.5) * (hy - r * 0.5) * (hz - r * 0.5);
    return Math.min(this.capacity, Math.floor((vol * this.params.packing) / avgVol));
  }

  shake(strength = 0.6) { this.shakeImpulse = Math.max(this.shakeImpulse, strength); }

  /** Pop every shape out (staggered for a nice ripple). Pending spawns are cancelled. */
  clear({ stagger = 0.6 } = {}) {
    this.pending.length = 0;
    const alive = [];
    for (let i = 0; i < this.capacity; i++) if (this.slotShape[i] >= 0 && this.slotDying[i] < 0) alive.push(i);
    alive.sort(() => Math.random() - 0.5);
    alive.forEach((id, k) => this.after((k / alive.length) * stagger, () => this.kill(id)));
  }

  /** Spawn one particle. Returns its slot id, or -1 when full. */
  spawn({ pos, vel = [0, 0, 0], shapes = null, size = 1, parent = -1, shape = null, coat = null, orient = null, spin = null }) {
    if (!this.free.length) return -1;
    const id = this.free.pop();
    let pool = shapes ? shapes.map((s) => (typeof s === 'number' ? s : shapeIndex(s))).filter((i) => i >= 0) : this.activeShapes;
    if (!pool.length) pool = this.activeShapes;
    const si = shape != null ? (typeof shape === 'number' ? shape : shapeIndex(shape)) : pool[(Math.random() * pool.length) | 0];
    const radius = this.params.size * size * (1 + (Math.random() * 2 - 1) * this.params.sizeJitter);
    const q = orient ?? randomQuat();
    spin = spin ?? randomUnit().map((d) => d * (2 + Math.random() * 6));
    const isBead = SHAPES[si].bead === 0 && SHAPES[si].id === 'bead';

    const buf = new ArrayBuffer(BYTES);
    const f = new Float32Array(buf), u = new Uint32Array(buf);
    f.set([pos[0], pos[1], pos[2], radius], 0);
    f.set([vel[0], vel[1], vel[2], 0], 4);
    f.set(q, 8);
    f.set([spin[0], spin[1], spin[2], -1], 12);
    const petal = this.pickPetal();
    const flags = coat === true ? 1 : coat === false ? 2 : 0; // force clear coat on/off, else the shared `coat` ratio
    u.set([hexToRgba8(petal), hexToRgba8(isBead ? petal : this.pickCentre()), si | (flags << 8), (Math.random() * 0xffffffff) >>> 0], 16);
    f.set([0, 0, 0, parent], 20);
    this.device.queue.writeBuffer(this.particles, id * BYTES, buf);

    const list = this.lists[si];
    this.slotShape[id] = si;
    this.slotPos[id] = list.n;
    list.ids[list.n++] = id;
    list.dirty = true;
    this.slotBorn[id] = this.time;
    this.slotDying[id] = -1;
    this.slotRadius[id] = radius;
    return id;
  }

  /** Start the pop-out animation for a slot; it is freed when the animation ends. */
  kill(id) {
    if (this.slotShape[id] < 0 || this.slotDying[id] >= 0) return;
    this.slotDying[id] = this.time;
    this.device.queue.writeBuffer(this.particles, id * BYTES + 60, new Float32Array([this.time - this.slotBorn[id]]));
  }

  randomPoint(frac = 0.8) {
    const [hx, hy, hz] = this.box;
    return [(Math.random() * 2 - 1) * hx * frac, (Math.random() * 2 - 1) * hy * frac, (Math.random() * 2 - 1) * hz * frac * 0.5];
  }

  /** Convert a canvas pixel to a point on the z=0 plane, clamped inside the box. */
  screenToWorld(px, py) {
    const rect = this.canvas.getBoundingClientRect();
    const nx = ((px - rect.left) / rect.width) * 2 - 1;
    const ny = 1 - ((py - rect.top) / rect.height) * 2;
    const t = Math.tan(this.fov / 2);
    const x = nx * t * this.aspect * this.camDist;
    const y = ny * t * this.camDist;
    const [hx, hy] = this.box;
    return [Math.max(-hx + 0.5, Math.min(hx - 0.5, x)), Math.max(-hy + 0.5, Math.min(hy - 0.5, y)), 0];
  }

  after(delay, fn) { this.pending.push({ t: this.time + delay, fn }); }

  _free(id) {
    const si = this.slotShape[id];
    const list = this.lists[si];
    const pos = this.slotPos[id];
    const last = list.ids[--list.n];
    list.ids[pos] = last;
    this.slotPos[last] = pos;
    list.dirty = true;
    this.slotShape[id] = -1;
    this.slotDying[id] = -1;
    this.device.queue.writeBuffer(this.particles, id * BYTES + 12, new Float32Array([0]));
    this.free.push(id);
  }

  // ---------------- GPU setup ----------------

  _initGpu() {
    const d = this.device;
    const cap = this.capacity;
    this.particles = d.createBuffer({ size: cap * BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    this.predA = d.createBuffer({ size: cap * 16, usage: GPUBufferUsage.STORAGE });
    this.predB = d.createBuffer({ size: cap * 16, usage: GPUBufferUsage.STORAGE });
    this.simUniform = d.createBuffer({ size: 112, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.ids = d.createBuffer({ size: SHAPES.length * cap * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.frameUniform = d.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    // --- compute ---
    const S = GPUShaderStage.COMPUTE;
    this.simLayout = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: S, buffer: { type: 'uniform' } },
        { binding: 1, visibility: S, buffer: { type: 'storage' } },
        { binding: 2, visibility: S, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: S, buffer: { type: 'storage' } },
        { binding: 4, visibility: S, buffer: { type: 'storage' } },
        { binding: 5, visibility: S, buffer: { type: 'storage' } },
      ],
    });
    const simModule = d.createShaderModule({ code: SIM_WGSL, label: 'sim' });
    const layout = d.createPipelineLayout({ bindGroupLayouts: [this.simLayout] });
    const mk = (entryPoint) => d.createComputePipeline({ layout, compute: { module: simModule, entryPoint } });
    this.pipes = {
      predict: mk('predict'), clearGrid: mk('clearGrid'), insert: mk('insert'), solve: mk('solve'), finalize: mk('finalize'),
    };

    // --- meshes ---
    const meshes = SHAPES.map((s) => buildShapeMesh(s));
    this.meshBounds = meshes.map((m) => m.boundRadius);
    let vCount = 0, iCount = 0;
    for (const m of meshes) { vCount += m.vertices.length / 8; iCount += m.indices.length; }
    const verts = new Float32Array(vCount * 8), inds = new Uint32Array(iCount);
    this.draws = [];
    let vo = 0, io = 0;
    for (const m of meshes) {
      verts.set(m.vertices, vo * 8);
      inds.set(m.indices, io);
      this.draws.push({ firstIndex: io, indexCount: m.indices.length, baseVertex: vo });
      vo += m.vertices.length / 8;
      io += m.indices.length;
    }
    this.vbuf = d.createBuffer({ size: verts.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    this.ibuf = d.createBuffer({ size: inds.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(this.vbuf, 0, verts);
    d.queue.writeBuffer(this.ibuf, 0, inds);

    // --- render ---
    const R = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const renderLayout = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: R, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.renderLayout = renderLayout;
    // Logo distance field as a texture, for the per-pixel colour split.
    {
      const { size, extent, range, data } = LOGO_SDF;
      const bin = atob(data);
      const px = new Uint8Array(size * size);
      // Baked rows run bottom-to-top (+y up); flip so texture v grows downward.
      for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) px[(size - 1 - j) * size + i] = bin.charCodeAt(j * size + i);
      const padded = new Uint8Array(Math.ceil(size / 256) * 256 * size);
      const bpr = Math.ceil(size / 256) * 256;
      for (let j = 0; j < size; j++) padded.set(px.subarray(j * size, (j + 1) * size), j * bpr);
      this.logoTex = d.createTexture({ size: [size, size], format: 'r8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      d.queue.writeTexture({ texture: this.logoTex }, padded, { bytesPerRow: bpr }, [size, size]);
      this.logoInfo = d.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      // Mesh xy -> logo units: meshes are normalised by their bounding radius, then built at `reach`.
      const si = SHAPES.findIndex((sh) => sh.twoTone);
      const reach = si >= 0 ? (SHAPES[si].reach ?? 1.05) / this.meshBounds[si] : 1;
      d.queue.writeBuffer(this.logoInfo, 0, new Float32Array([extent, range, reach, 0]));
    }
    this.envSampler = d.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'clamp-to-edge' });
    this.setEnvironment(studioHdri());
    const rmod = d.createShaderModule({ code: RENDER_WGSL, label: 'render' });
    const rLayout = d.createPipelineLayout({ bindGroupLayouts: [renderLayout] });
    this.sampleCount = 4;
    const ms = { count: this.sampleCount };
    this.shapePipe = d.createRenderPipeline({
      layout: rLayout,
      vertex: {
        module: rmod, entryPoint: 'vsMain',
        buffers: [{
          arrayStride: 32,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' },
            { shaderLocation: 1, offset: 12, format: 'float32x3' },
            { shaderLocation: 2, offset: 24, format: 'float32x2' },
          ],
        }],
      },
      fragment: { module: rmod, entryPoint: 'fsMain', targets: [{ format: this.format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
      multisample: ms,
    });
    this.bgPipe = d.createRenderPipeline({
      layout: rLayout,
      vertex: { module: rmod, entryPoint: 'vsBg' },
      fragment: { module: rmod, entryPoint: 'fsBg', targets: [{ format: this.format }] },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
      multisample: ms,
    });
    this._makeRenderBind();

    // --- screen-space occlusion layer ---
    const F = GPUShaderStage.FRAGMENT;
    this.aoLayout = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: F, buffer: { type: 'uniform' } },
        { binding: 1, visibility: F, texture: { sampleType: 'depth', multisampled: true } },
        { binding: 2, visibility: F, texture: { sampleType: 'float' } },
        { binding: 3, visibility: F, sampler: { type: 'filtering' } },
      ],
    });
    const amod = d.createShaderModule({ code: AO_WGSL, label: 'ao' });
    const aLayout = d.createPipelineLayout({ bindGroupLayouts: [this.aoLayout] });
    this.aoUniform = d.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.aoSampler = d.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.aoDummy = d.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING });
    this.aoPipe = d.createRenderPipeline({
      layout: aLayout,
      vertex: { module: amod, entryPoint: 'vsFull' },
      fragment: { module: amod, entryPoint: 'fsAo', targets: [{ format: 'rgba8unorm' }] },
    });
    this.compositePipe = d.createRenderPipeline({
      layout: aLayout,
      vertex: { module: amod, entryPoint: 'vsFull' },
      fragment: {
        module: amod, entryPoint: 'fsComposite',
        targets: [{ format: this.format, blend: { color: { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } } }],
      },
    });
  }

  _makeRenderBind() {
    if (!this.renderLayout || !this.particles) return;
    this.renderBind = this.device.createBindGroup({
      layout: this.renderLayout,
      entries: [
        { binding: 0, resource: { buffer: this.frameUniform } },
        { binding: 1, resource: { buffer: this.particles } },
        { binding: 2, resource: { buffer: this.ids } },
        { binding: 3, resource: this.envTex.createView() },
        { binding: 4, resource: this.envSampler },
        { binding: 5, resource: this.logoTex.createView() },
        { binding: 6, resource: { buffer: this.logoInfo } },
      ],
    });
  }

  /** Light the scene with an equirect image { width, height, data: Float32Array RGBA (linear HDR) }. */
  setEnvironment(img) {
    const old = this.envTex;
    const { texture, maxLod } = createEnvTexture(this.device, fitWidth(img, 1024));
    this.envTex = texture;
    this.envMaxLod = maxLod;
    this._makeRenderBind();
    old?.destroy();
  }

  /** Load a Radiance .hdr (File, Blob or ArrayBuffer) as the lighting environment. */
  async loadHdri(file) {
    const buf = file instanceof ArrayBuffer ? file : await file.arrayBuffer();
    this.setEnvironment(parseHdr(buf));
    this._emit();
  }

  /** Back to the built-in procedural studio HDRI. */
  resetHdri() { this.setEnvironment(studioHdri()); this._emit(); }

  _makeSimBindGroups() {
    const mk = (pin, pout) => this.device.createBindGroup({
      layout: this.simLayout,
      entries: [
        { binding: 0, resource: { buffer: this.simUniform } },
        { binding: 1, resource: { buffer: this.particles } },
        { binding: 2, resource: { buffer: pin } },
        { binding: 3, resource: { buffer: pout } },
        { binding: 4, resource: { buffer: this.cellCount } },
        { binding: 5, resource: { buffer: this.cellItems } },
      ],
    });
    this.bgBA = mk(this.predB, this.predA); // reads B, writes A
    this.bgAB = mk(this.predA, this.predB); // reads A, writes B
  }

  resize() {
    // Anti-aliasing: 4x MSAA always, plus supersampling (render bigger than the
    // screen, the browser filters it down) where there's headroom. renderScale
    // multiplies the device pixel ratio; the total is capped at ~9.4 megapixels.
    const cw = Math.max(1, this.canvas.clientWidth), ch = Math.max(1, this.canvas.clientHeight);
    let scale = (window.devicePixelRatio || 1) * this.params.renderScale;
    scale = Math.min(scale, Math.sqrt(9.4e6 / (cw * ch)), 4096 / Math.max(cw, ch));
    const w = Math.max(1, Math.floor(cw * Math.max(scale, 0.5)));
    const h = Math.max(1, Math.floor(ch * Math.max(scale, 0.5)));
    if (w === this.width && h === this.height) return;
    this.width = this.canvas.width = w;
    this.height = this.canvas.height = h;
    this.aspect = w / h;
    this.msaa?.destroy();
    this.depth?.destroy();
    this.msaa = this.device.createTexture({ size: [w, h], format: this.format, sampleCount: this.sampleCount, usage: GPUTextureUsage.RENDER_ATTACHMENT });
    this.depth = this.device.createTexture({ size: [w, h], format: 'depth24plus', sampleCount: this.sampleCount, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    // Occlusion layer renders at half resolution (cheap enough for phones).
    this.aoTex?.destroy();
    this.aoSize = [Math.max(1, w >> 1), Math.max(1, h >> 1)];
    this.aoTex = this.device.createTexture({ size: this.aoSize, format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const aoBind = (tex) => this.device.createBindGroup({
      layout: this.aoLayout,
      entries: [
        { binding: 0, resource: { buffer: this.aoUniform } },
        { binding: 1, resource: this.depth.createView() },
        { binding: 2, resource: tex.createView() },
        { binding: 3, resource: this.aoSampler },
      ],
    });
    this.aoBindGen = aoBind(this.aoDummy);     // AO pass: aoTex is the target, so bind a dummy
    this.aoBindComp = aoBind(this.aoTex);      // composite pass
    if (this.offscreen) {
      this.offTex?.destroy();
      this.offTex = this.device.createTexture({ size: [w, h], format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    }

    // Box: fixed height, width follows the viewport (portrait like the reference, but works anywhere).
    const halfY = 5;
    const halfX = Math.max(1.6, Math.min(halfY * this.aspect * 0.86, 9)) * (this.aspect < 1 ? 1 : 0.92);
    const halfZ = Math.max(0.9, this.params.size * 2.3); // about two layers deep, so most shapes sit in the visible front layer
    if (!this.box || Math.abs(this.box[0] - halfX) > 0.05 || Math.abs(this.box[2] - halfZ) > 0.01) this.setBox(halfX, halfY, halfZ, 0.55);

    this.fov = (24 * Math.PI) / 180;
    const fitY = (halfY * 1.12) / Math.tan(this.fov / 2);
    const fitX = (halfX * 1.12) / (Math.tan(this.fov / 2) * this.aspect);
    this.camDist = Math.max(fitY, fitX) + this.box[2];
  }

  // ---------------- per frame ----------------

  /** Advance the simulation by dtReal seconds and draw (pass render=false to skip drawing). */
  frame(dtReal, render = true) {
    this.resize();
    const prm = this.params;
    const dt = Math.min(dtReal, 1 / 30);

    // Release particles whose pop-out finished, then run due spawns.
    for (let i = 0; i < this.capacity; i++) {
      if (this.slotDying[i] >= 0 && this.time - this.slotDying[i] > 0.32) this._free(i);
    }
    this.time += dt;
    if (this.pending.length) {
      const due = [];
      this.pending = this.pending.filter((e) => (e.t <= this.time ? (due.push(e), false) : true));
      due.sort((a, b) => a.t - b.t);
      for (const e of due) e.fn();
    }
    this.lists.forEach((l, si) => {
      if (!l.dirty) return;
      if (l.n) this.device.queue.writeBuffer(this.ids, si * this.capacity * 4, l.ids, 0, l.n);
      l.dirty = false;
    });

    const d = this.device;
    const enc = d.createCommandEncoder();
    const steps = prm.substeps;
    const h = dt / steps;
    const wg = Math.ceil(this.capacity / 64);
    const cg = Math.ceil(this.cellTotal / 64);
    if (this.aliveCount > 0) {
      for (let s = 0; s < steps; s++) {
        // One uniform buffer per substep would be needed to vary data inside one submit;
        // the only per-substep difference is shake, so we submit substeps separately.
        this._writeSim(h, s === 0 ? this.shakeImpulse : 0);
        const e = s === 0 ? enc : d.createCommandEncoder();
        const pass = e.beginComputePass();
        pass.setPipeline(this.pipes.predict); pass.setBindGroup(0, this.bgBA); pass.dispatchWorkgroups(wg);
        pass.setPipeline(this.pipes.clearGrid); pass.dispatchWorkgroups(cg);
        pass.setPipeline(this.pipes.insert); pass.setBindGroup(0, this.bgAB); pass.dispatchWorkgroups(wg);
        let inA = true;
        pass.setPipeline(this.pipes.solve);
        for (let it = 0; it < prm.iterations; it++) {
          pass.setBindGroup(0, inA ? this.bgAB : this.bgBA);
          pass.dispatchWorkgroups(wg);
          inA = !inA;
        }
        pass.setPipeline(this.pipes.finalize);
        pass.setBindGroup(0, inA ? this.bgAB : this.bgBA);
        pass.dispatchWorkgroups(wg);
        pass.end();
        if (s < steps - 1 || !render) d.queue.submit([e.finish()]);
        else this._render(e);
      }
    } else if (render) {
      this._render(enc);
    }
    this.shakeImpulse = 0;
  }

  _writeSim(h, shake) {
    const p = this.params;
    const b = new ArrayBuffer(112);
    const f = new Float32Array(b), u = new Uint32Array(b);
    f.set(this.box, 0);
    f.set([0, -p.gravity, 0, h], 4);
    f.set([p.drag, p.friction, p.faceCamera, p.popDuration], 8);
    f.set([...this.gridOrigin, this.gridCell], 12);
    u.set([...this.gridDims, this.capacity], 16);
    f.set([p.relaxation, this.time, shake, p.maxSpeed], 20);
    f.set([p.cohesion, p.spinDamping, this.uprightMask, 0], 24);
    this.device.queue.writeBuffer(this.simUniform, 0, b);
  }

  _render(enc) {
    const eye = [0, 0, this.camDist];
    const proj = perspective(this.fov, this.aspect, Math.max(0.5, this.camDist - 20), this.camDist + 20);
    const view = lookAt(eye, [0, 0, 0], [0, 1, 0]);
    const fu = new Float32Array(40);
    fu.set(mul(proj, view), 0);
    fu.set([...eye, 1 / (1 + this.params.collisionOffset)], 16);
    const L = [-0.45, 0.75, 0.65];
    fu.set([...L, this.params.aoStrength], 20);
    fu.set([...this.bg[0], this.box[2]], 24);
    fu.set([...this.bg[1], this.params.size * 1.3], 28);
    fu.set([this.params.envIntensity, (this.params.envRotation * Math.PI) / 180, this.params.coat, this.envMaxLod], 32);
    this.device.queue.writeBuffer(this.frameUniform, 0, fu);

    const target = this.offscreen ? this.offTex : this.ctx.getCurrentTexture();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: this.msaa.createView(),
        resolveTarget: target.createView(),
        loadOp: 'clear', storeOp: 'discard', clearValue: { r: 0.95, g: 0.93, b: 0.95, a: 1 },
      }],
      depthStencilAttachment: { view: this.depth.createView(), depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store' },
    });
    pass.setBindGroup(0, this.renderBind);
    pass.setPipeline(this.bgPipe);
    pass.draw(3);
    pass.setPipeline(this.shapePipe);
    pass.setVertexBuffer(0, this.vbuf);
    pass.setIndexBuffer(this.ibuf, 'uint32');
    this.lists.forEach((l, si) => {
      if (!l.n) return;
      const dr = this.draws[si];
      pass.drawIndexed(dr.indexCount, l.n, dr.firstIndex, dr.baseVertex, si * this.capacity);
    });
    pass.end();

    // Occlusion layer: half-res SSAO from the scene depth, then multiplied onto the frame.
    if (this.params.occlusion > 0) {
      const au = new Float32Array(40);
      au.set(proj, 0);
      au.set(invert(proj), 16);
      au.set([this.width, this.height, this.aoSize[0], this.aoSize[1]], 32);
      au.set([this.params.occlusionRadius, this.params.occlusion, 0.1, 0], 36);
      this.device.queue.writeBuffer(this.aoUniform, 0, au);
      const ap = enc.beginRenderPass({ colorAttachments: [{ view: this.aoTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 1, g: 1, b: 1, a: 1 } }] });
      ap.setPipeline(this.aoPipe);
      ap.setBindGroup(0, this.aoBindGen);
      ap.draw(3);
      ap.end();
      const cp = enc.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'load', storeOp: 'store' }] });
      cp.setPipeline(this.compositePipe);
      cp.setBindGroup(0, this.aoBindComp);
      cp.draw(3);
      cp.end();
    }
    const cap = this._capture;
    let readback = null;
    if (cap) {
      this._capture = null;
      const bpr = Math.ceil((this.width * 4) / 256) * 256;
      readback = this.device.createBuffer({ size: bpr * this.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      enc.copyTextureToBuffer({ texture: target }, { buffer: readback, bytesPerRow: bpr }, [this.width, this.height]);
      cap.bpr = bpr;
    }
    this.device.queue.submit([enc.finish()]);
    if (cap) {
      const { width, height, format } = this;
      readback.mapAsync(GPUMapMode.READ).then(() => {
        const src = new Uint8Array(readback.getMappedRange());
        const rgba = new Uint8ClampedArray(width * height * 4);
        const bgra = format === 'bgra8unorm';
        for (let y = 0; y < height; y++)
          for (let x = 0; x < width; x++) {
            const s = y * cap.bpr + x * 4, d = (y * width + x) * 4;
            rgba[d] = src[s + (bgra ? 2 : 0)]; rgba[d + 1] = src[s + 1]; rgba[d + 2] = src[s + (bgra ? 0 : 2)]; rgba[d + 3] = 255;
          }
        readback.destroy();
        cap.resolve(new ImageData(rgba, width, height));
      });
    }
  }

  /** Debug/test: read particle state back. Returns [{ pos, r, q, shape }] for live slots. */
  async readParticles() {
    const size = this.capacity * BYTES;
    const rb = this.device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.particles, 0, rb, 0, size);
    this.device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const f = new Float32Array(rb.getMappedRange().slice(0));
    rb.destroy();
    const out = [];
    for (let i = 0; i < this.capacity; i++) {
      if (this.slotShape[i] < 0 || f[i * WORDS + 3] <= 0) continue;
      const o = i * WORDS;
      out.push({ pos: [f[o], f[o + 1], f[o + 2]], r: f[o + 3] * f[o + 22], q: [f[o + 8], f[o + 9], f[o + 10], f[o + 11]], shape: this.slotShape[i] });
    }
    return out;
  }

  /** Read back the next rendered frame as ImageData (for tests, thumbnails, recording). */
  capture() {
    return new Promise((resolve) => { this._capture = { resolve }; });
  }
}
