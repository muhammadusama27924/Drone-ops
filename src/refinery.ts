/* The fictional Refinery + Earthworks training map: layout data, terrain, colliders, mountains. */
import { fbm2, hash2 } from './noise.js';

/* ===== REFINERY + EARTHWORKS TRAINING MAP (begin) =====
 * A FICTIONAL site, 400 x 350 m, metres. Origin (0,0) = home pad on the open flight field; -Z is north.
 * Data-driven from FACTORY below; the maths has no browser dependencies, so it is testable in Node.
 *   open flight field: around the origin (flat)        earthworks + trenches: x 80..200, z -90..10
 *   refinery: cooling towers z -125, columns z -78, pipe racks A (z -100) and B (x -100), tank farm x -155..-123, z 20..116
 * Terrain collision = a static trimesh built from the exact vertices that are drawn (same safe path as the real-world map).
 * Refinery collision = simple boxes and cylinders (never the decorative triangles). Roads are painted only (flat ground). */
export const FACTORY = {
  HALF_X: 200, HALF_Z: 175, CELL: 2.5,
  trenches: [   // w = floor width, slope = horizontal run of each wall, pts = [x, z, depth]; depth 0 at an end = shallow entry/exit ramp
    { id: 'A-zigzag', w: 5, slope: 5, pts: [[86, -8, 0], [106, -8, 3], [108, -30, 4], [132, -30, 4.5], [132, -52, 4], [156, -52, 3.5], [156, -74, 3], [174, -74, 0]] },
    { id: 'B-curve', w: 5, slope: 5, pts: [[132, -30, 4.5], [142, -22, 3.8], [152, -17, 3.5], [162, -18, 3.5], [170, -25, 3.5], [173, -35, 3.5], [170, -44, 0]] },
    { id: 'C-bay', w: 14, slope: 5, pts: [[104, -62, 2.5], [122, -62, 3]] },
    { id: 'D-link', w: 5, slope: 5, pts: [[132, -52, 4], [122, -62, 3]] }
  ],
  // Refinery, all on flat ground (|x| <= 172, |z| <= 148).
  roads: [{ x0: -170, z0: -52, x1: 78, z1: -52, w: 10 }, { x0: -28, z0: -148, x1: -28, z1: 148, w: 10 }],
  towers: [[-130, -125], [-95, -125], [-60, -125]],                                   // cooling towers (profile: see towerRadius)
  columns: [[-155, -78, 40, 2.6], [-140, -78, 40, 2.6], [-125, -78, 40, 2.6]],        // distillation columns [x, z, height, radius]
  racks: [{ id: 'A', x0: -165, z0: -100, x1: -12, z1: -100, h: 9 },                   // E-W pipe rack, crosses the N-S road
          { id: 'B', x0: -100, z0: -60, x1: -100, z1: 130, h: 10 }],                  // N-S pipe rack, crosses the E-W road
  tanks: [[-155, 20, 10, 12], [-123, 20, 10, 10], [-155, 52, 10, 14], [-123, 52, 10, 12],
          [-155, 84, 10, 10], [-123, 84, 10, 12], [-155, 116, 10, 12], [-123, 116, 10, 14]],   // [x, z, radius, height]
  pads: [[0, 0, 'Home pad'], [110, 52, 'Emergency landing'], [88, -80, 'Earthworks pad'], [-123, 84, 'Tank-top pad', 12]] as [number, number, string, number?][],
  gates: [   // [x, z, height above local ground]; missions below pick them by index and fly them in order
    [40, -40, 4], [60, 10, 4], [20, 45, 4], [-40, 30, 4],                   // 0-3: open field
    [-100, -20, 4], [-100, 28, 4], [-100, 76, 4],                           // 4-6: along the pipe-rack B corridor (7 m between the legs, 8.7 m under the pipes)
    [108, -20, 3.2], [132, -41, 3.3], [156, -63, 3],                        // 7-9: trench run
    [-35, -105, 14],                                                         // 10: fly-by of the cooling towers
    [-100, 106, 5],                                                          // 11: end of the rack-B corridor
    [-139, 36, 6], [-139, 100, 6],                                           // 12-13: the 12 m lane between the tank rows
    [-123, 84, 18]                                                           // 14: approach gate over the tank-top pad
  ],
  // gates = indices into gates, flown IN ORDER; then land on pads[finishPad]. par = target seconds (time over par costs score).
  missions: {
    beginner: { label: 'BEGINNER \u00b7 open-field circuit, land on the home pad', gates: [0, 1, 2, 3], finishPad: 0, par: 150 },
    intermediate: { label: 'INTERMEDIATE \u00b7 tower fly-by, pipe-rack corridor, trench run, tank-top landing', gates: [10, 4, 5, 6, 11, 7, 8, 9, 14], finishPad: 3, par: 420 },
    advanced: { label: 'ADVANCED \u00b7 rack corridor, tank lanes, trench, tank top, then the emergency pad', gates: [4, 5, 6, 12, 13, 7, 8, 9, 14], finishPad: 1, par: 480 }
  }
};

export function factoryHeightFn() {
  const hx = FACTORY.HALF_X, hz = FACTORY.HALF_Z;
  const sm = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const nearest = (p, x, z) => {   // distance to a polyline, and the depth interpolated along it
    let best = Infinity, dep = 0;
    for (let i = 0; i < p.length - 1; i++) {
      const [ax, az, ad] = p[i], [bx, bz, bd] = p[i + 1], dx = bx - ax, dz = bz - az, L = dx * dx + dz * dz;
      const t = L ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L)) : 0;
      const d = Math.hypot(ax + t * dx - x, az + t * dz - z);
      if (d < best) { best = d; dep = ad + (bd - ad) * t; }
    }
    return { d: best, dep };
  };
  return (x, z) => {
    const edge = Math.min(hx - Math.abs(x), hz - Math.abs(z));
    let h = fbm2(x, z) * 12 * (1 - sm(6, 26, edge)) * sm(0, 10, edge);          // rugged hills only in the outer band; the inside is flat
    let carve = 0, berm = 0;
    for (const t of FACTORY.trenches) {
      const n = nearest(t.pts, x, z), half = t.w / 2;
      carve = Math.max(carve, n.dep * (1 - sm(half, half + t.slope, n.d)));
      berm = Math.max(berm, 0.8 * Math.exp(-(((n.d - (half + t.slope + 1.2)) / 1.4) ** 2)) * Math.min(1, n.dep / 1.5));
    }
    return h - carve + berm * Math.max(0, 1 - carve / 0.5);   // no soil berm on top of a carved channel (junctions stay clear)
  };
}

export function buildFactoryTerrain(heightFn) {
  const { HALF_X: hx, HALF_Z: hz, CELL: c } = FACTORY, nx = Math.round(2 * hx / c), nz = Math.round(2 * hz / c), V = nx + 1;
  const heights = new Float32Array(V * (nz + 1)), positions = new Float32Array(heights.length * 3);
  let minH = Infinity;
  for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) {
    const x = -hx + i * c, z = -hz + j * c, k = j * V + i;
    let h = heightFn(x, z); if (!Number.isFinite(h)) h = 0;
    heights[k] = h; positions[k * 3] = x; positions[k * 3 + 1] = h; positions[k * 3 + 2] = z;
    if (h < minH) minH = h;
  }
  const indices = new Uint32Array(nx * nz * 6); let q = 0;
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const a = j * V + i, b = a + 1, cc = a + V, d = cc + 1;
    indices[q++] = a; indices[q++] = cc; indices[q++] = b; indices[q++] = b; indices[q++] = cc; indices[q++] = d;   // upward-facing
  }
  // Height of the DRAWN triangles (same b-c diagonal as the index buffer), so what you see is what you hit.
  const heightAt = (x, z) => {
    const gx = Math.min(nx - 1e-6, Math.max(0, (x + hx) / c)), gz = Math.min(nz - 1e-6, Math.max(0, (z + hz) / c));
    const i = Math.floor(gx), j = Math.floor(gz), fx = gx - i, fz = gz - j, k = j * V + i;
    const ha = heights[k], hb = heights[k + 1], hc = heights[k + V], hd = heights[k + V + 1];
    return fx + fz <= 1 ? ha + (hb - ha) * fx + (hc - ha) * fz : hd + (hc - hd) * (1 - fx) + (hb - hd) * (1 - fz);
  };
  return { positions, indices, heights, heightAt, minH, V, nx, nz };
}

export function factoryColors(g) {   // dirt walls, gravel floors, soil berms, dry ground, rugged rim
  const n = g.positions.length / 3, col = new Float32Array(n * 3), V = g.V;
  const put = (k, r, gr, b) => { col[k * 3] = r; col[k * 3 + 1] = gr; col[k * 3 + 2] = b; };
  for (let k = 0; k < n; k++) {
    const i = k % V, j = (k / V) | 0, h = g.heights[k];
    const hr = g.heights[k + (i < g.nx ? 1 : -1)], hd = g.heights[k + (j < g.nz ? V : -V)];
    const slope = Math.max(Math.abs(hr - h), Math.abs(hd - h)) / FACTORY.CELL, v = 0.9 + 0.2 * hash2(i, j);
    if (h < -0.4 && slope > 0.3) put(k, 0.43 * v, 0.31 * v, 0.20 * v);
    else if (h < -0.4) put(k, 0.52 * v, 0.51 * v, 0.48 * v);
    else if (h > 3) put(k, 0.40 * v, 0.38 * v, 0.30 * v);
    else if (h > 0.25) put(k, 0.50 * v, 0.38 * v, 0.26 * v);
    else put(k, 0.46 * v, 0.43 * v, 0.34 * v);
  }
  return col;
}

/* Everything solid in the refinery, as simple shapes.
 * boxes: [cx, cy, cz, sx, sy, sz, kind]   cyls: [cx, cy, cz, halfHeight, radius] */
export const TOWER = { h: 42, seg: 3 };
export function towerRadius(y) { return 9 + 5 * ((y - 24) / 24) ** 2; }   // cooling-tower profile: 14 m at the base, 9 m at the throat, 11.8 m at the lip
export function rackStations(R) {   // support frames every ~16 m, skipping the places where the rack crosses a road
  const ew = R.z0 === R.z1, len = Math.hypot(R.x1 - R.x0, R.z1 - R.z0), n = Math.ceil(len / 16), out = [];
  for (let i = 0; i <= n; i++) {
    const x = R.x0 + (R.x1 - R.x0) * i / n, z = R.z0 + (R.z1 - R.z0) * i / n;
    const onRoad = FACTORY.roads.some(rd => rd.x0 === rd.x1 ? (ew && Math.abs(x - rd.x0) < rd.w / 2 + 4) : (!ew && Math.abs(z - rd.z0) < rd.w / 2 + 4));
    if (!onRoad) out.push({ x, z });
  }
  return out;
}
export function factoryColliders() {
  const boxes = [], cyls = [];
  for (const [x, z] of FACTORY.towers) for (let y = 0; y < TOWER.h; y += TOWER.seg)
    cyls.push([x, y + TOWER.seg / 2, z, TOWER.seg / 2, (towerRadius(y) + towerRadius(y + TOWER.seg)) / 2]);   // stacked rings follow the curved profile
  for (const [x, z, h, r] of FACTORY.columns) cyls.push([x, h / 2, z, h / 2, r]);
  for (const [x, z, r, h] of FACTORY.tanks) cyls.push([x, h / 2, z, h / 2, r]);
  for (const R of FACTORY.racks) {
    const ew = R.z0 === R.z1, len = Math.hypot(R.x1 - R.x0, R.z1 - R.z0), cx = (R.x0 + R.x1) / 2, cz = (R.z0 + R.z1) / 2;
    for (const s of rackStations(R)) {
      for (const o of [-3.5, 3.5]) boxes.push(ew ? [s.x, (R.h - 0.7) / 2, s.z + o, 0.6, R.h - 0.7, 0.6, 'leg'] : [s.x + o, (R.h - 0.7) / 2, s.z, 0.6, R.h - 0.7, 0.6, 'leg']);
      boxes.push(ew ? [s.x, R.h - 0.95, s.z, 0.6, 0.5, 7.6, 'beam'] : [s.x, R.h - 0.95, s.z, 7.6, 0.5, 0.6, 'beam']);
    }
    boxes.push(ew ? [cx, R.h, cz, len, 1.4, 4.4, 'pipe'] : [cx, R.h, cz, 4.4, 1.4, len, 'pipe']);   // the three pipes as one box
  }
  return { boxes, cyls };
}
/* Visual-only desert mountains in a ring around the site (no collision). */
export function factoryMountainHeight(x, z) {
  const up = Math.min(1, Math.max(0, (Math.hypot(x, z) - 430) / 220));
  return Math.max(0, fbm2(x * 0.2, z * 0.2) - 0.3) * 260 * up * up * (3 - 2 * up);
}
export function factoryMountainMesh() {
  const na = 96, nr = 8, pos = [], col = [], idx = [];
  for (let j = 0; j <= nr; j++) for (let i = 0; i <= na; i++) {
    const a = i / na * 2 * Math.PI, r = 430 + j / nr * 700, x = r * Math.cos(a), z = r * Math.sin(a), h = factoryMountainHeight(x, z), s = 0.75 + 0.5 * Math.min(1, h / 90);
    pos.push(x, h - 0.05, z); col.push(0.62 * s, 0.52 * s, 0.37 * s);
  }
  for (let j = 0; j < nr; j++) for (let i = 0; i < na; i++) { const a = j * (na + 1) + i, b = a + 1, c = a + na + 1, d = c + 1; idx.push(a, b, c, b, d, c); }
  return { positions: new Float32Array(pos), colors: new Float32Array(col), indices: new Uint32Array(idx) };
}
/* ===== REFINERY + EARTHWORKS TRAINING MAP (end) ===== */
