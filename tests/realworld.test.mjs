import test from 'node:test';
import assert from 'node:assert/strict';
import { makeProjector, buildTerrainGrid, blurGrid, parseBuildingWays, parseRoadWays, buildRoadMesh, postOverpass } from '../js/realworld.js';

const P = makeProjector(35.6595, 139.7005);   // Shibuya
const ll = (x, z) => { const r = P.toLatLon(x, z); return { lat: r.lat, lon: r.lon }; };
const way = (id, tags, pts, close) => ({ type: 'way', id, tags, geometry: (close ? [...pts, pts[0]] : pts).map(([x, z]) => ll(x, z)) });
const json = { elements: [
  way(1, { building: 'yes', height: '30' }, [[40, 40], [70, 40], [70, 70], [40, 70]], true),
  way(2, { building: 'apartments', 'building:levels': '8' }, [[-90, 30], [-60, 30], [-60, 60], [-90, 60]], true),
  way(3, { highway: 'primary' }, [[-150, 10], [0, 10], [150, 10]]),
  way(4, { highway: 'footway' }, [[20, -100], [20, -20]]),
  way(5, { highway: 'residential', tunnel: 'yes' }, [[0, 100], [100, 100]]),
  way(6, { highway: 'residential', width: '7.5' }, [[-300, 50], [-100, 50], [100, 50], [500, 50]]),
  way(7, { highway: 'proposed' }, [[0, 0], [10, 10]]),
  way(8, { highway: 'secondary_link' }, [[100, -60], [160, -120]]),
  { type: 'way', id: 9, tags: { natural: 'water' }, geometry: [ll(0, 0), ll(1, 0), ll(1, 1), ll(0, 0)] }] };

test('only real buildings become buildings (roads and water do not)', () => assert.equal(parseBuildingWays(json, P, 400, 16, 3000).length, 2));

test('roads: classes, widths, tunnels skipped, clipped to the square, point budget', () => {
  const R = parseRoadWays(json, P, 400, 30000);
  assert.equal(R.length, 4);
  assert.ok(R.some(r => r.w === 7.5) && R.some(r => r.w === 11) && R.some(r => r.w === 2));
  assert.ok(R.every(r => r.pts.every(p => Math.abs(p[0]) <= 400 && Math.abs(p[1]) <= 400)));
  assert.ok(parseRoadWays(json, P, 400, 6).length < R.length);
});

test('road ribbons face up, follow the terrain, and are cut into short pieces', () => {
  const R = parseRoadWays(json, P, 400, 30000), hf = (x, z) => 0.02 * x + 3 * Math.sin(z / 40), M = buildRoadMesh(R, hf, 80000);
  let bad = 0; for (let q = 0; q < M.indices.length; q += 3) { const p = k => [M.positions[M.indices[q + k] * 3], M.positions[M.indices[q + k] * 3 + 2]]; const A = p(0), B = p(1), C = p(2); if ((B[1] - A[1]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[1] - A[1]) <= 0) bad++; }
  assert.equal(bad, 0);
  let he = 0; for (let k = 0; k < M.positions.length; k += 3) he = Math.max(he, Math.abs(M.positions[k + 1] - (hf(M.positions[k], M.positions[k + 2]) + 0.18)));
  assert.ok(he < 1e-4);
  const one = buildRoadMesh([{ pts: [[0, 0], [100, 0]], w: 10, color: 0x3a3b3e, d: 0 }], () => 0, 1000), zs = [...one.positions].filter((_, i) => i % 3 === 2);
  assert.ok(Math.abs(Math.max(...zs) - Math.min(...zs) - 10) < 1e-6 && one.positions.length / 6 >= 26);
  assert.ok(buildRoadMesh(R, hf, 40).count < R.length, 'vertex budget');
});

test('terrain smoothing removes building-sized bumps, keeps hills and the flat spawn pad', () => {
  const V = 41, a = new Float32Array(V * V).fill(7), b = blurGrid(a, V, 6, 2);
  assert.ok(Math.max(...b) - Math.min(...b) < 1e-4 && Math.abs(b[100] - 7) < 1e-4);
  assert.equal(blurGrid(a, V, 0, 2), a);
  const sampler = (la, lo) => { const q = P.toLocal(la, lo); return 40 + 25 * Math.exp(-(((q.x - 150) / 220) ** 2 + ((q.z + 80) / 260) ** 2)) + 9 * Math.max(0, Math.sin(q.x / 17) * Math.sin(q.z / 19)); };
  const raw = buildTerrainGrid(sampler, P, 400, 160, 12, 30, 0), sm = buildTerrainGrid(sampler, P, 400, 160, 12, 30, 6);
  const rough = g => { let s = 0, n = 0; for (let j = 1; j < 160; j++) for (let i = 1; i < 160; i++) { const k = j * 161 + i, d = g.heights[k - 1] + g.heights[k + 1] + g.heights[k - 161] + g.heights[k + 161] - 4 * g.heights[k]; s += d * d; n++; } return Math.sqrt(s / n); };
  assert.ok(rough(sm) < rough(raw) * 0.2);
  assert.ok(sm.heightAt(150, -80) - sm.heightAt(-300, 300) > 0.75 * (raw.heightAt(150, -80) - raw.heightAt(-300, 300)), 'hill survives');
  let pad = 0; for (let a2 = 0; a2 < 6.3; a2 += 0.4) for (const r of [0, 1.6, 3.2, 4.5]) pad = Math.max(pad, Math.abs(sm.heightAt(r * Math.cos(a2), r * Math.sin(a2))));
  assert.ok(pad < 1e-6);
  const none = buildTerrainGrid(sampler, P, 400, 160, 12, 30); assert.ok(none.heights.every((v, i) => v === raw.heights[i]), 'smoothing off = old terrain');
});

// ---- the multi-mirror download, against fake servers
const SERVERS = ['https://a.test/i', 'https://b.test/i', 'https://c.test/i', 'https://d.test/i'], okJson = { elements: [{ type: 'way' }] };
const fake = map => (url, opts) => new Promise((res, rej) => { const f = map[new URL(url).host] || {}; opts.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))); if (f.hang) return; setTimeout(() => res({ ok: (f.status || 200) < 400, status: f.status || 200, json: async () => f.body || okJson }), f.delay || 1); });

test('download: failing mirrors hand over immediately, "runtime error" replies count as failures', async () => {
  const t = Date.now(), j = await postOverpass('q', 5000, SERVERS, 60000, fake({ 'a.test': { status: 429 }, 'b.test': { body: { elements: [], remark: 'runtime error: Query timed out' } }, 'c.test': { delay: 30 } }));
  assert.equal(j.__server, 'c.test'); assert.ok(Date.now() - t < 1000);
});
test('download: a hung mirror is overtaken by the next one after the stagger', async () => {
  const j = await postOverpass('q', 5000, SERVERS, 15, fake({ 'a.test': { hang: true }, 'b.test': { delay: 10 } })); assert.equal(j.__server, 'b.test');
});
test('download: when every mirror fails the error says why', async () => {
  await assert.rejects(postOverpass('q', 40, SERVERS, 5, fake({ 'a.test': { hang: true }, 'b.test': { hang: true }, 'c.test': { status: 504 }, 'd.test': { body: { nope: 1 } } })),
    e => /a\.test timed out/.test(e.message) && /c\.test HTTP 504/.test(e.message) && /d\.test unreadable reply/.test(e.message));
});
