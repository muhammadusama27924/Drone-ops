import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FRAMES, MOTORS, BATTERIES, computeSpecs, MAX_TILT, ARMED_LINEAR_DAMPING, SPORT_TILT, SPORT_LINEAR_DAMPING, G } from '../js/config.js';

const main = fs.readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const preset = name => { const line = main.match(new RegExp(`\\n\\s*${name}:\\s*\\{[^\\n]*\\}`))[0], num = k => { const m = line.match(new RegExp(k + ':\\s*([\\d.]+)')); return m ? +m[1] : undefined; };
  return { motor: num('motor'), battery: num('battery'), tiltMult: num('tiltMult'), damping: num('damping') }; };
const lean = (twr, mult) => (twr * 0.85 > 1 ? Math.min(MAX_TILT, Math.acos(1 / (twr * 0.85))) : 0) * mult;
const atCap = p => FRAMES.map(f => ({ f, s: computeSpecs({ frame: f, motor: MOTORS[p.motor], battery: BATTERIES[p.battery] }) })).filter(x => x.s.twr > 1.3);

test('Commercial cruises at about 20 km/h (altitude held by the auto-hover)', () => {
  const p = preset('commercial'), builds = atCap(p); assert.ok(builds.length > 0);
  for (const { f, s } of builds) { const kmh = G * Math.tan(lean(s.twr, p.tiltMult)) / (p.damping ?? ARMED_LINEAR_DAMPING) * 3.6; assert.ok(kmh > 19 && kmh < 21, `${f.sizeIn ?? ''}" frame: ${kmh.toFixed(1)} km/h`); }
});

test('Racing FPV reaches about 40 km/h with the throttle left at hover', () => {
  const p = preset('racing'), builds = atCap(p); assert.ok(builds.length > 0);
  for (const { f, s } of builds) { const kmh = G * Math.sin(lean(s.twr, p.tiltMult)) / (p.damping ?? ARMED_LINEAR_DAMPING) * 3.6; assert.ok(kmh > 38.5 && kmh < 42, `${f.sizeIn ?? ''}" frame: ${kmh.toFixed(1)} km/h`); }
});

test('FPV Freestyle and Kamikaze keep the default air drag; Sport mode stays much faster than every type', () => {
  assert.equal(preset('fpv').damping, undefined); assert.equal(preset('kamikaze').damping, undefined);
  assert.equal(ARMED_LINEAR_DAMPING, 1.2); assert.equal(SPORT_LINEAR_DAMPING, 0.35);
  const sport = G * Math.tan(SPORT_TILT) / SPORT_LINEAR_DAMPING * 3.6; assert.ok(sport > 110, 'sport ' + sport);
});
