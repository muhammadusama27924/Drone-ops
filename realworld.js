/* Real World map: projection, elevation, satellite imagery, OpenStreetMap buildings and roads. */
/* ===== REAL-WORLD MAP DATA (begin) =====
 * Builds a map of a real place from free public data, fetched by the PLAYER'S browser at launch:
 *   - elevation:  AWS "Terrain Tiles" (Terrarium-encoded PNG, derived from SRTM and other sources)
 *   - buildings:  OpenStreetMap building outlines + heights, via the Overpass API
 *   - imagery:    Esri World Imagery satellite tiles, draped over the terrain
 * Everything is optional: if a download fails the map still loads with whatever did arrive (flat
 * ground if there is no elevation, no buildings if Overpass is down, plain colour if no imagery).
 * The geometry maths below has no browser dependencies, so it can be unit-tested in Node. */
export const REAL = {
    AREA_M: 800, // side of the square area around the chosen point (m)
    GRID: 160, // terrain cells per side (5 m cells at 800 m)
    FLATTEN_R0: 12, // fully flat clearing around the spawn pad (m)
    FLATTEN_R1: 30, // blends back to real terrain by here (m)
    SPAWN_CLEAR: 16, // no buildings within this distance of the spawn pad (m)
    TERRAIN_ZOOM: 14,
    IMAGERY_ZOOM: 17,
    MAX_TILES: 36,
    MAX_BUILDINGS: 3000,
    OVERPASS_TIMEOUT_MS: 45000, // per server
    OVERPASS_STAGGER_MS: 4000, // the next mirror also starts this long after the previous one (or at once if one fails)
    // Public mirrors, tried together: main server, kumi.systems' successor, VK Maps, Japan test server (OSM wiki, 2026).
    OVERPASS: ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter',
        'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.osm.jp/api/interpreter'],
    SMOOTH_CELLS: 6, // terrain smoothing radius in grid cells (x 2 passes); 0 = raw data. URL: &smooth=0..20
    MAX_ROAD_VERTS: 80000,
    terrainUrl: (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`,
    imageryUrl: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`
};
/* Local metres around (lat0, lon0). +x is east, -z is north (so heading 0 = north = -Z, as in the HUD). */
export function makeProjector(lat0, lon0) {
    const p = lat0 * Math.PI / 180;
    const mLat = 111132.92 - 559.82 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p);
    const mLon = 111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p);
    return {
        lat0, lon0,
        toLocal: (lat, lon) => ({ x: (lon - lon0) * mLon, z: -(lat - lat0) * mLat }),
        toLatLon: (x, z) => ({ lat: lat0 - z / mLat, lon: lon0 + x / mLon })
    };
}
/* Web-Mercator "slippy map" tile coordinates (fractional) for a lon/lat at zoom z. */
export function lonLatToTileF(lon, lat, z) {
    const n = 2 ** z, r = lat * Math.PI / 180;
    return { x: (lon + 180) / 360 * n, y: (1 - Math.asinh(Math.tan(r)) / Math.PI) / 2 * n };
}
export function tileRangeFor(proj, half, z, margin = 20) {
    const nw = proj.toLatLon(-half - margin, -half - margin), se = proj.toLatLon(half + margin, half + margin);
    const a = lonLatToTileF(nw.lon, nw.lat, z), b = lonLatToTileF(se.lon, se.lat, z);
    const tx0 = Math.floor(a.x), tx1 = Math.floor(b.x), ty0 = Math.floor(a.y), ty1 = Math.floor(b.y);
    return { z, tx0, ty0, nx: tx1 - tx0 + 1, ny: ty1 - ty0 + 1 };
}
export const decodeTerrarium = (r, g, b) => (r * 256 + g + b / 256) - 32768; // metres
/* el = { z, tx0, ty0, W, H, data: Float32Array(W*H) } -> (lat, lon) => metres, bilinear. */
export function makeElevationSampler(el) {
    return (lat, lon) => {
        const t = lonLatToTileF(lon, lat, el.z);
        const px = Math.min(el.W - 1.001, Math.max(0, (t.x - el.tx0) * 256 - 0.5));
        const py = Math.min(el.H - 1.001, Math.max(0, (t.y - el.ty0) * 256 - 0.5));
        const x0 = Math.floor(px), y0 = Math.floor(py), fx = px - x0, fy = py - y0, d = el.data, W = el.W;
        const a = d[y0 * W + x0], b = d[y0 * W + x0 + 1], c = d[(y0 + 1) * W + x0], e = d[(y0 + 1) * W + x0 + 1];
        return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + e * fx) * fy;
    };
}
/* Regular terrain grid over [-half, half]^2. Heights are relative to the centre point and blended to
 * flat near it, so the spawn pad sits level at y = 0. sampleLL may be null (flat ground). */
export function buildTerrainGrid(sampleLL, proj, half, N, r0, r1, smoothCells) {
    const step = (2 * half) / N, V = N + 1;
    const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
    const h0 = sampleLL ? sampleLL(proj.lat0, proj.lon0) : 0;
    const heights = new Float32Array(V * V), positions = new Float32Array(V * V * 3);
    let minH = Infinity, maxH = -Infinity;
    // 1) raw elevation relative to the spawn, 2) optional blur (removes building-sized bumps that urban elevation data contains), 3) flatten around the pad
    const raw = new Float32Array(V * V);
    for (let j = 0; j < V; j++)
        for (let i = 0; i < V; i++) {
            let h = 0;
            if (sampleLL) {
                const ll = proj.toLatLon(-half + i * step, -half + j * step);
                h = sampleLL(ll.lat, ll.lon) - h0;
            }
            raw[j * V + i] = Number.isFinite(h) ? h : 0;
        }
    const base = smoothCells >= 1 ? blurGrid(raw, V, smoothCells, 2) : raw;
    for (let j = 0; j < V; j++)
        for (let i = 0; i < V; i++) {
            const x = -half + i * step, z = -half + j * step, k = j * V + i;
            let h = sampleLL ? base[k] * smooth(r0, r1, Math.hypot(x, z)) : 0;
            if (!Number.isFinite(h))
                h = 0;
            heights[k] = h;
            positions[k * 3] = x;
            positions[k * 3 + 1] = h;
            positions[k * 3 + 2] = z;
            if (h < minH)
                minH = h;
            if (h > maxH)
                maxH = h;
        }
    const indices = new Uint32Array(N * N * 6);
    let q = 0;
    for (let j = 0; j < N; j++)
        for (let i = 0; i < N; i++) {
            const a = j * V + i, b = a + 1, c = a + V, d = c + 1;
            indices[q++] = a;
            indices[q++] = c;
            indices[q++] = b; // upward-facing triangles
            indices[q++] = b;
            indices[q++] = c;
            indices[q++] = d;
        }
    const heightAt = (x, z) => {
        const gx = Math.min(N - 1e-6, Math.max(0, (x + half) / step)), gz = Math.min(N - 1e-6, Math.max(0, (z + half) / step));
        const i = Math.floor(gx), j = Math.floor(gz), fx = gx - i, fz = gz - j, k = j * V + i;
        return (heights[k] * (1 - fx) + heights[k + 1] * fx) * (1 - fz) + (heights[k + V] * (1 - fx) + heights[k + V + 1] * fx) * fz;
    };
    return { positions, indices, heights, heightAt, minH, maxH, V, step };
}
/* UVs that drape the stitched satellite image (im = { z, tx0, ty0, W, H }) over the terrain. */
export function buildTerrainUVs(positions, proj, im) {
    const n = positions.length / 3, uv = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
        const ll = proj.toLatLon(positions[i * 3], positions[i * 3 + 2]), t = lonLatToTileF(ll.lon, ll.lat, im.z);
        uv[i * 2] = ((t.x - im.tx0) * 256) / im.W;
        uv[i * 2 + 1] = 1 - ((t.y - im.ty0) * 256) / im.H;
    }
    return uv;
}
/* Ear-clipping triangulation of a simple polygon given as [[x, z], ...] (no repeated closing point).
 * Handles concave outlines and either winding. Returns index triples. Bounded: if the outline is
 * degenerate or self-intersecting it falls back to a fan instead of looping forever. */
export function triangulatePolygon(pts) {
    const n = pts.length;
    if (n < 3)
        return [];
    let area = 0;
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        area += pts[i][0] * pts[j][1] - pts[j][0] * pts[i][1];
    }
    const idx = pts.map((_, i) => i);
    if (area < 0)
        idx.reverse();
    const cross = (a, b, c) => (pts[b][0] - pts[a][0]) * (pts[c][1] - pts[a][1]) - (pts[b][1] - pts[a][1]) * (pts[c][0] - pts[a][0]);
    const inTri = (p, a, b, c) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
    const tris = [];
    let guard = n * n + 10;
    while (idx.length > 3 && guard-- > 0) {
        let clipped = false;
        for (let i = 0; i < idx.length; i++) {
            const a = idx[(i + idx.length - 1) % idx.length], b = idx[i], c = idx[(i + 1) % idx.length];
            if (cross(a, b, c) <= 1e-9)
                continue; // reflex or degenerate corner
            let ear = true;
            for (const p of idx) {
                if (p !== a && p !== b && p !== c && inTri(p, a, b, c)) {
                    ear = false;
                    break;
                }
            }
            if (!ear)
                continue;
            tris.push([a, b, c]);
            idx.splice(i, 1);
            clipped = true;
            break;
        }
        if (!clipped) {
            for (let k = 1; k < idx.length - 1; k++)
                tris.push([idx[0], idx[k], idx[k + 1]]);
            return tris;
        }
    }
    if (idx.length === 3)
        tris.push([idx[0], idx[1], idx[2]]);
    return tris;
}
export function buildingHeight(tags, id) {
    const t = tags || {};
    const h = parseFloat(String(t.height || '').replace(',', '.'));
    if (Number.isFinite(h) && h > 0)
        return Math.min(h, 400);
    const lv = parseFloat(t['building:levels']);
    if (Number.isFinite(lv) && lv > 0)
        return Math.min(lv * 3.2 + 1, 400);
    return 6 + ((Math.abs(id) || 0) % 5) * 1.5; // untagged: 6 to 12 m, deterministic
}
/* Overpass JSON -> [{ pts, h, tone, d }] in local metres, nearest the spawn first. */
export function parseBuildingWays(json, proj, half, spawnClear, maxCount) {
    const out = [];
    for (const el of (json && json.elements) || []) {
        if (el.type !== 'way' || !el.tags || !el.tags.building || !Array.isArray(el.geometry) || el.geometry.length < 4)
            continue; // buildings only (the same answer also carries roads)
        let pts = el.geometry.map(g => { const p = proj.toLocal(g.lat, g.lon); return [p.x, p.z]; });
        const f = pts[0], l = pts[pts.length - 1];
        if (Math.abs(f[0] - l[0]) < 1e-6 && Math.abs(f[1] - l[1]) < 1e-6)
            pts.pop();
        if (pts.length < 3 || pts.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1])))
            continue;
        let cx = 0, cz = 0;
        for (const p of pts) {
            cx += p[0];
            cz += p[1];
        }
        cx /= pts.length;
        cz /= pts.length;
        if (Math.abs(cx) > half || Math.abs(cz) > half)
            continue;
        pts = pts.map(([x, z]) => [Math.max(-half, Math.min(half, x)), Math.max(-half, Math.min(half, z))]);
        if (Math.hypot(cx, cz) < spawnClear || pts.some(p => Math.hypot(p[0], p[1]) < spawnClear))
            continue;
        out.push({ pts, h: buildingHeight(el.tags, el.id), tone: 0.62 + ((((el.id || 0) * 2654435761) >>> 0) % 1000) / 1000 * 0.25, d: Math.hypot(cx, cz) });
    }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, maxCount);
}
/* Extrude footprints into ONE merged mesh (walls + flat roof). Each building stands on the terrain:
 * its base goes 1 m below the lowest ground under it, its roof is level at the highest ground + height. */
export function buildBuildingsMesh(blds, heightAt) {
    const pos = [], idx = [], col = [];
    let vc = 0;
    for (const b of blds) {
        const pts = b.pts, n = pts.length;
        let gMin = Infinity, gMax = -Infinity;
        for (const [x, z] of pts) {
            const g = heightAt(x, z);
            if (g < gMin)
                gMin = g;
            if (g > gMax)
                gMax = g;
        }
        const base = gMin - 1, roof = gMax + b.h, t = b.tone;
        const wall = [t, t * 0.97, t * 0.93], top = [t * 0.8, t * 0.8, t * 0.82];
        for (let i = 0; i < n; i++) {
            const [x0, z0] = pts[i], [x1, z1] = pts[(i + 1) % n], v = vc;
            pos.push(x0, base, z0, x1, base, z1, x1, roof, z1, x0, roof, z0);
            for (let k = 0; k < 4; k++)
                col.push(wall[0], wall[1], wall[2]);
            idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
            vc += 4;
        }
        const v0 = vc;
        for (const [x, z] of pts) {
            pos.push(x, roof, z);
            col.push(top[0], top[1], top[2]);
        }
        vc += n;
        for (const [a, c, d] of triangulatePolygon(pts))
            idx.push(v0 + a, v0 + d, v0 + c); // reversed: faces up
    }
    return { positions: new Float32Array(pos), colors: new Float32Array(col), indices: new Uint32Array(idx), count: blds.length };
}
/* Box blur of a V x V grid, `passes` times with radius r cells (edges clamped). Two passes ~ a gaussian. */
export function blurGrid(a, V, r, passes) {
    r = Math.min(40, Math.floor(r));
    if (!(r >= 1))
        return a;
    const cl = k => Math.min(V - 1, Math.max(0, k)), W = 2 * r + 1;
    let src = a;
    for (let p = 0; p < passes; p++) {
        const dst = new Float32Array(a.length), out = new Float32Array(a.length);
        for (let j = 0; j < V; j++) {
            let acc = 0;
            for (let i = -r; i <= r; i++)
                acc += src[j * V + cl(i)];
            for (let i = 0; i < V; i++) {
                dst[j * V + i] = acc / W;
                acc += src[j * V + cl(i + r + 1)] - src[j * V + cl(i - r)];
            }
        }
        for (let i = 0; i < V; i++) {
            let acc = 0;
            for (let j = -r; j <= r; j++)
                acc += dst[cl(j) * V + i];
            for (let j = 0; j < V; j++) {
                out[j * V + i] = acc / W;
                acc += dst[cl(j + r + 1) * V + i] - dst[cl(j - r) * V + i];
            }
        }
        src = out;
    }
    return src;
}
/* OpenStreetMap highways -> flat ribbons draped on the terrain. highway=* -> [width m, colour]. */
export const ROAD_STYLE = {
    motorway: [14, 0x3a3b3e], trunk: [14, 0x3a3b3e], primary: [11, 0x3c3e41], secondary: [9, 0x3e4044], tertiary: [8, 0x404246],
    unclassified: [6, 0x45474b], residential: [6, 0x45474b], living_street: [5, 0x4d4f52], service: [4, 0x4b4d50],
    pedestrian: [5, 0x9a958a], footway: [2, 0xb7b3a7], path: [1.6, 0xa89f8a], steps: [2, 0xa8a49a], cycleway: [2.5, 0x6f806f], track: [3, 0x8b7b5b]
};
export function parseRoadWays(json, proj, half, maxPts) {
    const out = [];
    for (const el of (json && json.elements) || []) {
        const t = el.tags;
        if (el.type !== 'way' || !t || !t.highway || !Array.isArray(el.geometry) || el.geometry.length < 2)
            continue;
        const st = ROAD_STYLE[String(t.highway).replace(/_link$/, '')];
        if (!st)
            continue;
        if (t.tunnel === 'yes' || t.tunnel === 'building_passage' || t.covered === 'yes')
            continue; // underground: not visible from above
        const pts = el.geometry.map(g => proj.toLocal(g.lat, g.lon)).filter(p => Number.isFinite(p.x) && Number.isFinite(p.z)).map(p => [p.x, p.z]);
        const pieces = [];
        let cur = [];
        for (const p of pts) {
            if (Math.abs(p[0]) <= half && Math.abs(p[1]) <= half)
                cur.push(p);
            else {
                if (cur.length > 1)
                    pieces.push(cur);
                cur = [];
            }
        }
        if (cur.length > 1)
            pieces.push(cur);
        const wTag = Number(t.width), w = wTag > 0 && wTag < 40 ? wTag : st[0];
        for (const pc of pieces)
            out.push({ pts: pc, w, color: st[1], d: Math.hypot(pc[0][0], pc[0][1]) });
    }
    out.sort((a, b) => a.d - b.d);
    const kept = [];
    let n = 0;
    for (const r of out) {
        if (n + r.pts.length > maxPts)
            break;
        n += r.pts.length;
        kept.push(r);
    }
    return kept;
}
export function buildRoadMesh(roads, heightAt, maxVerts) {
    const pos = [], col = [], idx = [];
    let count = 0;
    for (const r of roads) {
        const P = [r.pts[0]]; // resample to <= 4 m steps so the ribbon follows the terrain
        for (let i = 1; i < r.pts.length; i++) {
            const a = r.pts[i - 1], b = r.pts[i], n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 4));
            for (let k = 1; k <= n; k++)
                P.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
        }
        if (pos.length / 3 + P.length * 2 > maxVerts)
            break;
        const lin = v => Math.pow(v / 255, 2.2), c = [lin((r.color >> 16) & 255), lin((r.color >> 8) & 255), lin(r.color & 255)], base = pos.length / 3, hw = r.w / 2;
        for (let i = 0; i < P.length; i++) {
            const p0 = P[Math.max(0, i - 1)], p1 = P[Math.min(P.length - 1, i + 1)];
            let dx = p1[0] - p0[0], dz = p1[1] - p0[1];
            const L = Math.hypot(dx, dz) || 1;
            dx /= L;
            dz /= L;
            const nx = -dz, nz = dx; // left of the direction of travel, seen from above
            for (const sgn of [1, -1]) {
                const x = P[i][0] + nx * hw * sgn, z = P[i][1] + nz * hw * sgn;
                pos.push(x, heightAt(x, z) + 0.18, z);
                col.push(c[0], c[1], c[2]);
            }
        }
        for (let i = 0; i < P.length - 1; i++) {
            const a = base + i * 2;
            idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
        } // upward-facing
        count++;
    }
    return { positions: new Float32Array(pos), colors: new Float32Array(col), indices: new Uint32Array(idx), count };
}
/* ---- network (browser only; each piece fails safe on its own) ---- */
export function loadImageCors(url) {
    return new Promise((res, rej) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => res(img);
        img.onerror = () => rej(new Error('image failed: ' + url));
        img.src = url;
    });
}
/* Asks several Overpass mirrors at once and takes the first good answer. A mirror that fails (HTTP error, timeout,
 * or a "runtime error" remark with HTTP 200) immediately lets the next one start; the others start after `staggerMs`. */
export function postOverpass(query, timeoutMs, servers, staggerMs, fetchFn) {
    servers = servers || REAL.OVERPASS;
    staggerMs = staggerMs == null ? REAL.OVERPASS_STAGGER_MS : staggerMs;
    fetchFn = fetchFn || fetch;
    return new Promise((resolve, reject) => {
        const errors = [], ctls = [], timers = [], started = servers.map(() => false);
        let done = false, failed = 0;
        const stop = () => { done = true; timers.forEach(clearTimeout); ctls.forEach(c => c.abort()); };
        const launch = async (i) => {
            if (done || started[i])
                return;
            started[i] = true;
            const host = new URL(servers[i]).host, ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeoutMs);
            ctls.push(ctl);
            timers.push(t);
            try {
                const r = await fetchFn(servers[i], { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query), signal: ctl.signal });
                if (!r.ok)
                    throw new Error('HTTP ' + r.status);
                const json = await r.json();
                if (!json || !Array.isArray(json.elements))
                    throw new Error('unreadable reply');
                if (json.remark && /runtime error|timed out|out of memory/i.test(json.remark))
                    throw new Error('server busy');
                if (!done) {
                    stop();
                    json.__server = host;
                    resolve(json);
                }
            }
            catch (e) {
                if (done)
                    return;
                errors.push(host + ' ' + (e && e.name === 'AbortError' ? 'timed out' : ((e && e.message) || 'failed')));
                failed++;
                const nxt = started.indexOf(false);
                if (nxt >= 0)
                    launch(nxt);
                else if (failed === servers.length) {
                    stop();
                    reject(new Error(errors.join('; ')));
                }
            }
            finally {
                clearTimeout(t);
            }
        };
        servers.forEach((_, i) => { if (i > 0)
            timers.push(setTimeout(() => launch(i), i * staggerMs)); });
        launch(0);
    });
}
export async function fetchElevation(proj, half) {
    const R = tileRangeFor(proj, half, REAL.TERRAIN_ZOOM);
    if (R.nx * R.ny > 16)
        throw new Error('too many elevation tiles');
    const W = R.nx * 256, H = R.ny * 256, cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const jobs = [];
    for (let j = 0; j < R.ny; j++)
        for (let i = 0; i < R.nx; i++) {
            jobs.push(loadImageCors(REAL.terrainUrl(R.z, R.tx0 + i, R.ty0 + j)).then(img => ctx.drawImage(img, i * 256, j * 256)));
        }
    await Promise.all(jobs);
    const px = ctx.getImageData(0, 0, W, H).data, data = new Float32Array(W * H); // throws if the canvas is tainted (no CORS)
    for (let k = 0; k < W * H; k++)
        data[k] = decodeTerrarium(px[k * 4], px[k * 4 + 1], px[k * 4 + 2]);
    return makeElevationSampler({ z: R.z, tx0: R.tx0, ty0: R.ty0, W, H, data });
}
export async function fetchImagery(proj, half) {
    let z = REAL.IMAGERY_ZOOM, R = tileRangeFor(proj, half, z);
    while (R.nx * R.ny > REAL.MAX_TILES && z > 15) {
        z--;
        R = tileRangeFor(proj, half, z);
    }
    if (R.nx * R.ny > REAL.MAX_TILES)
        throw new Error('too many imagery tiles');
    const W = R.nx * 256, H = R.ny * 256, cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#56624a';
    ctx.fillRect(0, 0, W, H);
    const jobs = [];
    for (let j = 0; j < R.ny; j++)
        for (let i = 0; i < R.nx; i++) {
            jobs.push(loadImageCors(REAL.imageryUrl(R.z, R.tx0 + i, R.ty0 + j)).then(img => { ctx.drawImage(img, i * 256, j * 256); return 1; }, () => 0));
        }
    const ok = (await Promise.all(jobs)).reduce((a, b) => a + b, 0);
    if (!ok)
        throw new Error('no imagery tiles loaded');
    return { canvas: cv, z: R.z, tx0: R.tx0, ty0: R.ty0, W, H };
}
/* Orchestrates the downloads. Never throws: returns what it could get plus plain-language status. */
export async function buildRealWorld(opts, progress) {
    const half = REAL.AREA_M / 2, proj = makeProjector(opts.lat, opts.lon);
    const info = { terrain: 'flat (no elevation data)', imagery: 'none', buildings: 0, roads: 0, notes: [] };
    // All three downloads start at once (so a slow server doesn't add to the others); each one that
    // fails is reported and skipped on its own instead of failing the whole map.
    progress(22, 'Downloading elevation, satellite imagery and buildings');
    const bbox = h => { const a = proj.toLatLon(-h, -h), b = proj.toLatLon(h, h); return `${b.lat},${a.lon},${a.lat},${b.lon}`; };
    const mkQuery = h => `[out:json][timeout:60];(way["building"](${bbox(h)});way["highway"](${bbox(h)}););out geom qt;`; // buildings + roads/paths in one answer
    const pElev = fetchElevation(proj, half).catch(e => { info.notes.push('elevation unavailable'); console.warn('[drone-sim] elevation failed:', e); return null; });
    const pImg = fetchImagery(proj, half).catch(e => { info.notes.push('imagery unavailable'); console.warn('[drone-sim] imagery failed:', e); return null; });
    const pWays = (async () => {
        try {
            const j = await postOverpass(mkQuery(half), REAL.OVERPASS_TIMEOUT_MS);
            info.notes.push('via ' + j.__server);
            return j;
        }
        catch (e1) {
            console.warn('[drone-sim] buildings/roads failed (full area):', e1);
            try {
                const j = await postOverpass(mkQuery(half / 2), 25000);
                info.notes.push('servers busy: only the central ' + half + ' m of buildings and roads loaded, via ' + j.__server);
                return j;
            }
            catch (e2) {
                console.warn('[drone-sim] buildings/roads failed (centre):', e2);
                info.notes.push('buildings and roads unavailable: ' + String(e2.message).slice(0, 170));
                return null;
            }
        }
    })();
    const sampler = await pElev;
    if (sampler)
        info.terrain = 'real elevation';
    progress(40, 'Building terrain');
    const smoothCells = Number.isFinite(opts.smooth) ? Math.max(0, Math.min(20, opts.smooth)) : REAL.SMOOTH_CELLS;
    const grid = buildTerrainGrid(sampler, proj, half, REAL.GRID, REAL.FLATTEN_R0, REAL.FLATTEN_R1, smoothCells);
    progress(50, 'Waiting for satellite imagery');
    const imagery = await pImg;
    if (imagery)
        info.imagery = 'satellite';
    progress(60, 'Waiting for buildings and roads (up to a minute in dense cities)');
    const json = await pWays;
    const ways = json ? parseBuildingWays(json, proj, half, REAL.SPAWN_CLEAR, REAL.MAX_BUILDINGS) : [];
    progress(66, 'Extruding buildings');
    const bmesh = buildBuildingsMesh(ways, grid.heightAt);
    info.buildings = bmesh.count;
    const rmesh = buildRoadMesh(json ? parseRoadWays(json, proj, half, 30000) : [], grid.heightAt, REAL.MAX_ROAD_VERTS);
    info.roads = rmesh.count;
    return { proj, grid, imagery, bmesh, rmesh, info, half };
}
/* ===== REAL-WORLD MAP DATA (end) ===== */
//# sourceMappingURL=realworld.js.map