import test from 'node:test';
import assert from 'node:assert/strict';
import { SimAudio, motorFrequency, motorLevel, washLevel, windLevel, impactLevel } from '../js/audio.js';

test('motor pitch rises with rotor speed, is deeper for bigger props, and survives bad numbers', () => {
  let last = 0; for (let r = 0; r <= 1.001; r += 0.1) { const f = motorFrequency(r, 10); assert.ok(f > last, `rpm ${r}`); last = f; }
  assert.ok(motorFrequency(1, 20) < motorFrequency(1, 10) && motorFrequency(1, 10) < motorFrequency(1, 7));
  for (const bad of [NaN, undefined, -5, 99]) assert.ok(Number.isFinite(motorFrequency(bad, bad)) && motorFrequency(bad, bad) > 20 && motorFrequency(bad, bad) < 2000);
  assert.ok(motorFrequency(1, 7) < 800 && motorFrequency(0, 20) > 30);
});

test('loudness curves: silent when stopped, louder with effort, wind capped, impacts need a real hit', () => {
  assert.equal(motorLevel(0, 1), 0); assert.equal(motorLevel(0.01, 1), 0);
  assert.ok(motorLevel(0.5, 0.2) < motorLevel(0.5, 1) && motorLevel(1, 1) <= 0.4 + 1e-9);
  assert.equal(washLevel(1, 0), 0); assert.ok(washLevel(1, 1) > washLevel(1, 0.5));
  assert.equal(windLevel(0), 0); assert.ok(windLevel(10) < windLevel(25)); assert.equal(windLevel(500), 0.16);
  assert.equal(impactLevel(4), 0); assert.ok(impactLevel(8) > 0 && impactLevel(30) <= 0.9 + 1e-9 && impactLevel(12) < impactLevel(20));
});

// A tiny stand-in for the browser's audio engine that records what the code asks of it.
function fakeContext() {
  const log = { osc: [], sources: [], targets: [], stops: 0, connects: 0 };
  const param = (name, v = 0) => ({ value: v, setTargetAtTime(val, t, tc) { log.targets.push([name, val]); this.value = val; }, setValueAtTime() {}, exponentialRampToValueAtTime() {} });
  const node = (kind) => { const n = { kind, connect() { log.connects++; return n; }, disconnect() {}, start() { n.started = true; }, stop() { log.stops++; } }; return n; };
  return { log, currentTime: 1, sampleRate: 8000, state: 'running', destination: node('dest'),
    createGain() { const n = node('gain'); n.gain = param('gain', 1); return n; },
    createBiquadFilter() { const n = node('filter'); n.frequency = param('filter.freq'); n.Q = param('q'); return n; },
    createOscillator() { const n = node('osc'); n.frequency = param('osc.freq'); n.detune = param('detune'); log.osc.push(n); return n; },
    createBuffer(ch, len) { const d = new Float32Array(len); return { getChannelData: () => d }; },
    createBufferSource() { const n = node('src'); log.sources.push(n); return n; } };
}

test('sound graph: five motor voices and two noise beds start; update follows the flight state', () => {
  const ctx = fakeContext(), a = new SimAudio(ctx);
  assert.equal(ctx.log.osc.length, 5); assert.ok(ctx.log.osc.every(o => o.started)); assert.equal(ctx.log.sources.filter(s => s.started).length, 2);
  a.update({ rpm: 0.5, throttle: 0.6, airspeed: 12, propInches: 10 });
  const f = motorFrequency(0.5, 10), freqs = ctx.log.targets.filter(t => t[0] === 'osc.freq').map(t => t[1]);
  assert.equal(freqs.length, 5); assert.ok(Math.abs(freqs[0] - f) < 1e-9 && Math.abs(freqs[4] - 2 * f) < 1e-9, 'voices follow the pitch (square one an octave up)');
  const gains = ctx.log.targets.filter(t => t[0] === 'gain').map(t => t[1]);
  assert.ok(gains.includes(motorLevel(0.5, 0.6)) && gains.includes(windLevel(12)) && gains.includes(washLevel(0.5, 0.6)));
});

test('bad numbers never reach the audio engine; disabling silences everything', () => {
  const ctx = fakeContext(), a = new SimAudio(ctx);
  a.update({ rpm: NaN, throttle: undefined, airspeed: Infinity, propInches: NaN });
  assert.ok(ctx.log.targets.every(t => Number.isFinite(t[1])), 'no NaN or Infinity sent');
  ctx.log.targets.length = 0; a.setEnabled(false); a.update({ rpm: 1, throttle: 1, airspeed: 30, propInches: 10 });
  assert.ok(ctx.log.targets.filter(t => t[0] === 'gain').every(t => t[1] === 0), 'all gains target zero while muted');
});

test('impacts: light bumps are silent, hard hits make sound that is cleaned up, muted = silent', () => {
  const ctx = fakeContext(), a = new SimAudio(ctx), before = ctx.log.sources.length;
  a.impact(3); assert.equal(ctx.log.sources.length, before, 'light bump');
  a.impact(15); assert.equal(ctx.log.sources.length, before + 1); assert.equal(ctx.log.osc.length, 6); assert.ok(ctx.log.stops >= 2, 'one-shot nodes are scheduled to stop');
  a.setEnabled(false); a.impact(25); assert.equal(ctx.log.sources.length, before + 1, 'muted');
});

test('without a browser audio engine nothing crashes', () => { const a = new SimAudio(); a.resume(); a.suspend(); a.update({ rpm: 1, throttle: 1, airspeed: 5, propInches: 10 }); a.impact(20); assert.equal(a.running, false); });
