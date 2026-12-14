// Opened from the QR code (#throw-<code>) => phone controller; otherwise the sim.
const m = /^#throw-([a-z0-9]{4,12})$/.exec(location.hash);
if (m) import('./controller.js').then((c) => c.startController(m[1]));
else import('./main.js');
