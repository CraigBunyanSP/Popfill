// WGSL for the GPU particle solver and the clay renderer.

export const MAX_PER_CELL = 32;

const COMMON = /* wgsl */ `
struct Particle {
  x:   vec4f,  // position xyz, base radius (0 = free slot)
  v:   vec4f,  // velocity xyz, age (s)
  q:   vec4f,  // orientation quaternion
  w:   vec4f,  // angular velocity xyz, death age (<0 = alive)
  col: vec4u,  // petal rgba8, centre rgba8, shape index, seed
  ex:  vec4f,  // crowding, contacts, current pop scale, parent index (<0 none)
};

fn qrot(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

fn hash(n: u32) -> u32 {
  var x = n;
  x ^= x >> 16u; x *= 0x7feb352du;
  x ^= x >> 15u; x *= 0x846ca68bu;
  x ^= x >> 16u;
  return x;
}
fn rand3(seed: u32) -> vec3f {
  return vec3f(f32(hash(seed)), f32(hash(seed ^ 0x9e3779b9u)), f32(hash(seed + 0x632be5abu))) / 4294967295.0 * 2.0 - 1.0;
}
`;

export const SIM_WGSL = /* wgsl */ `
${COMMON}
const MAX_PER_CELL: u32 = ${MAX_PER_CELL}u;

struct Sim {
  box: vec4f,        // half extents xyz, corner radius
  gravity: vec4f,    // xyz, dt
  p0: vec4f,         // drag, friction, faceCamera, popDuration
  grid: vec4f,       // origin xyz, cell size
  dims: vec4u,       // nx, ny, nz, capacity
  p1: vec4f,         // relaxation, time, shake impulse, max speed
  p2: vec4f,         // cohesion, spin damping, -, -
};

@group(0) @binding(0) var<uniform> sim: Sim;
@group(0) @binding(1) var<storage, read_write> P: array<Particle>;
@group(0) @binding(2) var<storage, read> predIn: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> predOut: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> cellCount: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> cellItems: array<u32>;

fn popScale(age: f32, deathAge: f32) -> f32 {
  // Damped spring from 0 -> 1 with ~12% overshoot: the "pop".
  let t = max(age, 0.0) / sim.p0.w;
  var s = 1.0 - exp(-6.0 * t) * cos(9.0 * t);
  if (deathAge >= 0.0) {
    // Ease-in-back shrink: swell slightly, then vanish.
    let k = clamp((age - deathAge) / 0.3, 0.0, 1.0);
    s *= 1.0 - (2.70158 * k * k * k - 1.70158 * k * k);
  }
  return max(s, 0.0);
}

fn cellCoord(p: vec3f) -> vec3i {
  let c = vec3i(floor((p - sim.grid.xyz) / sim.grid.w));
  return clamp(c, vec3i(0), vec3i(sim.dims.xyz) - vec3i(1));
}
fn cellId(c: vec3i) -> u32 {
  return u32(c.x) + sim.dims.x * (u32(c.y) + sim.dims.y * u32(c.z));
}

fn boxSdf(p: vec3f) -> f32 {
  let b = sim.box.xyz - vec3f(sim.box.w);
  let q = abs(p) - b;
  return length(max(q, vec3f(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0) - sim.box.w;
}
fn boxGrad(p: vec3f) -> vec3f {
  let e = 0.002;
  return normalize(vec3f(
    boxSdf(p + vec3f(e, 0, 0)) - boxSdf(p - vec3f(e, 0, 0)),
    boxSdf(p + vec3f(0, e, 0)) - boxSdf(p - vec3f(0, e, 0)),
    boxSdf(p + vec3f(0, 0, e)) - boxSdf(p - vec3f(0, 0, e))) + vec3f(1e-7));
}

@compute @workgroup_size(64)
fn predict(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= sim.dims.w) { return; }
  var p = P[i];
  if (p.x.w <= 0.0) { predOut[i] = vec4f(0.0, -1e4, 0.0, 0.0); return; }
  let dt = sim.gravity.w;

  // First step after a "sprout" spawn: position/velocity are relative to the parent.
  if (p.ex.w >= 0.0) {
    let par = P[u32(p.ex.w)];
    if (par.x.w > 0.0) {
      p.x = vec4f(p.x.xyz + par.x.xyz, p.x.w);
      p.v = vec4f(p.v.xyz + par.v.xyz, p.v.w);
    }
    p.ex.w = -1.0;
  }

  p.v.w += dt;
  let s = popScale(p.v.w, p.w.w);
  var v = p.v.xyz + sim.gravity.xyz * dt;
  if (sim.p1.z > 0.0) {
    v += (rand3(p.col.w * 747796405u + u32(sim.p1.y * 977.0)) + vec3f(0.0, 0.7, 0.4)) * sim.p1.z;
    p.w = vec4f(p.w.xyz + rand3(p.col.w + 17u) * sim.p1.z * 2.0, p.w.w);
  }
  v *= 1.0 / (1.0 + sim.p0.x * dt);
  let sp = length(v);
  if (sp > sim.p1.w) { v *= sim.p1.w / sp; }
  p.v = vec4f(v, p.v.w);
  p.ex.z = s;
  P[i] = p;
  predOut[i] = vec4f(p.x.xyz + v * dt, p.x.w * s);
}

@compute @workgroup_size(64)
fn clearGrid(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x < sim.dims.x * sim.dims.y * sim.dims.z) { atomicStore(&cellCount[gid.x], 0u); }
}

@compute @workgroup_size(64)
fn insert(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= sim.dims.w) { return; }
  if (P[i].x.w <= 0.0) { return; }
  let c = cellId(cellCoord(predIn[i].xyz));
  let slot = atomicAdd(&cellCount[c], 1u);
  if (slot < MAX_PER_CELL) { cellItems[c * MAX_PER_CELL + slot] = i; }
}

@compute @workgroup_size(64)
fn solve(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= sim.dims.w) { return; }
  let pi = predIn[i];
  if (P[i].x.w <= 0.0) { predOut[i] = pi; return; }

  var corr = vec3f(0.0);
  var n = 0.0;
  let c0 = cellCoord(pi.xyz);
  let dims = vec3i(sim.dims.xyz);
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let c = c0 + vec3i(dx, dy, dz);
        if (any(c < vec3i(0)) || any(c >= dims)) { continue; }
        let id = cellId(c);
        let cnt = min(atomicLoad(&cellCount[id]), MAX_PER_CELL);
        for (var k = 0u; k < cnt; k++) {
          let j = cellItems[id * MAX_PER_CELL + k];
          if (j == i) { continue; }
          let pj = predIn[j];
          let d = pi.xyz - pj.xyz;
          let d2 = dot(d, d);
          let rr = pi.w + pj.w;
          let reach = rr * 1.15;
          if (d2 < reach * reach) {
            let dist = sqrt(d2);
            var dir = d / max(dist, 1e-6);
            if (dist < 1e-5) { dir = normalize(rand3(i * 9781u + j) + vec3f(1e-4)); }
            if (dist < rr) {
              corr += dir * (rr - dist) * 0.5;
              n += 1.0;
            } else {
              // Gentle cohesion so blooms clump like the reference.
              corr -= dir * (dist - rr) * 0.5 * sim.p2.x;
            }
          }
        }
      }
    }
  }
  var np = pi.xyz + corr * min(1.0, sim.p1.x / max(n, 1.0));
  let sd = boxSdf(np) + pi.w;
  if (sd > 0.0) { np -= boxGrad(np) * sd; }
  predOut[i] = vec4f(np, pi.w);
}

fn qmul(a: vec4f, b: vec4f) -> vec4f {
  return vec4f(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz));
}

@compute @workgroup_size(64)
fn finalize(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= sim.dims.w) { return; }
  var p = P[i];
  if (p.x.w <= 0.0) { return; }
  let dt = sim.gravity.w;
  let pf = predIn[i];
  var v = (pf.xyz - p.x.xyz) / dt;

  // Contacts and crowding (crowding drives instance ambient occlusion).
  var contacts = 0.0;
  var crowd = 0.0;
  let c0 = cellCoord(pf.xyz);
  let dims = vec3i(sim.dims.xyz);
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let c = c0 + vec3i(dx, dy, dz);
        if (any(c < vec3i(0)) || any(c >= dims)) { continue; }
        let id = cellId(c);
        let cnt = min(atomicLoad(&cellCount[id]), MAX_PER_CELL);
        for (var k = 0u; k < cnt; k++) {
          let j = cellItems[id * MAX_PER_CELL + k];
          if (j == i) { continue; }
          let pj = predIn[j];
          let dist = distance(pf.xyz, pj.xyz);
          let rr = pf.w + pj.w;
          if (dist < rr * 1.03) { contacts += 1.0; }
          crowd += 1.0 - smoothstep(rr * 0.8, rr * 1.6, dist);
        }
      }
    }
  }
  if (boxSdf(pf.xyz) + pf.w > -0.03) { contacts += 1.0; }

  var w = p.w.xyz;
  if (contacts > 0.0) {
    v *= 1.0 - sim.p0.y;
    w *= 1.0 - sim.p2.y;
    // Settle with the face toward the viewer (+z), like flowers pressed against glass.
    let nrm = qrot(p.q, vec3f(0.0, 0.0, 1.0));
    w += cross(nrm, vec3f(0.0, 0.0, 1.0)) * sim.p0.z * 40.0 * dt;
  } else {
    w *= 1.0 - sim.p2.y * 0.08;
  }
  let sp = length(v);
  if (sp > sim.p1.w) { v *= sim.p1.w / sp; }

  var q = p.q + 0.5 * dt * qmul(vec4f(w, 0.0), p.q);
  q = normalize(q);

  p.x = vec4f(pf.xyz, p.x.w);
  p.v = vec4f(v, p.v.w);
  p.q = q;
  p.w = vec4f(w, p.w.w);
  p.ex.x = crowd;
  p.ex.y = contacts;
  P[i] = p;
}
`;

export const RENDER_WGSL = /* wgsl */ `
${COMMON}

struct Frame {
  viewProj: mat4x4f,
  eye: vec4f,        // camera position, time
  light: vec4f,      // key light dir, ao strength
  bgTop: vec4f,      // linear rgb, front plane z
  bgBottom: vec4f,   // linear rgb, depth fade
};

@group(0) @binding(0) var<uniform> F: Frame;
@group(0) @binding(1) var<storage, read> P: array<Particle>;
@group(0) @binding(2) var<storage, read> ids: array<u32>;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) n: vec3f,
  @location(1) wp: vec3f,
  @location(2) col: vec3f,
  @location(3) ao: f32,
};

fn toLinear(c: vec3f) -> vec3f { return pow(c, vec3f(2.2)); }

@vertex
fn vsMain(@location(0) pos: vec3f, @location(1) nrm: vec3f, @location(2) attr: vec2f,
          @builtin(instance_index) inst: u32) -> VOut {
  let p = P[ids[inst]];
  let r = p.x.w * p.ex.z;
  let wp = qrot(p.q, pos * r) + p.x.xyz;
  var o: VOut;
  o.pos = F.viewProj * vec4f(wp, 1.0);
  o.wp = wp;
  o.n = qrot(p.q, nrm);
  let petal = toLinear(unpack4x8unorm(p.col.x).rgb);
  let centre = toLinear(unpack4x8unorm(p.col.y).rgb);
  // Tiny per-instance tint jitter so repeated colours don't look flat.
  let j = (f32(hash(p.col.w) & 255u) / 255.0 - 0.5) * 0.06;
  o.col = max(mix(petal, centre, attr.x) * (1.0 + j), vec3f(0.0));
  // Occlusion: baked mesh AO, local crowding, and depth behind the front layer.
  let crowd = clamp((p.ex.x - 3.0) / 9.0, 0.0, 1.0);
  // Only shapes buried in a pile get the deep-gap darkening; floating ones stay bright.
  let buried = clamp((p.ex.x - 5.0) / 5.0, 0.0, 1.0);
  let behind = clamp((F.bgTop.w - (wp.z + r)) / max(F.bgBottom.w, 1e-3), 0.0, 1.0) * buried;
  o.ao = attr.y * mix(1.0, 0.7, crowd * F.light.w) * mix(1.0, 0.16, behind * F.light.w);
  return o;
}

@fragment
fn fsMain(in: VOut, @builtin(front_facing) ff: bool) -> @location(0) vec4f {
  var N = normalize(in.n);
  if (!ff) { N = -N; }
  let V = normalize(F.eye.xyz - in.wp);
  let L = normalize(F.light.xyz);
  let L2 = normalize(vec3f(0.7, -0.1, 0.6));

  let ndl = dot(N, L);
  let wrap = 0.3;
  let diff = pow(clamp((ndl + wrap) / (1.0 + wrap), 0.0, 1.0), 1.4);
  let fill = clamp((dot(N, L2) + 0.6) / 1.6, 0.0, 1.0);
  // Subsurface-ish warm band near the terminator (clay / soft plastic).
  let sss = smoothstep(-0.5, 0.1, ndl) * (1.0 - smoothstep(0.1, 0.7, ndl));
  let sky = vec3f(1.0, 0.97, 1.0);
  let ground = vec3f(0.75, 0.68, 0.72);
  let hemi = mix(ground, sky, N.y * 0.5 + 0.5);

  let H = normalize(L + V);
  let spec = pow(max(dot(N, H), 0.0), 28.0) * 0.10;
  let fres = pow(1.0 - max(dot(N, V), 0.0), 3.0);

  let c = in.col;
  var col = c * (diff * 0.95 + fill * 0.12) * vec3f(1.0, 0.98, 0.96)
          + c * hemi * 0.2
          + sqrt(c) * c * sss * 0.3;
  col *= in.ao;
  col += vec3f(spec) * in.ao;
  col = mix(col, F.bgTop.rgb, fres * 0.18);

  // Gentle filmic shoulder, then sRGB encode.
  col = col / (1.0 + col * 0.12) * 1.06;
  return vec4f(pow(clamp(col, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2)), 1.0);
}

// ---- background: soft vertical gradient + vignette ----
struct BgOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex
fn vsBg(@builtin(vertex_index) i: u32) -> BgOut {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0;
  var o: BgOut;
  o.pos = vec4f(xy, 0.0, 1.0);
  o.uv = xy * 0.5 + 0.5;
  return o;
}

@fragment
fn fsBg(in: BgOut) -> @location(0) vec4f {
  var c = mix(F.bgBottom.rgb, F.bgTop.rgb, smoothstep(0.0, 1.0, in.uv.y));
  let d = length((in.uv - 0.5) * vec2f(1.0, 0.8));
  c *= 1.0 - 0.10 * smoothstep(0.35, 0.95, d);
  return vec4f(pow(c, vec3f(1.0 / 2.2)), 1.0);
}
`;
