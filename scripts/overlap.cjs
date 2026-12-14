// Measures collider overlap after the demo settles: for every pair of shapes,
// overlap = (rA + rB - distance) / min(rA, rB). Prints max and 99th percentile.
// Usage: node scripts/overlap.cjs [baseUrl] [seconds] ['{"iterations":8}']
const { chromium } = require('playwright');
(async () => {
  const base = process.argv[2] || 'http://localhost:8080/';
  const seconds = Number(process.argv[3] || 14);
  const params = JSON.parse(process.argv[4] || '{}');
  const b = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader'] });
  const p = await b.newPage({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 1 });
  await p.goto(base + (base.includes('?') ? '&' : '?') + 'offscreen&manual&capacity=3000');
  await p.waitForFunction(() => window.popfill);
  const r = await p.evaluate(async ([frames, params]) => {
    window.popfill.system.set(params);
    await window.popfill.step(frames, 1 / 60, false);
    const ps = await window.popfill.system.readParticles();
    const ov = [];
    for (let i = 0; i < ps.length; i++)
      for (let j = i + 1; j < ps.length; j++) {
        const a = ps[i], c = ps[j];
        const d = Math.hypot(a.pos[0] - c.pos[0], a.pos[1] - c.pos[1], a.pos[2] - c.pos[2]);
        const o = (a.r + c.r - d) / Math.min(a.r, c.r);
        if (o > 0) ov.push(o);
      }
    ov.sort((x, y) => x - y);
    return { n: ps.length, pairs: ov.length, max: ov[ov.length - 1] || 0, p99: ov[Math.floor(ov.length * 0.99)] || 0, over5: ov.filter((x) => x > 0.05).length };
  }, [Math.round(seconds * 60), params]);
  console.log(JSON.stringify(r));
  await b.close();
})();
