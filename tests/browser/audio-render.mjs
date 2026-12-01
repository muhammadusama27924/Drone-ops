// Optional browser check (needs Playwright + Chromium; not part of `npm test`).
// Renders the real synthesised sound offline in Chromium and measures pitch, silence, wind and impact.
//   node tests/browser/audio-render.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const server = http.createServer((req, res) => { const f = path.join(root, decodeURIComponent(req.url.split('?')[0])); fs.readFile(f, (e, d) => { if (e) { res.writeHead(404); res.end(); } else { res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' }); res.end(d); } }); });
await new Promise(r => server.listen(0, r));
const browser = await chromium.launch(), page = await browser.newPage();
await page.goto(`http://localhost:${server.address().port}/index.html`, { waitUntil: 'domcontentloaded' });
const out = await page.evaluate(async () => {
  const m = await import('/js/audio.js'), SR = 44100;
  const render = async (state, impact) => { const ctx = new OfflineAudioContext(1, SR * 2, SR), a = new m.SimAudio(ctx); a.update(state); if (impact) a.impact(impact); const buf = await ctx.startRendering(); return buf.getChannelData(0); };
  const rms = (d, from, to) => { let s = 0; for (let i = from; i < to; i++) s += d[i] * d[i]; return Math.sqrt(s / (to - from)); };
  const peak = (d) => { const from = SR * 1, N = SR / 2; let best = 0, bf = 0; for (let f = 60; f <= 1400; f += 2) { let re = 0, im = 0; const w = 2 * Math.PI * f / SR; for (let i = 0; i < N; i += 2) { re += d[from + i] * Math.cos(w * i); im += d[from + i] * Math.sin(w * i); } const mag = re * re + im * im; if (mag > best) { best = mag; bf = f; } } return bf; };
  const half = await render({ rpm: 0.5, throttle: 0.5, airspeed: 0, propInches: 10 }), full = await render({ rpm: 1, throttle: 1, airspeed: 0, propInches: 10 });
  const big = await render({ rpm: 1, throttle: 1, airspeed: 0, propInches: 20 }), stopped = await render({ rpm: 0, throttle: 0, airspeed: 0, propInches: 10 });
  const windy = await render({ rpm: 0, throttle: 0, airspeed: 25, propInches: 10 }), bump = await render({ rpm: 0, throttle: 0, airspeed: 0, propInches: 10 }, 18);
  return { expectHalf: m.motorFrequency(0.5, 10), peakHalf: peak(half), expectFull: m.motorFrequency(1, 10), peakFull: peak(full), peakBig: peak(big), expectBig: m.motorFrequency(1, 20),
    rmsHalf: rms(half, SR, 2 * SR), rmsFull: rms(full, SR, 2 * SR), rmsStopped: rms(stopped, SR, 2 * SR), rmsWind: rms(windy, SR, 2 * SR), bumpEarly: rms(bump, 0, SR * 0.3), bumpLate: rms(bump, SR * 1.5, 2 * SR), finite: [half, full, bump].every(d => d.every(Number.isFinite)) };
});
await browser.close(); server.close();
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log('FAIL:', m); } else console.log('ok  :', m); };
const near = (a, b, tol) => Math.abs(a - b) / b <= tol;
ok(near(out.peakHalf, out.expectHalf, 0.1), `half speed: measured ${out.peakHalf} Hz, expected ${out.expectHalf.toFixed(0)} Hz`);
ok(near(out.peakFull, out.expectFull, 0.1), `full speed: measured ${out.peakFull} Hz, expected ${out.expectFull.toFixed(0)} Hz`);
ok(out.peakFull > out.peakHalf * 1.4, 'pitch rises with rotor speed');
ok(near(out.peakBig, out.expectBig, 0.12) && out.peakBig < out.peakFull * 0.8, `20" props are deeper (${out.peakBig} Hz vs ${out.peakFull} Hz)`);
ok(out.rmsStopped < 0.001 && out.rmsHalf > 0.02, `silent when stopped (${out.rmsStopped.toExponential(1)}), audible when spinning (${out.rmsHalf.toFixed(3)})`);
ok(out.rmsWind > 0.003 && out.rmsWind < out.rmsHalf && out.rmsWind < out.rmsFull / 2, `wind rush at 25 m/s is audible (${out.rmsWind.toFixed(3)}) but quieter than the motors (half speed ${out.rmsHalf.toFixed(3)}, full ${out.rmsFull.toFixed(3)})`);
ok(out.bumpEarly > 0.02 && out.bumpLate < 0.001, `impact: loud at first (${out.bumpEarly.toFixed(3)}), gone after 1.5 s (${out.bumpLate.toExponential(1)})`);
ok(out.finite, 'every rendered sample is a finite number');
console.log(fails ? `\n${fails} FAILED` : '\nall passed'); process.exit(fails ? 1 : 0);
