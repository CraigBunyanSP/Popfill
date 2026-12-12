// Headless smoke test. Loads the page in Chromium with SwiftShader WebGPU,
// steps the simulation frame by frame (?manual), fails on console/WebGPU errors
// and saves captures to ./shots. Canvas presentation does not work in this kind
// of headless sandbox, so the page renders offscreen (?offscreen) and frames are
// read back with PopFill.capture().
//
// Usage: node scripts/smoke.cjs [baseUrl] [seconds] [shots]
const { chromium } = require('playwright');
const fs = require('fs');
(async () => {
  const base = process.argv[2] || 'http://localhost:8080/';
  const seconds = Number(process.argv[3] || 10);
  const shots = Number(process.argv[4] || 5);
  const url = base + (base.includes('?') ? '&' : '?') + 'offscreen&manual';
  fs.mkdirSync('shots', { recursive: true });
  const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.goto(url);
  await page.waitForFunction(() => window.popfill);
  const perShot = Math.round((seconds * 60) / shots);
  for (let i = 1; i <= shots; i++) {
    const t0 = Date.now();
    const { count, png } = await page.evaluate(async (n) => {
      await window.popfill.step(n - 1, 1 / 60, false);
      const cap = window.popfill.system.capture();
      await window.popfill.step(1);
      const img = await cap;
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      c.getContext('2d').putImageData(img, 0, 0);
      return { count: window.popfill.system.aliveCount, png: c.toDataURL('image/png') };
    }, perShot);
    console.log(`sim t=${((i * perShot) / 60).toFixed(1)}s  shapes=${count}  (${Date.now() - t0} ms wall)`);
    fs.writeFileSync(`shots/frame-${i}.png`, Buffer.from(png.split(',')[1], 'base64'));
  }
  console.log(errors.length ? errors.join('\n') : 'no console errors');
  await browser.close();
  process.exit(errors.length ? 1 : 0);
})();
