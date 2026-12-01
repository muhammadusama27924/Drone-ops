/* Builds the sky, terrain, buildings, pads and gates for the chosen map (loadEnvironment). */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { CONFIG, MAP_SEGS, MAP_SIZE, MAX_HILL, PAD_RADIUS, SKID_DROP } from './config.js';
import { fbm2 } from './noise.js';
import { REAL, buildRealWorld, buildTerrainUVs } from './realworld.js';
import { FACTORY, TOWER, buildFactoryTerrain, factoryColliders, factoryColors, factoryHeightFn, factoryMountainMesh, towerRadius } from './refinery.js';
/* Loads (or procedurally builds) the sky and terrain, and scatters obstacles,
 * landing pads and nav gates over it. Returns everything main() needs to wire
 * up physics colliders and the flight HUD. Drives the loading-overlay progress
 * bar throughout, since terrain/collider generation is the slow part of startup. */
export async function loadEnvironment(scene, renderer, sun, mapId, realOpts) {
    const isCity = mapId === 'city';
    const isReal = mapId === 'real';
    const isFactory = mapId === 'factory';
    let realInfo = null, floorY;
    const overlay = document.getElementById('loadingOverlay');
    const fill = document.getElementById('loadingFill');
    const text = document.getElementById('loadingText');
    const sub = document.getElementById('loadingSub');
    const setProgress = (pct, label) => {
        fill.style.width = `${Math.round(pct)}%`;
        if (label)
            sub.textContent = label;
    };
    const tick = () => new Promise(r => requestAnimationFrame(r)); // yield a frame so the bar actually paints
    const manager = new THREE.LoadingManager();
    manager.onProgress = (url, loaded, total) => setProgress(10 + 30 * (loaded / Math.max(1, total)), `Fetching ${url.split('/').pop()}`);
    text.textContent = 'Loading 3D Map Environment...';
    setProgress(2, 'Preparing renderer');
    await tick();
    /* ---- Sky: a real HDRI if configured, otherwise a gradient sky dome with a sun glow ---- */
    let sky;
    setProgress(8, 'Building sky');
    if (CONFIG.hdriUrl) {
        const pmrem = new THREE.PMREMGenerator(renderer);
        pmrem.compileEquirectangularShader();
        const hdr = await new RGBELoader(manager).setDataType(THREE.HalfFloatType).loadAsync(CONFIG.hdriUrl);
        const envMap = pmrem.fromEquirectangular(hdr).texture;
        scene.background = envMap;
        scene.environment = envMap;
        hdr.dispose();
        pmrem.dispose();
    }
    else {
        // Procedural gradient dome: horizon -> zenith colour blend, plus a soft glow around the sun direction
        const skyMat = new THREE.ShaderMaterial({
            side: THREE.BackSide, depthWrite: false, fog: false,
            uniforms: {
                uTop: { value: new THREE.Color(0x3a6fd8) }, uHorizon: { value: new THREE.Color(0xcfe0ee) },
                uGround: { value: new THREE.Color(0x9fb0bd) }, uSunDir: { value: new THREE.Vector3(0, 1, 0) }
            },
            vertexShader: `varying vec3 vDir; void main() { vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
            fragmentShader: `
        varying vec3 vDir; uniform vec3 uTop, uHorizon, uGround; uniform vec3 uSunDir;
        void main() {
          float h = vDir.y;
          vec3 col = h > 0.0 ? mix(uHorizon, uTop, pow(h, 0.55)) : mix(uHorizon, uGround, pow(-h, 0.4));
          float sun = pow(max(dot(normalize(vDir), normalize(uSunDir)), 0.0), 128.0);
          float glow = pow(max(dot(normalize(vDir), normalize(uSunDir)), 0.0), 6.0) * 0.25;
          col += vec3(1.0, 0.92, 0.75) * (sun * 1.4 + glow);
          gl_FragColor = vec4(col, 1.0);
        }`
        });
        sky = new THREE.Mesh(new THREE.SphereGeometry(MAP_SIZE * 2.4, 24, 16), skyMat);
        sky.userData.heat = 0.04; // FLIR: sky reads cold
        sky.userData.isSky = true;
        scene.add(sky);
    }
    await tick();
    /* ---- Terrain: a GLTF map if configured, otherwise a procedural heightmap ---- */
    let terrain, terrainHeight, heightData = null, buildings = new THREE.Group(), gltfColliderMeshes = null;
    setProgress(20, 'Generating heightmap');
    if (CONFIG.mapModelUrl) {
        const gltf = await new GLTFLoader(manager).loadAsync(CONFIG.mapModelUrl);
        terrain = gltf.scene;
        gltfColliderMeshes = [];
        terrain.traverse(o => {
            if (o.isMesh) {
                o.castShadow = o.receiveShadow = true;
                o.userData.heat = o.userData.heat ?? 0.12; // buildings/terrain read cold by default under FLIR
                gltfColliderMeshes.push(o);
            }
        });
        scene.add(terrain);
        terrainHeight = () => SKID_DROP - 1; // no analytic height for an arbitrary model; AGL falls back to the raycast sensor
    }
    else if (isReal) {
        // A real place: elevation + satellite imagery + OpenStreetMap buildings (see REAL-WORLD MAP DATA above).
        const rw = await buildRealWorld(realOpts, setProgress);
        realInfo = rw.info;
        const g = rw.grid;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
        geo.setIndex(new THREE.BufferAttribute(g.indices, 1));
        let terrainMat;
        if (rw.imagery) {
            geo.setAttribute('uv', new THREE.BufferAttribute(buildTerrainUVs(g.positions, rw.proj, rw.imagery), 2));
            const tex = new THREE.CanvasTexture(rw.imagery.canvas);
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
            terrainMat = new THREE.MeshStandardMaterial({ map: tex, roughness: 1, metalness: 0 });
        }
        else {
            terrainMat = new THREE.MeshStandardMaterial({ color: 0x56624a, roughness: 1, metalness: 0 });
        }
        geo.computeVertexNormals();
        terrain = new THREE.Mesh(geo, terrainMat);
        terrain.receiveShadow = true;
        terrain.userData.heat = 0.08; // cold ambient ground under FLIR
        scene.add(terrain);
        terrainHeight = g.heightAt;
        gltfColliderMeshes = [terrain]; // terrain collides as a trimesh built from the very same vertices
        if (rw.bmesh.count > 0) {
            const bgeo = new THREE.BufferGeometry();
            bgeo.setAttribute('position', new THREE.BufferAttribute(rw.bmesh.positions, 3));
            bgeo.setAttribute('color', new THREE.BufferAttribute(rw.bmesh.colors, 3));
            bgeo.setIndex(new THREE.BufferAttribute(rw.bmesh.indices, 1));
            bgeo.computeVertexNormals();
            const bm = new THREE.Mesh(bgeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.05, side: THREE.DoubleSide }));
            bm.castShadow = bm.receiveShadow = true;
            bm.userData.heat = 0.16; // cold structural surface under FLIR
            buildings.add(bm);
            gltfColliderMeshes.push(bm); // every building collides, walls and roofs
        }
        if (rw.rmesh.count > 0) { // roads and paths: flat ribbons just above the ground (visual only, no physics, not in `buildings`)
            const rgeo = new THREE.BufferGeometry();
            rgeo.setAttribute('position', new THREE.BufferAttribute(rw.rmesh.positions, 3));
            rgeo.setAttribute('color', new THREE.BufferAttribute(rw.rmesh.colors, 3));
            rgeo.setIndex(new THREE.BufferAttribute(rw.rmesh.indices, 1));
            rgeo.computeVertexNormals();
            const rm = new THREE.Mesh(rgeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
            rm.receiveShadow = true;
            scene.add(rm);
        }
        floorY = g.minH - 20; // safety floor below the lowest ground, not at a fixed y
    }
    else if (isFactory) {
        // Fictional factory + earthworks site: real 3D trench terrain, collision = trimesh of the drawn vertices (see FACTORY).
        const g = buildFactoryTerrain(factoryHeightFn());
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
        geo.setAttribute('color', new THREE.BufferAttribute(factoryColors(g), 3));
        geo.setIndex(new THREE.BufferAttribute(g.indices, 1));
        geo.computeVertexNormals();
        terrain = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.97, metalness: 0 }));
        terrain.receiveShadow = true;
        terrain.userData.heat = 0.08;
        scene.add(terrain);
        terrainHeight = g.heightAt;
        gltfColliderMeshes = [terrain];
        floorY = g.minH - 20; // safety floor well below the deepest trench
    }
    else {
        const half = MAP_SIZE / 2;
        const cityPadRadius = 16;
        terrainHeight = isCity
            ? (x, z) => 0 // flat tarmac: visual ground and the flat physics floor now agree everywhere
            : (x, z) => {
                const d = Math.hypot(x, z);
                const h = (fbm2(x, z) * 0.5 + 0.5) * MAX_HILL; // remapped to 0..MAX_HILL (hills, never craters)
                const clear = THREE.MathUtils.smoothstep(d, PAD_RADIUS, PAD_RADIUS + 6); // flat clearing at the spawn pad
                return h * clear;
            };
        const geo = new THREE.PlaneGeometry(MAP_SIZE, MAP_SIZE, MAP_SEGS, MAP_SEGS);
        geo.rotateX(-Math.PI / 2);
        const posAttr = geo.attributes.position;
        const colors = new Float32Array(posAttr.count * 3);
        const low = isCity ? new THREE.Color(0x2b2e33) : new THREE.Color(0x4c6b3a);
        const mid = isCity ? new THREE.Color(0x33373d) : new THREE.Color(0x6a7a52);
        const high = isCity ? new THREE.Color(0x3d4148) : new THREE.Color(0x9a9284);
        const tmpColor = new THREE.Color();
        for (let i = 0; i < posAttr.count; i++) {
            const x = posAttr.getX(i), z = posAttr.getZ(i);
            const h = terrainHeight(x, z);
            posAttr.setY(i, h);
            const t = THREE.MathUtils.clamp(h / MAX_HILL, 0, 1);
            tmpColor.copy(t < 0.5 ? low.clone().lerp(mid, t * 2) : mid.clone().lerp(high, (t - 0.5) * 2));
            colors[i * 3] = tmpColor.r;
            colors[i * 3 + 1] = tmpColor.g;
            colors[i * 3 + 2] = tmpColor.b;
        }
        geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        geo.computeVertexNormals();
        const terrainMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
        terrain = new THREE.Mesh(geo, terrainMat);
        terrain.receiveShadow = true;
        terrain.userData.heat = 0.08; // cold ambient ground under FLIR
        scene.add(terrain);
        // Rapier heightfield samples, independent of the Three.js vertex order: i (x) fastest, j (z) slowest,
        // matching Rapier's "heights[i + j*(nrows+1)]" column-major convention.
        const nrows = MAP_SEGS, ncols = MAP_SEGS;
        const heights = new Float32Array((nrows + 1) * (ncols + 1));
        for (let j = 0; j <= ncols; j++) {
            const z = -half + j * (MAP_SIZE / ncols);
            for (let i = 0; i <= nrows; i++) {
                heights[i + j * (nrows + 1)] = terrainHeight(-half + i * (MAP_SIZE / nrows), z);
            }
        }
        heightData = { nrows, ncols, heights, size: MAP_SIZE };
    }
    setProgress(45, 'Placing obstacles');
    await tick();
    /* ---- Procedural buildings: boxes the drone can collide with (walls) and land on (roofs) ---- */
    const buildingBoxes = []; // { x, z, hx, hy, hz } for the physics pass in main()
    const buildingCylinders = []; // { x, y, z, hh, r }: tanks, towers, columns (vertical cylinders)
    function addBuilding(x, z, w, h, d, ry = 0) {
        const mat = new THREE.MeshStandardMaterial({ color: 0x6b7280, roughness: 0.8, metalness: 0.05 });
        const b = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
        const gy = terrainHeight(x, z);
        b.position.set(x, gy + h / 2, z);
        b.rotation.y = ry;
        b.castShadow = b.receiveShadow = true;
        b.userData.heat = 0.16; // cold structural surface under FLIR
        buildings.add(b);
        buildingBoxes.push({ x, y: gy + h / 2, z, hx: w / 2, hy: h / 2, hz: d / 2, ry });
    }
    const BUILDING_SPOTS = (isReal || isFactory) ? [] : isCity ? [
        [55, -45, 14, 22, 14, 0.3], [-70, -35, 12, 15, 18, -0.4], [85, 40, 16, 32, 16, 0.1],
        [-80, 50, 13, 48, 13, 0.6], [0, -90, 20, 18, 14, 0], [-45, 90, 11, 26, 11, 0.2],
        [120, -10, 15, 38, 15, -0.2], [-120, -70, 10, 20, 10, 0.5], [40, 110, 13, 44, 13, 0.1],
        [-30, -120, 12, 16, 12, -0.3], [100, 100, 11, 24, 11, 0.4]
    ] : [
        [40, -30, 10, 14, 10, 0.3], [-45, -22, 8, 9, 14, -0.4], [55, 25, 12, 20, 12, 0.1],
        [-50, 30, 9, 7, 9, 0.6], [0, -55, 16, 11, 9, 0], [-30, 55, 7, 16, 7, 0.2]
    ];
    for (const [x, z, w, h, d, ry] of BUILDING_SPOTS)
        addBuilding(x, z, w, h, d, ry);
    scene.add(buildings);
    setProgress(60, 'Marking landing pads');
    await tick();
    /* ---- Landing pads: illuminated targets, warm under FLIR, one at the spawn point ---- */
    const landingPads = new THREE.Group();
    function addPad(x, z, label, yOverride) {
        const gy = yOverride !== undefined ? yOverride : terrainHeight(x, z);
        const pad = new THREE.Group();
        const disc = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 3.2, 0.15, 32), new THREE.MeshStandardMaterial({ color: 0x1c2836, roughness: 0.6 }));
        disc.position.y = 0.075;
        disc.receiveShadow = disc.castShadow = true;
        disc.userData.heat = 0.55;
        const ring = new THREE.Mesh(new THREE.TorusGeometry(2.7, 0.08, 8, 40), new THREE.MeshStandardMaterial({ color: 0xffb347, emissive: 0xff8c1a, emissiveIntensity: 1.6, roughness: 0.4 }));
        ring.rotation.x = Math.PI / 2;
        ring.position.y = 0.16;
        ring.userData.heat = 0.7;
        pad.add(disc, ring, new THREE.PointLight(0xffb347, 6, 12, 2));
        pad.userData.label = label;
        pad.position.set(x, gy, z);
        landingPads.add(pad);
    }
    if (isCity) {
        addPad(0, 0, 'Home pad'); // central helipad, on the raised tarmac disc
        // Rooftop pads on three buildings at different elevations: shortest, median, tallest
        const byHeight = [...BUILDING_SPOTS].sort((a, b) => a[3] - b[3]);
        [byHeight[0], byHeight[Math.floor(byHeight.length / 2)], byHeight[byHeight.length - 1]].forEach((s, i) => {
            addPad(s[0], s[2], 'Rooftop pad ' + (i + 1), s[3]);
        });
    }
    else if (isFactory) {
        for (const [x, z, label, y] of FACTORY.pads)
            addPad(x, z, label, y);
        const eb = FACTORY.pads[1]; // tall translucent beacon over the emergency landing pad, visible from anywhere on the site
        const beacon = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 70, 8, 1, true), new THREE.MeshBasicMaterial({ color: 0xff5a3c, transparent: true, opacity: 0.4, depthWrite: false }));
        beacon.position.set(eb[0], 35, eb[1]);
        scene.add(beacon);
        const mk = (c, r, m) => new THREE.MeshStandardMaterial({ color: c, roughness: r, metalness: m });
        const MAT = { steel: mk(0x565c63, 0.55, 0.6), pipe: mk(0x474c44, 0.6, 0.55), tank: mk(0xcdc8ba, 0.75, 0.25), rim: mk(0x6b6e6a, 0.7, 0.4), white: mk(0xe2dfd6, 0.85, 0.05), band: mk(0x8d5b49, 0.85, 0.05) };
        MAT.white.side = THREE.DoubleSide;
        MAT.band.side = THREE.DoubleSide;
        const add = (mesh, heat = 0.16) => { mesh.castShadow = mesh.receiveShadow = true; mesh.userData.heat = heat; buildings.add(mesh); return mesh; };
        const col = factoryColliders();
        for (const [cx, cy, cz, sx, sy, sz] of col.boxes)
            buildingBoxes.push({ x: cx, y: cy, z: cz, hx: sx / 2, hy: sy / 2, hz: sz / 2, ry: 0 });
        for (const [cx, cy, cz, hh, r] of col.cyls)
            buildingCylinders.push({ x: cx, y: cy, z: cz, hh, r });
        // Pipe racks: legs + cross beams as ONE instanced draw call, then three pipes along each rack.
        const frame = col.boxes.filter(b => b[6] !== 'pipe');
        const im = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), MAT.steel, frame.length), m4 = new THREE.Matrix4(), q0 = new THREE.Quaternion();
        frame.forEach((b, i) => { m4.compose(new THREE.Vector3(b[0], b[1], b[2]), q0, new THREE.Vector3(b[3], b[4], b[5])); im.setMatrixAt(i, m4); });
        im.frustumCulled = false;
        add(im);
        for (const R of FACTORY.racks) {
            const ew = R.z0 === R.z1, len = Math.hypot(R.x1 - R.x0, R.z1 - R.z0);
            for (const o of [-1.5, 0, 1.5]) {
                const p = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 0.7, len, 14), MAT.pipe);
                if (ew) {
                    p.rotation.z = Math.PI / 2;
                    p.position.set((R.x0 + R.x1) / 2, R.h, R.z0 + o);
                }
                else {
                    p.rotation.x = Math.PI / 2;
                    p.position.set(R.x0 + o, R.h, (R.z0 + R.z1) / 2);
                }
                add(p, 0.3);
            }
        }
        for (const [x, z, r, h] of FACTORY.tanks) { // storage tanks: flat tops (the tank-top pad sits on one), rim flush with the collider top
            add(new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 36), MAT.tank)).position.set(x, h / 2, z);
            add(new THREE.Mesh(new THREE.CylinderGeometry(r + 0.25, r + 0.25, 0.5, 36), MAT.rim), 0.2).position.set(x, h - 0.25, z);
        }
        for (const [x, z, h, r] of FACTORY.columns) { // distillation columns with three platforms
            add(new THREE.Mesh(new THREE.CylinderGeometry(r, r * 0.9, h, 20), MAT.steel)).position.set(x, h / 2, z);
            for (const y of [10, 20, 30])
                add(new THREE.Mesh(new THREE.CylinderGeometry(r + 1.1, r + 1.1, 0.25, 20), MAT.rim), 0.2).position.set(x, y, z);
        }
        const prof = [];
        for (let y = 0; y <= TOWER.h + 0.01; y += 3)
            prof.push(new THREE.Vector2(towerRadius(y), y));
        const sc = document.createElement('canvas');
        sc.width = sc.height = 64;
        const sg = sc.getContext('2d'), gr = sg.createRadialGradient(32, 32, 2, 32, 32, 31);
        gr.addColorStop(0, 'rgba(255,255,255,0.9)');
        gr.addColorStop(1, 'rgba(255,255,255,0)');
        sg.fillStyle = gr;
        sg.fillRect(0, 0, 64, 64);
        const steamTex = new THREE.CanvasTexture(sc);
        for (const [x, z] of FACTORY.towers) { // cooling towers (lathe profile), a coloured band near the top, two soft steam puffs
            add(new THREE.Mesh(new THREE.LatheGeometry(prof, 40), MAT.white), 0.25).position.set(x, 0, z);
            const band = new THREE.Mesh(new THREE.CylinderGeometry(towerRadius(38) + 0.06, towerRadius(35) + 0.06, 3, 40, 1, true), MAT.band);
            band.position.set(x, 36.5, z);
            buildings.add(band);
            for (const [dx, dy, sz2] of [[0, 50, 26], [4, 62, 34]]) {
                const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: steamTex, transparent: true, opacity: 0.5, depthWrite: false }));
                sp.scale.set(sz2, sz2, 1);
                sp.position.set(x + dx, dy, z);
                scene.add(sp);
            }
        }
        // Roads: flat painted ribbons (not physics, not in `buildings`, so the altitude sensor still reads the ground).
        const rc = document.createElement('canvas');
        rc.width = 128;
        rc.height = 256;
        const rg = rc.getContext('2d');
        rg.fillStyle = '#3a3b3d';
        rg.fillRect(0, 0, 128, 256);
        for (let i = 0; i < 1800; i++) {
            const v = 40 + Math.random() * 40 | 0;
            rg.fillStyle = `rgb(${v},${v},${v + 2})`;
            rg.fillRect(Math.random() * 128, Math.random() * 256, 1.5, 1.5);
        }
        rg.fillStyle = '#d8d6cc';
        rg.fillRect(6, 0, 3, 256);
        rg.fillRect(119, 0, 3, 256);
        for (let y = 0; y < 256; y += 64)
            rg.fillRect(62, y, 4, 32);
        const roadTex = new THREE.CanvasTexture(rc);
        roadTex.wrapS = roadTex.wrapT = THREE.RepeatWrapping;
        roadTex.colorSpace = THREE.SRGBColorSpace;
        roadTex.anisotropy = 8;
        FACTORY.roads.forEach((rd, i) => {
            const ns = rd.x0 === rd.x1, len = Math.hypot(rd.x1 - rd.x0, rd.z1 - rd.z0), tex = roadTex.clone();
            tex.needsUpdate = true;
            tex.repeat.set(1, len / 20);
            const geo = new THREE.PlaneGeometry(rd.w, len);
            geo.rotateX(-Math.PI / 2);
            const road = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95, polygonOffset: true, polygonOffsetFactor: -1 - i, polygonOffsetUnits: -1 - i }));
            road.rotation.y = ns ? 0 : Math.PI / 2;
            road.position.set((rd.x0 + rd.x1) / 2, 0.03, (rd.z0 + rd.z1) / 2);
            road.receiveShadow = true;
            scene.add(road);
        });
        // Desert floor + mountain ring: visual only, beyond the playable edge.
        const desert = new THREE.Mesh(new THREE.CircleGeometry(1150, 48), new THREE.MeshStandardMaterial({ color: 0xb59f7a, roughness: 1 }));
        desert.rotation.x = -Math.PI / 2;
        desert.position.y = -0.05;
        scene.add(desert);
        const mm = factoryMountainMesh(), mgeo = new THREE.BufferGeometry();
        mgeo.setAttribute('position', new THREE.BufferAttribute(mm.positions, 3));
        mgeo.setAttribute('color', new THREE.BufferAttribute(mm.colors, 3));
        mgeo.setIndex(new THREE.BufferAttribute(mm.indices, 1));
        mgeo.computeVertexNormals();
        scene.add(new THREE.Mesh(mgeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1 })));
    }
    else if (isReal) {
        addPad(0, 0, 'Home pad'); // the terrain is flattened to y = 0 around here, so the pad sits level
    }
    else {
        addPad(0, 0, 'Home pad');
        addPad(60, -10, 'Forward pad');
    }
    scene.add(landingPads);
    setProgress(72, 'Placing nav gates');
    await tick();
    /* ---- Illuminated ring gates: a loop for navigation practice ---- */
    const gates = new THREE.Group();
    const GATE_SPOTS = isReal ? [] : isFactory ? (FACTORY.missions[realOpts && realOpts.mode] || FACTORY.missions.beginner).gates.map(i => FACTORY.gates[i]) : isCity
        ? [[30, -70, 8], [100, 10, 12], [60, 85, 10], [-50, 100, 9], [-100, -5, 11], [-15, -100, 7]]
        : [[20, -20, 3], [45, 5, 4.5], [20, 35, 3.5], [-20, 25, 4], [-35, -15, 3]];
    GATE_SPOTS.forEach(([x, z, y], i) => {
        const gy = terrainHeight(x, z);
        const hue = i / GATE_SPOTS.length;
        const color = new THREE.Color().setHSL(hue, 0.75, 0.55);
        const gate = new THREE.Mesh(new THREE.TorusGeometry(2.4, 0.14, 10, 32), new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1.4, roughness: 0.35 }));
        gate.position.set(x, gy + y, z);
        const next = GATE_SPOTS[(i + 1) % GATE_SPOTS.length];
        gate.lookAt(next[0], gy + y, next[1]);
        gate.userData.heat = 0.35;
        gate.add(new THREE.PointLight(color.getHex(), 4, 9, 2));
        gates.add(gate);
    });
    scene.add(gates);
    setProgress(85, 'Compiling colliders');
    await tick();
    setProgress(100, 'Ready');
    await tick();
    overlay.classList.add('hidden');
    return { terrainHeight, terrain, buildings, buildingBoxes, buildingCylinders, landingPads, gates, sky, heightData, gltfColliderMeshes, isReal, isFactory, floorY, realInfo, realHalf: REAL.AREA_M / 2, siteHalfX: isFactory ? FACTORY.HALF_X : REAL.AREA_M / 2, siteHalfZ: isFactory ? FACTORY.HALF_Z : REAL.AREA_M / 2 };
}
/* All setup runs after the WASM physics module has been initialised. */
//# sourceMappingURL=environment.js.map