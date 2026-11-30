import test from 'node:test';
import assert from 'node:assert/strict';
import { FACTORY as L, factoryHeightFn, buildFactoryTerrain, factoryColliders, rackStations, factoryMountainMesh } from '../js/refinery.js';

const g = buildFactoryTerrain(factoryHeightFn()), C = factoryColliders();
const dBox = (p, b) => Math.hypot(Math.max(Math.abs(p[0] - b[0]) - b[3] / 2, 0), Math.max(Math.abs(p[1] - b[1]) - b[4] / 2, 0), Math.max(Math.abs(p[2] - b[2]) - b[5] / 2, 0));
const dCyl = (p, c) => Math.hypot(Math.max(Math.hypot(p[0] - c[0], p[2] - c[2]) - c[4], 0), Math.max(Math.abs(p[1] - c[1]) - c[3], 0));
const minD = p => Math.min(...C.boxes.map(b => dBox(p, b)), ...C.cyls.map(c => dCyl(p, c)));
const facesUp = (pos, idx) => { let bad = 0; for (let q = 0; q < idx.length; q += 3) { const P = k => [pos[idx[q + k] * 3], pos[idx[q + k] * 3 + 2]]; const A = P(0), B = P(1), D = P(2); if ((B[1] - A[1]) * (D[0] - A[0]) - (B[0] - A[0]) * (D[1] - A[1]) <= 0) bad++; } return bad; };

test('terrain: every triangle faces up, the border meets the desert floor, trenches have the planned depth', () => {
  assert.equal(facesUp(g.positions, g.indices), 0);
  let edge = 0; for (let i = 0; i <= g.nx; i++) edge = Math.max(edge, Math.abs(g.heights[i]), Math.abs(g.heights[g.nz * g.V + i]));
  for (let j = 0; j <= g.nz; j++) edge = Math.max(edge, Math.abs(g.heights[j * g.V]), Math.abs(g.heights[j * g.V + g.nx]));
  assert.ok(edge < 1e-6, 'border height ' + edge);
  const deepest = Math.max(...L.trenches.flatMap(t => t.pts.map(p => p[2])));
  assert.ok(g.minH <= -deepest + 0.1 && g.minH >= -deepest - 0.8, 'deepest ' + g.minH);
  for (const t of L.trenches) for (const [x, z, d] of t.pts) assert.ok(Math.abs(g.heightAt(x, z) + d) < 0.5, `${t.id} (${x},${z})`);
});

test('refinery objects stand on flat ground and never overlap', () => {
  let m = 0; const flat = (x, z, r) => { for (let a = 0; a < 6.3; a += 0.5) for (const k of [0, 0.5, 1]) m = Math.max(m, Math.abs(g.heightAt(x + r * k * Math.cos(a), z + r * k * Math.sin(a)))); };
  for (const [x, z] of L.towers) flat(x, z, 15); for (const [x, , , r] of L.columns) flat(x, 0, r); for (const [x, z, r] of L.tanks) flat(x, z, r + 1);
  for (const R of L.racks) for (const s of rackStations(R)) flat(s.x, s.z, 4);
  assert.ok(m < 1e-6, 'max |y| ' + m);
  const inRoad = (x, z) => L.roads.some(r => r.x0 === r.x1 ? Math.abs(x - r.x0) < r.w / 2 && z >= r.z0 && z <= r.z1 : Math.abs(z - r.z0) < r.w / 2 && x >= r.x0 && x <= r.x1);
  assert.ok(C.boxes.filter(b => b[6] === 'leg').every(b => !inRoad(b[0], b[2])), 'a rack leg stands in a road');
  let ov = 0; for (let i = 0; i < C.cyls.length; i++) for (let j = i + 1; j < C.cyls.length; j++) { const a = C.cyls[i], b = C.cyls[j]; if (Math.abs(a[1] - b[1]) < a[3] + b[3] && Math.hypot(a[0] - b[0], a[2] - b[2]) < a[4] + b[4] - 0.01 && !(a[0] === b[0] && a[2] === b[2])) ov++; }
  assert.equal(ov, 0);
});

test('spawn and landing pads are clear; the tank-top pad sits exactly on a tank', () => {
  assert.ok(minD([0, 0.6, 0]) > 8);
  for (const [x, z, name, y] of L.pads) {
    if (y === undefined) { assert.ok(minD([x, g.heightAt(x, z) + 0.5, z]) > 0.3 && Math.abs(g.heightAt(x, z)) < 1e-6, name); }
    else { const t = L.tanks.find(t => t[0] === x && t[1] === z); assert.ok(t && t[3] === y, name); }
  }
});

for (const [name, m] of Object.entries(L.missions)) {
  test(`mission "${name}": valid indices and every gate ring clears the ground and all solids`, () => {
    assert.ok(m.gates.every(i => Number.isInteger(i) && i >= 0 && i < L.gates.length) && m.finishPad >= 0 && m.finishPad < L.pads.length);
    const seq = m.gates.map(i => L.gates[i]); let lo = 1e9, bx = 1e9;
    seq.forEach(([x, z, hy], k) => { const gy = g.heightAt(x, z), c = [x, gy + hy, z], nx = seq[(k + 1) % seq.length]; let n = [nx[0] - x, nx[1] - z]; const nl = Math.hypot(...n) || 1; n = [n[0] / nl, n[1] / nl]; const u = [-n[1], n[0]];
      for (let a = 0; a < 72; a++) { const th = a / 72 * 2 * Math.PI, p = [c[0] + 2.54 * Math.cos(th) * u[0], c[1] + 2.54 * Math.sin(th), c[2] + 2.54 * Math.cos(th) * u[1]]; lo = Math.min(lo, p[1] - g.heightAt(p[0], p[2])); bx = Math.min(bx, minD(p)); } });
    assert.ok(lo >= 0.3 && bx >= 0.3, `ground ${lo.toFixed(2)} m, solids ${bx.toFixed(2)} m`);
  });
}

test('flyable corridors and open air under the pipe racks', () => {
  let w = 1e9; for (let z = -30; z <= 112; z += 0.5) w = Math.min(w, minD([-100, 4, z])); assert.ok(w >= 2.5, 'rack-B corridor ' + w);
  w = 1e9; for (let z = 20; z <= 112; z += 0.5) w = Math.min(w, minD([-139, 6, z])); assert.ok(w >= 2.5, 'tank lane ' + w);
  for (const R of L.racks) { const st = rackStations(R), mid = R.z0 === R.z1 ? [(st[2].x + st[3].x) / 2, 0, R.z0] : [R.x0, 0, (st[2].z + st[3].z) / 2]; let top = 0; for (let y = 0; y < R.h + 2; y += 0.1) if (minD([mid[0], y, mid[2]]) < 0.25) { top = y; break; } assert.ok(top >= R.h - 1.0, `rack ${R.id} open to ${top}`); }
});

test('mountain ring faces up, is finite and starts at ground level', () => {
  const M = factoryMountainMesh();
  assert.equal(facesUp(M.positions, M.indices), 0);
  assert.ok(M.positions.every(Number.isFinite));
  assert.ok(Array.from(M.positions).filter((_, i) => i % 3 === 1).slice(0, 97).every(y => Math.abs(y + 0.05) < 1e-6));
});
