import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FACTORY as L } from '../js/refinery.js';

// The mission code lives inside main(); pull that exact block out of the compiled file and run it against stand-ins.
const src = fs.readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
const a = src.indexOf('/* ---- Factory training missions'), b = src.indexOf('function updateMissionBox()');
const endOfFunction = from => { let i = src.indexOf('{', from), depth = 0; for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) return i + 1; } return -1; };   // match braces, so indentation does not matter
const e = endOfFunction(b);
assert.ok(a > 0 && b > a && e > b, 'mission block found');
const block = src.slice(a, e);

function make(mode) {
  let lastT = null, lastR = null, resetCalls = 0, manualThrottle = 0;
  const clearedGates = new Set(), gates = { children: L.missions[mode].gates.map(() => ({ material: { emissiveIntensity: 1 } })) }, window = { isFlying: false };
  const body = { rotation: () => ({ x: 0, y: Math.sin(0.4), z: 0, w: Math.cos(0.4) }), setTranslation: v => { lastT = v; }, setRotation: v => { lastR = v; } };
  const THREE = { Euler: class { setFromQuaternion(q) { this.y = 2 * Math.atan2(q.y, q.w); return this; } }, Quaternion: class { constructor(x, y, z, w) { Object.assign(this, { x, y, z, w }); } } };
  const document = { createElement: () => ({ style: {}, textContent: '' }), body: { appendChild() {} } };
  const state = {};
  new Function('FACTORY', 'env', 'launchMode', 'window', 'HOVER_Y', 'build', 'body', 'resetDrone', 'document', 'THREE', 'gates', 'clearedGates', 'state', 'ctl', `
    let missionCrashes = 0, landed = false, simTime = 0, aglReading = 5, manualThrottle = 0;
    ${block}
    state.api = { fmTick, fmReset, updateMissionBox, box: fmBox,
      set: o => { if ('landed' in o) landed = o.landed; if ('simTime' in o) simTime = o.simTime; if ('agl' in o) aglReading = o.agl; if ('crashes' in o) missionCrashes = o.crashes; if ('impact' in o) lastImpactT = o.impact; },
      get: () => ({ fmDone, fmResets, fmSafe, fmT0, manualThrottle }) };`)(L, { isFactory: true }, mode, window, 1.6, { twr: 4 }, body, () => { resetCalls++; }, document, THREE, gates, clearedGates, state);
  return { ...state.api, window, clearedGates, gates, calls: () => ({ resetCalls, lastT, lastR }) };
}

test('beginner mission: timer, safe poses, reset, valid-landing rules and score', () => {
  const m = make('beginner'), M = L.missions.beginner, home = L.pads[M.finishPad];
  m.fmTick({ x: 0, y: 1, z: 0 }, 0); assert.equal(m.get().fmT0, null, 'clock waits for arming');
  m.window.isFlying = true; m.set({ simTime: 10 }); m.fmTick({ x: 0, y: 3, z: 0 }, 2); assert.equal(m.get().fmT0, 10);
  m.set({ simTime: 12, agl: 1.0 }); m.fmTick({ x: 1, y: 2, z: 1 }, 2); const s0 = m.get().fmSafe;
  m.set({ simTime: 14, agl: 5 }); m.fmTick({ x: 5, y: 6, z: 7 }, 12); assert.equal(m.get().fmSafe, s0, 'too fast');
  m.set({ simTime: 16, impact: 15.5 }); m.fmTick({ x: 5, y: 6, z: 7 }, 3); assert.equal(m.get().fmSafe, s0, 'just after an impact');
  m.set({ simTime: 20, landed: true }); m.fmTick({ x: 5, y: 6, z: 7 }, 1); assert.equal(m.get().fmSafe, s0, 'sitting landed');
  m.set({ simTime: 22, landed: false, agl: 5 }); m.fmTick({ x: 5, y: 6, z: 7 }, 3); const sp = m.get().fmSafe; assert.ok(sp && sp.x === 5 && sp.y === 6 && Math.abs(sp.yaw - 0.8) < 1e-9);
  m.fmReset(); const c = m.calls(); assert.ok(c.resetCalls === 1 && c.lastT.x === 5 && m.get().fmResets === 1 && Math.abs(m.get().manualThrottle - 0.25) < 1e-9);
  const land = (x, z, sp2) => { m.set({ landed: true, simTime: 40 }); m.fmTick({ x, y: 0.2, z }, sp2); };
  land(home[0], home[1], 0.1); assert.equal(m.get().fmDone, null, 'gates not done yet');
  for (let i = 0; i < M.gates.length; i++) m.clearedGates.add(i);
  land(home[0] + 9, home[1], 0.1); assert.equal(m.get().fmDone, null, 'too far from the pad');
  land(home[0], home[1], 1.2); assert.equal(m.get().fmDone, null, 'touchdown too fast');
  m.set({ landed: false }); m.fmTick({ x: home[0], y: 3, z: home[1] }, 0.1); assert.equal(m.get().fmDone, null, 'hovering is not landed');
  m.set({ crashes: 2 }); land(home[0] + 1, home[1] - 1, 0.2);
  const d = m.get().fmDone; assert.ok(d && d.time === 30 && d.score === Math.round(1000 - 100 - 25 - Math.max(0, 30 - M.par)));
  m.fmReset(); assert.equal(m.calls().resetCalls, 1, 'reset ignored after completion');
  m.updateMissionBox(); assert.ok(/MISSION COMPLETE/.test(m.box.textContent) && /score 875/.test(m.box.textContent));
});

test('advanced mission: next gate glows, cleared gates dim, HUD shows the mode', () => {
  const m = make('advanced'); m.clearedGates.add(0); m.clearedGates.add(1); m.updateMissionBox();
  const em = m.gates.children.map(g => g.material.emissiveIntensity); assert.deepEqual(em.slice(0, 4), [0.15, 0.15, 2.6, 0.9]);
  assert.ok(new RegExp(`next gate 3/${L.missions.advanced.gates.length}`).test(m.box.textContent) && /ADVANCED/.test(m.box.textContent));
});

test('gates are ordered in the physics step', () => assert.ok(src.includes('(FM && i !== clearedGates.size)')));
