// Colour palettes. Each entry: [hex, weight]. Petal and centre colours are
// picked independently per particle. Colours are sRGB; shaders linearise.

export const PALETTES = {
  blossom: {
    label: 'Blossom (reference)',
    background: ['#f6f0f6', '#efe6ee'],
    petals: [
      ['#f8eef3', 6], ['#f5d3e1', 5], ['#f3a9c6', 3], ['#ec6fa3', 2],
      ['#ef4a2c', 2], ['#f6823a', 2], ['#a6cf4c', 1.5], ['#cfd48a', 1.5],
      ['#c2b0ea', 2], ['#8d6fd0', 1], ['#ebe5f5', 3],
    ],
    centres: [['#f5891f', 4], ['#f6c63c', 2], ['#7f5bd6', 2], ['#e5322b', 2], ['#ffffff', 1], ['#f3a0c8', 1]],
  },
  candy: {
    label: 'Candy',
    background: ['#f2f6fb', '#e6edf6'],
    petals: [['#7cc6f5', 3], ['#ffd166', 3], ['#ff7aa2', 3], ['#a0e7c0', 3], ['#ffffff', 2], ['#b49cff', 2]],
    centres: [['#ffffff', 3], ['#ff4d6d', 2], ['#3a86ff', 1]],
  },
  sunset: {
    label: 'Sunset',
    background: ['#fbf1ea', '#f4e2d8'],
    petals: [['#ff6b35', 3], ['#f7c59f', 3], ['#efa00b', 2], ['#d1495b', 2], ['#fff1e6', 3], ['#8a1c7c', 1]],
    centres: [['#ffd23f', 3], ['#3d1a5b', 1], ['#ffffff', 1]],
  },
  mono: {
    label: 'Porcelain',
    background: ['#f4f4f2', '#e9e9e6'],
    petals: [['#ffffff', 5], ['#f1efe9', 4], ['#e3e1dc', 2]],
    centres: [['#f2b134', 3], ['#ffffff', 1]],
  },
};

export function hexToRgba8(hex) {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return (r | (g << 8) | (b << 16) | (255 << 24)) >>> 0; // matches WGSL unpack4x8unorm
}

export function hexToLinear(hex) {
  const v = hexToRgba8(hex);
  return [v & 255, (v >> 8) & 255, (v >> 16) & 255].map((c) => Math.pow(c / 255, 2.2));
}

export function weightedPicker(entries, rng = Math.random) {
  const total = entries.reduce((a, [, w]) => a + w, 0);
  return () => {
    let r = rng() * total;
    for (const [hex, w] of entries) if ((r -= w) <= 0) return hex;
    return entries[entries.length - 1][0];
  };
}
