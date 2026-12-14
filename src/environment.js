// HDRI environment: an equirectangular float image with a CPU-built mip chain,
// uploaded as rgba16float. Lower mips stand in for rough reflections and
// diffuse irradiance.
//
// Direction <-> equirect mapping (must match envDir() in shaders.js):
//   u = atan2(d.x, -d.z) / 2pi + 0.5,   v = acos(d.y) / pi

const TAU = Math.PI * 2;

/** Procedural studio HDRI: soft gradient dome, a big key softbox, two strip lights and a top light. */
export function studioHdri(width = 512, height = 256) {
  const data = new Float32Array(width * height * 4);
  const box = (d, c, halfW, halfH, soft) => {
    // Angular-ish rectangle around direction c (unit), using a tangent frame.
    const dotc = d[0] * c[0] + d[1] * c[1] + d[2] * c[2];
    if (dotc <= 0) return 0;
    const up = Math.abs(c[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0];
    const t = norm(cross(up, c)), b = cross(c, t);
    const x = (d[0] * t[0] + d[1] * t[1] + d[2] * t[2]) / dotc;
    const y = (d[0] * b[0] + d[1] * b[1] + d[2] * b[2]) / dotc;
    const ex = smooth(halfW + soft, halfW - soft, Math.abs(x));
    const ey = smooth(halfH + soft, halfH - soft, Math.abs(y));
    return ex * ey;
  };
  const key = norm([-0.55, 0.6, 0.6]);
  const fillL = norm([-1, 0.1, -0.2]);
  const fillR = norm([1, 0.15, 0.25]);
  const top = [0, 1, 0];
  for (let j = 0; j < height; j++) {
    const theta = ((j + 0.5) / height) * Math.PI;
    for (let i = 0; i < width; i++) {
      const phi = ((i + 0.5) / width - 0.5) * TAU;
      const d = [Math.sin(theta) * Math.sin(phi), Math.cos(theta), -Math.sin(theta) * Math.cos(phi)];
      const y = d[1];
      // Dome: warm white above, soft pink horizon, mauve floor.
      const sky = [0.95, 0.92, 0.95], hor = [0.78, 0.66, 0.72], floor = [0.32, 0.26, 0.3];
      const k = y > 0 ? Math.pow(y, 0.6) : Math.pow(-y, 0.5);
      const base = y > 0 ? sky.map((s, n) => hor[n] + (s - hor[n]) * k) : floor.map((f, n) => hor[n] + (f - hor[n]) * k);
      const kb = box(d, key, 0.55, 0.4, 0.08) * 9;
      const lb = box(d, fillL, 0.12, 0.9, 0.03) * 4;
      const rb = box(d, fillR, 0.1, 0.8, 0.03) * 3.2;
      const tb = box(d, top, 0.35, 0.35, 0.1) * 3;
      const o = (j * width + i) * 4;
      data[o] = base[0] + kb * 1.0 + lb * 1.0 + rb * 0.95 + tb;
      data[o + 1] = base[1] + kb * 0.97 + lb * 0.98 + rb * 0.95 + tb;
      data[o + 2] = base[2] + kb * 0.93 + lb * 1.0 + rb * 1.0 + tb;
      data[o + 3] = 1;
    }
  }
  return { width, height, data };
}

/** Parse a Radiance .hdr (RGBE, flat or new-style RLE). Returns { width, height, data: Float32Array RGBA }. */
export function parseHdr(buffer) {
  const bytes = new Uint8Array(buffer);
  let pos = 0;
  const line = () => {
    let s = '';
    while (pos < bytes.length && bytes[pos] !== 10) s += String.fromCharCode(bytes[pos++]);
    pos++;
    return s;
  };
  const magic = line();
  if (!magic.startsWith('#?')) throw new Error('Not a Radiance .hdr file');
  let l;
  while ((l = line()) !== '') if (pos >= bytes.length) throw new Error('Bad .hdr header');
  const res = line().match(/-Y (\d+) \+X (\d+)/);
  if (!res) throw new Error('Unsupported .hdr orientation');
  const height = +res[1], width = +res[2];
  const out = new Float32Array(width * height * 4);
  const scan = new Uint8Array(width * 4);
  for (let y = 0; y < height; y++) {
    if (width >= 8 && width < 32768 && bytes[pos] === 2 && bytes[pos + 1] === 2 && !(bytes[pos + 2] & 0x80)) {
      pos += 4;
      for (let c = 0; c < 4; c++) {
        let x = 0;
        while (x < width) {
          let n = bytes[pos++];
          if (n > 128) {
            n -= 128;
            const v = bytes[pos++];
            for (let k = 0; k < n; k++) scan[(x++) * 4 + c] = v;
          } else {
            for (let k = 0; k < n; k++) scan[(x++) * 4 + c] = bytes[pos++];
          }
        }
      }
    } else {
      for (let x = 0; x < width; x++) for (let c = 0; c < 4; c++) scan[x * 4 + c] = bytes[pos++];
    }
    for (let x = 0; x < width; x++) {
      const e = scan[x * 4 + 3];
      const f = e ? Math.pow(2, e - 136) : 0;
      const o = (y * width + x) * 4;
      out[o] = scan[x * 4] * f; out[o + 1] = scan[x * 4 + 1] * f; out[o + 2] = scan[x * 4 + 2] * f; out[o + 3] = 1;
    }
  }
  return { width, height, data: out };
}

/** Box-downsample by 2 until the width is <= maxWidth. */
export function fitWidth(img, maxWidth = 1024) {
  while (img.width > maxWidth) img = half(img);
  return img;
}

function half({ width, height, data }) {
  const w = Math.max(1, width >> 1), h = Math.max(1, height >> 1);
  const out = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < 4; c++) {
        const x0 = Math.min(width - 1, x * 2), x1 = Math.min(width - 1, x * 2 + 1);
        const y0 = Math.min(height - 1, y * 2), y1 = Math.min(height - 1, y * 2 + 1);
        out[(y * w + x) * 4 + c] = 0.25 * (data[(y0 * width + x0) * 4 + c] + data[(y0 * width + x1) * 4 + c] + data[(y1 * width + x0) * 4 + c] + data[(y1 * width + x1) * 4 + c]);
      }
  return { width: w, height: h, data: out };
}

/** Upload an equirect image with a full mip chain. Returns { texture, maxLod }. */
export function createEnvTexture(device, img) {
  const levels = Math.floor(Math.log2(Math.max(img.width, img.height))) + 1;
  const texture = device.createTexture({
    size: [img.width, img.height], format: 'rgba16float', mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  let level = img;
  for (let m = 0; m < levels; m++) {
    const h16 = toHalf(level.data);
    device.queue.writeTexture({ texture, mipLevel: m }, h16, { bytesPerRow: level.width * 8 }, [level.width, level.height]);
    if (m < levels - 1) level = half(level);
  }
  return { texture, maxLod: levels - 1 };
}

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
function toHalf(src) {
  const out = new Uint16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    f32[0] = Math.min(src[i], 65000);
    const x = u32[0];
    const sign = (x >>> 16) & 0x8000;
    let e = ((x >>> 23) & 0xff) - 127 + 15;
    let m = x & 0x7fffff;
    if (e <= 0) out[i] = sign; // flush tiny values to zero
    else if (e >= 31) out[i] = sign | 0x7c00;
    else out[i] = sign | (e << 10) | (m >>> 13);
  }
  return out;
}

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a) || 1; return a.map((v) => v / l); };
