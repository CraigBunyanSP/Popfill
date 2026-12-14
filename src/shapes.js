// Procedural "soft clay" shapes.
//
// Every shape is a puffy extrusion of a star-shaped 2D outline r(theta),
// optionally with a bead in the middle (the flower centre). Meshes are
// normalised so the physics collision sphere has radius 1; the outline
// reaches a little past that so neighbours visually interlock when packed.
//
// To add a shape: push an entry into SHAPES with an `outline(theta)` that
// returns a radius (any scale; it is normalised), plus optional options.

import { LOGO_SDF } from './logo-sdf.js';

const TAU = Math.PI * 2;

// ---------- outline builders ----------

/** Round petals: n circles of radius `a` placed at distance `c`, unioned with a centre disc. */
export function petals(n, { c = 0.55, a = 0.45, core = 0.35 } = {}) {
  const step = TAU / n;
  const f = (t) => {
    const d = ((t % step) + step) % step;
    const delta = d > step / 2 ? d - step : d;
    const s = c * Math.sin(delta);
    let r = core;
    if (Math.abs(s) <= a) r = Math.max(r, c * Math.cos(delta) + Math.sqrt(a * a - s * s));
    return r;
  };
  // 1 along each petal's centre line, 0 between petals: used to raise a soft ridge (faceted clay look).
  f.ridge = (t) => Math.pow(Math.abs(Math.cos((n * t) / 2)), 2);
  return f;
}

/** Pointy star with n arms. */
export function star(n, inner = 0.5) {
  const f = (t) => inner + (1 - inner) * Math.pow(Math.abs(Math.cos((n * t) / 2)), 1.6);
  f.ridge = (t) => Math.pow(Math.abs(Math.cos((n * t) / 2)), 2);
  return f;
}

/** Outline from a closed polygon that is star-shaped around (cx, cy). Optional circular blur rounds corners. */
export function polygonOutline(points, { cx = 0, cy = 0, blur = 6, samples = 360 } = {}) {
  const table = new Float32Array(samples);
  for (let s = 0; s < samples; s++) {
    const t = (s / samples) * TAU;
    const dx = Math.cos(t), dy = Math.sin(t);
    let best = 0;
    for (let i = 0; i < points.length; i++) {
      const [ax, ay] = points[i];
      const [bx, by] = points[(i + 1) % points.length];
      // Ray (cx,cy)+k*(dx,dy) vs segment a->b.
      const ex = bx - ax, ey = by - ay;
      const den = dx * ey - dy * ex;
      if (Math.abs(den) < 1e-9) continue;
      const k = ((ax - cx) * ey - (ay - cy) * ex) / den;
      const u = ((ax - cx) * dy - (ay - cy) * dx) / den;
      if (k > 0 && u >= 0 && u <= 1) best = Math.max(best, k);
    }
    table[s] = best;
  }
  // Circular box blur to soften corners.
  let out = table;
  for (let pass = 0; pass < 2 && blur > 0; pass++) {
    const next = new Float32Array(samples);
    for (let s = 0; s < samples; s++) {
      let acc = 0;
      for (let k = -blur; k <= blur; k++) acc += out[(s + k + samples) % samples];
      next[s] = acc / (2 * blur + 1);
    }
    out = next;
  }
  return (t) => {
    const f = ((((t % TAU) + TAU) % TAU) / TAU) * samples;
    const i = Math.floor(f), w = f - i;
    return out[i % samples] * (1 - w) + out[(i + 1) % samples] * w;
  };
}

function heartPoints(n = 160) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * TAU;
    pts.push([16 * Math.sin(t) ** 3, 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)]);
  }
  return pts;
}

// ---------- registry ----------

export const SHAPES = [
  // Seymourpowell roundel on a filled disc, built from a baked distance field (see scripts/bake-logo.py).
  // Embossed: ring and letters raised out of the disc, one colour.
  { id: 'roundel', label: 'SP emboss', sdf: LOGO_SDF, backing: true, depth: 0.24, raise: 0.1, bevel: 0.08, reach: 1.05, upright: true },
  // Colour split: flat face, ring and letters in the second (centre) colour.
  { id: 'split', label: 'SP split', sdf: LOGO_SDF, backing: true, depth: 0.24, raise: 0, twoTone: true, bevel: 0.08, reach: 1.05, upright: true },
  // The bare logo extruded with its holes open.
  { id: 'open', label: 'SP open', sdf: LOGO_SDF, depth: 0.2, bevel: 0.075, reach: 1.05, upright: true },
  { id: 'daisy', label: 'Daisy', outline: petals(5, { c: 0.56, a: 0.44 }), thickness: 0.46, cup: 0.1, bead: 0.31, ridge: 0.14 },
  { id: 'blossom', label: 'Blossom', outline: petals(6, { c: 0.6, a: 0.36, core: 0.4 }), thickness: 0.4, cup: 0.16, bead: 0.28, ridge: 0.12 },
  { id: 'clover', label: 'Clover', outline: petals(4, { c: 0.5, a: 0.5 }), thickness: 0.48, cup: 0.08, bead: 0.31, ridge: 0.16 },
  { id: 'star', label: 'Star', outline: star(5, 0.48), thickness: 0.46, cup: 0.0, bead: 0, ridge: 0.22 },
  { id: 'heart', label: 'Heart', outline: polygonOutline(heartPoints(), { cx: 0, cy: -3, blur: 3 }), thickness: 0.5, cup: 0.0, bead: 0 },
  {
    id: 'bow', label: 'Bow',
    outline: polygonOutline([[-1, 0.75], [0, 0.18], [1, 0.75], [1, -0.75], [0, -0.18], [-1, -0.75]], { blur: 10 }),
    thickness: 0.44, cup: -0.08, bead: 0.27,
  },
  { id: 'bead', label: 'Bead', outline: () => 1, thickness: 0.92, cup: 0, bead: 0, exponent: 1, reach: 1.0 },
];

export const shapeIndex = (id) => SHAPES.findIndex((s) => s.id === id);

// ---------- mesh generation ----------

const spow = (x, e) => Math.sign(x) * Math.pow(Math.abs(x), e);

/**
 * Build an interleaved mesh: [px,py,pz, nx,ny,nz, part, ao] per vertex.
 * part 0 = body (petal colour), 1 = bead (centre colour).
 */
export function buildShapeMesh(shape, opts = {}) {
  const mesh = shape.sdf ? buildSdfMesh(shape, opts) : buildOutlineMesh(shape, opts);
  return fitUnitSphere(mesh);
}

/**
 * Scale a mesh so its true 3D bounding sphere (about the origin) has radius 1.
 * The collider is a sphere of radius r, and the renderer draws the mesh at
 * r / (1 + collisionOffset), so the visible shape always sits inside its collider
 * with a margin that absorbs the solver's small residual overlaps.
 */
function fitUnitSphere(mesh) {
  const v = mesh.vertices;
  let m = 0;
  for (let i = 0; i < v.length; i += 8) m = Math.max(m, Math.hypot(v[i], v[i + 1], v[i + 2]));
  for (let i = 0; i < v.length; i += 8) { v[i] /= m; v[i + 1] /= m; v[i + 2] /= m; }
  mesh.boundRadius = m;
  return mesh;
}

/** Decode a baked SDF into a bilinear sampler f(x, y) in logo units (outer radius 1, negative inside). */
export function sdfSampler({ size, extent, range, data }) {
  const bin = atob(data);
  const g = new Float32Array(size * size);
  for (let i = 0; i < g.length; i++) g[i] = ((bin.charCodeAt(i) - 127.5) / 127.5) * range;
  return (x, y) => {
    const fx = ((x + extent) / (2 * extent)) * (size - 1);
    const fy = ((y + extent) / (2 * extent)) * (size - 1);
    if (fx < 0 || fy < 0 || fx > size - 1 || fy > size - 1) return range;
    const i = Math.min(size - 2, Math.floor(fx)), j = Math.min(size - 2, Math.floor(fy));
    const u = fx - i, v = fy - j;
    const a = g[j * size + i], b = g[j * size + i + 1], c = g[(j + 1) * size + i], d = g[(j + 1) * size + i + 1];
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
  };
}

/**
 * Extrude a 2D distance field: front and back height sheets with a rounded bevel,
 * meeting at the outline. Grid vertices just outside the shape are snapped onto
 * the zero contour, so the silhouette is smooth even on a coarse grid.
 */
function buildSdfMesh(shape, { grid = shape.backing ? (shape.twoTone ? 48 : 96) : 76 } = {}) {
  const { sdf, depth = 0.15, bevel = 0.07, reach = 1.12, backing = false, raise = 0.08, twoTone = false } = shape;
  const logo = sdfSampler(sdf);
  // Silhouette field: the logo itself, or a disc behind it for the badge variant.
  const f = backing ? (x, y) => Math.hypot(x, y) - 1 : logo;
  const ext = sdf.extent, n = grid;
  const step = (2 * ext) / n;
  const P = []; // per grid vertex: [x, y, d]
  for (let j = 0; j <= n; j++)
    for (let i = 0; i <= n; i++) {
      let x = -ext + i * step, y = -ext + j * step, d = f(x, y);
      P.push([x, y, d]);
    }
  const at = (i, j) => j * (n + 1) + i;
  const keep = [];
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const c = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
      if (c.some((k) => P[k][2] < 0)) keep.push(c);
    }
  // Snap used outside vertices onto the contour (two Newton steps along the gradient).
  const used = new Set(keep.flat());
  const e = step * 0.25;
  for (const k of used) {
    let [x, y, d] = P[k];
    if (d < 0) continue;
    for (let it = 0; it < 3; it++) {
      const gx = (f(x + e, y) - f(x - e, y)) / (2 * e), gy = (f(x, y + e) - f(x, y - e)) / (2 * e);
      const gl = Math.hypot(gx, gy) || 1;
      d = f(x, y);
      x -= (gx / gl) * d; y -= (gy / gl) * d;
    }
    P[k] = [x, y, 0];
  }
  const round = (d, b) => { const s = Math.min(1, Math.max(0, -d / b)); return Math.sqrt(1 - (1 - s) * (1 - s)); };
  const height = (d, x, y) => depth * round(d, bevel) + (backing ? raise * round(logo(x, y), 0.03) : 0);
  const pos = [], ao = [], idx = [], part = [];
  const remap = new Map();
  const vert = (k, side) => {
    const key = k * 2 + (side > 0 ? 0 : 1);
    if (remap.has(key)) return remap.get(key);
    const [x, y, d] = P[k];
    const id = pos.length / 3;
    const h = side > 0 ? height(d, x, y) : depth * round(d, bevel);
    pos.push(x * reach, y * reach, side * h * reach);
    // part 2 = the fragment shader splits colour along the logo outline (front face only).
    part.push(twoTone && side > 0 ? 2 : 0);
    ao.push((0.8 + 0.2 * Math.min(1, -d / bevel)) * (backing && raise > 0 && side > 0 && logo(x, y) > 0 ? 0.82 + 0.18 * Math.min(1, logo(x, y) / 0.04) : 1));
    remap.set(key, id);
    return id;
  };
  for (const [a, b, c, d] of keep) {
    // Split along the shorter diagonal-ish: use the diagonal whose ends are deeper inside.
    const diagAC = P[a][2] + P[c][2] < P[b][2] + P[d][2];
    for (const side of [1, -1]) {
      const A = vert(a, side), B = vert(b, side), C = vert(c, side), D = vert(d, side);
      const tris = diagAC ? [[A, B, C], [A, C, D]] : [[A, B, D], [B, C, D]];
      for (const t of tris) side > 0 ? idx.push(t[0], t[1], t[2]) : idx.push(t[0], t[2], t[1]);
    }
  }
  return finishMesh(pos, part, ao, idx);
}

function finishMesh(pos, part, ao, idx) {
  const nVerts = pos.length / 3;
  const nrm = new Float32Array(nVerts * 3);
  for (let i = 0; i < idx.length; i += 3) {
    const [a, b, c] = [idx[i], idx[i + 1], idx[i + 2]];
    const e1 = [pos[b * 3] - pos[a * 3], pos[b * 3 + 1] - pos[a * 3 + 1], pos[b * 3 + 2] - pos[a * 3 + 2]];
    const e2 = [pos[c * 3] - pos[a * 3], pos[c * 3 + 1] - pos[a * 3 + 1], pos[c * 3 + 2] - pos[a * 3 + 2]];
    const nn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    for (const k of [a, b, c]) { nrm[k * 3] += nn[0]; nrm[k * 3 + 1] += nn[1]; nrm[k * 3 + 2] += nn[2]; }
  }
  const data = new Float32Array(nVerts * 8);
  for (let i = 0; i < nVerts; i++) {
    const nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
    const l = Math.hypot(nx, ny, nz) || 1;
    data.set([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], nx / l, ny / l, nz / l, part[i], ao[i]], i * 8);
  }
  return { vertices: data, indices: new Uint32Array(idx) };
}

function buildOutlineMesh(shape, { segU = 72, segV = 16 } = {}) {
  const { outline, thickness = 0.35, cup = 0, bead = 0, exponent = 0.4, reach = 1.18, rot = 0, ridge = 0 } = shape;

  // Normalise the outline so its max radius == reach.
  let maxR = 0;
  for (let i = 0; i < 720; i++) maxR = Math.max(maxR, outline((i / 720) * TAU));
  const R = (t) => (outline(t + rot) / maxR) * reach;

  const pos = [], part = [], ao = [], idx = [];
  const ring = segU;
  // Body: superellipsoid-ish puff. Row 0 = top pole, row segV = bottom pole.
  for (let v = 0; v <= segV; v++) {
    const phi = (v / segV) * Math.PI;
    const sp = spow(Math.sin(phi), exponent);
    const cp = spow(Math.cos(phi), exponent);
    for (let u = 0; u < ring; u++) {
      const t = (u / ring) * TAU;
      const r = R(t) * sp;
      const rho = r / reach;
      let z = thickness * cp + cup * rho * rho;
      // Raised ridge along each petal on the top face: gives the chunky, faceted clay read.
      if (ridge && outline.ridge && cp > 0) z += ridge * outline.ridge(t + rot) * Math.sin(Math.PI * Math.min(1, rho * 1.05)) * cp;
      pos.push(r * Math.cos(t), r * Math.sin(t), z);
      part.push(0);
      // Darker where petals meet the centre and on the underside.
      const under = cp < 0 ? 0.82 : 1;
      ao.push((0.62 + 0.38 * smooth(0.05, 0.55, rho)) * under);
    }
  }
  for (let v = 0; v < segV; v++)
    for (let u = 0; u < ring; u++) {
      const a = v * ring + u, b = v * ring + ((u + 1) % ring);
      const c = a + ring, d = b + ring;
      idx.push(a, c, b, b, c, d);
    }
  const bodyVerts = pos.length / 3;

  // Bead (sphere) sitting in the middle of the top face.
  if (bead > 0) {
    const bu = 24, bv = 12, base = pos.length / 3;
    const bz = thickness * 0.8;
    for (let v = 0; v <= bv; v++) {
      const phi = (v / bv) * Math.PI;
      for (let u = 0; u < bu; u++) {
        const t = (u / bu) * TAU;
        const x = Math.sin(phi) * Math.cos(t), y = Math.sin(phi) * Math.sin(t), z = Math.cos(phi);
        pos.push(x * bead, y * bead, bz + z * bead * 0.85);
        part.push(1);
        ao.push(0.7 + 0.3 * smooth(-0.6, 0.6, z));
      }
    }
    for (let v = 0; v < bv; v++)
      for (let u = 0; u < bu; u++) {
        const a = base + v * bu + u, b = base + v * bu + ((u + 1) % bu);
        idx.push(a, a + bu, b, b, a + bu, b + bu);
      }
  }

  // Smooth normals from faces.
  const nVerts = pos.length / 3;
  const nrm = new Float32Array(nVerts * 3);
  for (let i = 0; i < idx.length; i += 3) {
    const [a, b, c] = [idx[i], idx[i + 1], idx[i + 2]];
    const e1 = [pos[b * 3] - pos[a * 3], pos[b * 3 + 1] - pos[a * 3 + 1], pos[b * 3 + 2] - pos[a * 3 + 2]];
    const e2 = [pos[c * 3] - pos[a * 3], pos[c * 3 + 1] - pos[a * 3 + 1], pos[c * 3 + 2] - pos[a * 3 + 2]];
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    for (const k of [a, b, c]) { nrm[k * 3] += n[0]; nrm[k * 3 + 1] += n[1]; nrm[k * 3 + 2] += n[2]; }
  }
  // Pole rows of the body get exact normals.
  for (let u = 0; u < ring; u++) {
    nrm.set([0, 0, 1], u * 3);
    nrm.set([0, 0, -1], (segV * ring + u) * 3);
  }
  const data = new Float32Array(nVerts * 8);
  for (let i = 0; i < nVerts; i++) {
    let nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
    const l = Math.hypot(nx, ny, nz) || 1;
    // Winding is outward for both parts; flip if a normal points inward (keeps lighting robust).
    const px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2] - (i >= bodyVerts ? thickness * 0.8 : 0);
    const sign = nx * px + ny * py + nz * pz < 0 && i >= bodyVerts ? -1 : 1;
    data.set([px, py, pos[i * 3 + 2], (sign * nx) / l, (sign * ny) / l, (sign * nz) / l, part[i], ao[i]], i * 8);
  }
  return { vertices: data, indices: new Uint32Array(idx) };
}

function smooth(a, b, x) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Draw a flat silhouette of a shape into a 2D canvas context (used for UI chips). */
export function drawShapeIcon(ctx, shape, cx, cy, size, fill, centre) {
  if (shape.sdf) {
    const f = sdfSampler(shape.sdf);
    const img = ctx.getImageData(cx - size, cy - size, size * 2, size * 2);
    const rgb = [1, 3, 5].map((o) => parseInt(fill.slice(o, o + 2), 16));
    for (let y = 0; y < size * 2; y++)
      for (let x = 0; x < size * 2; x++) {
        const px = (x + 0.5) / size - 1, py = 1 - (y + 0.5) / size;
        const d = f(px, py);
        const a = Math.min(1, Math.max(0, 0.5 - d * size));
        const o = (y * size * 2 + x) * 4;
        if (shape.backing) {
          const disc = Math.min(1, Math.max(0, 0.5 - (Math.hypot(px, py) - 1) * size));
          const c2 = [1, 3, 5].map((k) => parseInt(centre.slice(k, k + 2), 16));
          img.data.set([...rgb.map((v, k) => Math.round(v + (c2[k] - v) * a * (shape.twoTone ? 1 : 0.35))), Math.round(disc * 255)], o);
        } else img.data.set([...rgb, Math.round(a * 255)], o);
      }
    ctx.putImageData(img, cx - size, cy - size);
    return;
  }
  const { outline, rot = 0, bead = 0 } = shape;
  let maxR = 0;
  for (let i = 0; i < 360; i++) maxR = Math.max(maxR, outline((i / 360) * TAU));
  ctx.beginPath();
  for (let i = 0; i <= 180; i++) {
    const t = (i / 180) * TAU;
    const r = (outline(t + rot) / maxR) * size;
    const x = cx + r * Math.cos(t), y = cy - r * Math.sin(t);
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  if (bead > 0) {
    ctx.beginPath();
    ctx.arc(cx, cy, size * bead * 0.85, 0, TAU);
    ctx.fillStyle = centre;
    ctx.fill();
  }
}
