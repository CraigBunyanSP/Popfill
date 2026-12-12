// Procedural "soft clay" shapes.
//
// Every shape is a puffy extrusion of a star-shaped 2D outline r(theta),
// optionally with a bead in the middle (the flower centre). Meshes are
// normalised so the physics collision sphere has radius 1; the outline
// reaches a little past that so neighbours visually interlock when packed.
//
// To add a shape: push an entry into SHAPES with an `outline(theta)` that
// returns a radius (any scale; it is normalised), plus optional options.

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
export function buildShapeMesh(shape, { segU = 72, segV = 16 } = {}) {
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
