/* Drone Ops simulator entry point: physics, flight controller, HUD, cameras, missions. */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import RAPIER from 'rapier';
import { SimAudio } from './audio.js';
import { AIR_DENSITY, ARMED_LINEAR_DAMPING, ARM_LENGTH, BATTERIES, BATTERY_TIME_SCALE, COLD_HEAT, DEADZONE, DEFAULT_BUILD, DISCHARGE_EFF, EXPO, FIXED_DT, FRAMES, G, GIMBAL_RATE, HOVER_Y, IDLE_FLOOR, IDLE_POWER_W, IDLE_RPM_VISUAL, LAND_BAND, MANUAL_THROTTLE_RATE, MAP_SIZE, MAX_SPIN, MAX_TILT, MAX_YAW_RATE, MOTORS, PLAY_RADIUS, SKID_DROP, SPORT_LINEAR_DAMPING, SPORT_TILT, VEHICLE_SPEED, WALL_HEIGHT, computeSpecs, VERSION } from './config.js';
import { loadEnvironment } from './environment.js';
import { FACTORY } from './refinery.js';
/* Global flight flag. Module scope is not global, so it lives on `window`;
 * type `isFlying = true` in the console to control the drone. */
window.isFlying = false;
async function main() {
    /* ---- Pre-flight config from the Mission Control portal (?pilot=&map=&props=) ----
     * Read once, up front, so both the customizer (props -> starting frame) and the
     * environment loader (map) can use the values before anything else initialises. */
    const launchParams = new URLSearchParams(window.location.search);
    const pilotName = (launchParams.get('pilot') || '').trim().slice(0, 16);
    const requestedMap = (launchParams.get('map') || 'hills').trim().toLowerCase();
    // Real-world map: ?map=real&lat=..&lon=..  (&place=name is only a label)
    const realLat = parseFloat(launchParams.get('lat')), realLon = parseFloat(launchParams.get('lon'));
    const realOk = Number.isFinite(realLat) && Number.isFinite(realLon) && Math.abs(realLat) <= 80 && Math.abs(realLon) <= 180;
    const realPlace = (launchParams.get('place') || '').trim().slice(0, 60);
    const effectiveMap = requestedMap === 'real' && !realOk ? 'hills' : requestedMap;
    const requestedProps = parseInt(launchParams.get('props'), 10);
    const padMapParam = (launchParams.get('padmap') || '').split(',').map(n => parseInt(n, 10));
    const padMapOverride = padMapParam.length === 4 && padMapParam.every(n => Number.isInteger(n) && n >= 0) ? padMapParam : null; // 7-20, matches FRAMES' sizeIn
    const MISSION_CONTROL_URL = 'index.html';
    const returnUrl = launchParams.get('return') || MISSION_CONTROL_URL;
    // "hills" and "city" are real, built environments. Range/kamikaze from the portal aren't
    // wired up yet, so say so rather than silently ignoring the choice.
    const BUILT_MAPS = ['hills', 'city', 'real', 'factory'];
    const pilotTag = document.getElementById('pilotTag');
    const tagLines = [];
    if (pilotName)
        tagLines.push('PILOT: ' + pilotName.toUpperCase());
    if (requestedMap === 'real' && !realOk)
        tagLines.push('real map needs valid lat & lon \u2192 flying Highland Hills');
    else if (requestedMap && !BUILT_MAPS.includes(requestedMap))
        tagLines.push(`map "${requestedMap}" not built yet \u2192 flying Highland Hills`);
    if (tagLines.length) {
        pilotTag.textContent = tagLines.join(' \u00b7 ');
        pilotTag.style.display = 'block';
    }
    await RAPIER.init();
    /* =====================================================================
     * Renderer, scene, camera, controls
     * ===================================================================== */
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping; // photoreal, high-contrast tone curve
    renderer.toneMappingExposure = 1.05;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    document.body.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0xbfd0e8, 140, MAP_SIZE * 0.72); // hides the terrain's edge in haze
    const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 2000);
    camera.position.set(5, 3, 6);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(0, 0.9, 0);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 1.5;
    controls.maxDistance = 60;
    controls.maxPolarAngle = Math.PI / 2 - 0.02;
    controls.update();
    /* Lighting (r155+ uses physical light units, hence the * PI to match Phase 1) */
    scene.add(new THREE.HemisphereLight(0xbfd4ff, 0x20242c, 0.6 * Math.PI));
    const sun = new THREE.DirectionalLight(0xffffff, 1.1 * Math.PI);
    sun.position.set(6, 10, 4);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 1, far: 30 });
    sun.shadow.bias = -0.0005;
    scene.add(sun, sun.target); // target moves with the drone so shadows follow it
    /* =====================================================================
     * 3D map environment: HDRI/gradient sky, heightmap terrain, obstacles,
     * landing pads and nav gates. Falls back to fully procedural content
     * when CONFIG.hdriUrl / CONFIG.mapModelUrl are left blank (the default).
     * ===================================================================== */
    const launchMode = Object.keys(FACTORY.missions).includes((launchParams.get('mode') || '').toLowerCase()) ? launchParams.get('mode').toLowerCase() : 'beginner';
    let sportMode = launchParams.get('sport') === '1'; // Sport mode: higher lean angle + less air drag. Off unless asked for; X or gamepad B toggles it
    const armedDamping = () => sportMode ? SPORT_LINEAR_DAMPING : (typePreset.damping || ARMED_LINEAR_DAMPING); // a drone type may set its own air drag (Commercial 0.64 -> about 20 km/h; Racing 0.37 -> about 40 km/h)
    const tiltEff = () => sportMode
        ? Math.min(SPORT_TILT, build.twr * 0.85 > 1 ? Math.acos(1 / (build.twr * 0.85)) : 0) // never more lean than the thrust can still hold
        : build.tiltLimit * typePreset.tiltMult;
    const sportBadge = document.createElement('div');
    sportBadge.style.cssText = 'position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:31;padding:4px 12px;border-radius:6px;background:rgba(255,90,60,.88);color:#fff;font:bold 12px ui-monospace,Menlo,Consolas,monospace;pointer-events:none;display:none';
    document.body.appendChild(sportBadge);
    let sportBadgeT = 0;
    function toggleSport() {
        sportMode = !sportMode;
        sportBadge.textContent = sportMode ? 'SPORT MODE ON \u00b7 X to switch off' : 'SPORT MODE OFF';
        sportBadge.style.display = 'block';
        clearTimeout(sportBadgeT);
        sportBadgeT = setTimeout(() => { sportBadge.style.display = 'none'; }, 2500);
    }
    const env = await loadEnvironment(scene, renderer, sun, effectiveMap, { lat: realLat, lon: realLon, mode: launchMode, smooth: launchParams.has('smooth') ? Number(launchParams.get('smooth')) : undefined });
    const { terrainHeight, terrain, buildings, landingPads, gates, sky } = env;
    pilotTag.textContent = (pilotTag.textContent ? pilotTag.textContent + ' \u00b7 ' : '') + 'v' + VERSION; // shown in the HUD tag so you can tell which copy of the file your browser is running
    pilotTag.style.display = 'block';
    if (env.isFactory) {
        scene.fog.near = 220;
        scene.fog.far = 900;
        pilotTag.textContent = (pilotTag.textContent ? pilotTag.textContent + ' \u00b7 ' : '') + 'REFINERY + EARTHWORKS TRAINING SITE (fictional) \u00b7 400 x 350 m';
        pilotTag.style.display = 'block';
    }
    if (env.isReal) {
        scene.fog.near = 350;
        scene.fog.far = 1600; // a real place needs a much longer view distance
        const ri = env.realInfo;
        const where = realPlace || `${realLat.toFixed(4)}, ${realLon.toFixed(4)}`;
        const status = `REAL WORLD: ${where} \u00b7 terrain: ${ri.terrain} \u00b7 imagery: ${ri.imagery} \u00b7 buildings: ${ri.buildings} \u00b7 roads: ${ri.roads}` + (ri.notes.length ? ` (${ri.notes.join(', ')})` : '');
        pilotTag.textContent = (pilotTag.textContent ? pilotTag.textContent + ' \u00b7 ' : '') + status;
        pilotTag.style.display = 'block';
        const attrib = document.createElement('div');
        attrib.textContent = '\u00a9 OpenStreetMap contributors \u00b7 Imagery \u00a9 Esri, Maxar, Earthstar Geographics \u00b7 Terrain: AWS Terrain Tiles';
        attrib.style.cssText = 'position:fixed;right:8px;bottom:6px;font:10.5px monospace;color:#c9d3e0;background:rgba(10,13,18,.55);padding:3px 7px;border-radius:5px;z-index:4;pointer-events:none;';
        document.body.appendChild(attrib);
    }
    /* =====================================================================
     * Procedural quadcopter (same visuals as Phase 1)
     * ===================================================================== */
    function createQuadcopter(armScale = 1) {
        const L = ARM_LENGTH * armScale; // arm length for this frame class
        const drone = new THREE.Group();
        const carbon = new THREE.MeshStandardMaterial({ color: 0x23262d, roughness: 0.55, metalness: 0.3 });
        const shell = new THREE.MeshStandardMaterial({ color: 0xe9edf2, roughness: 0.4, metalness: 0.1 });
        const metal = new THREE.MeshStandardMaterial({ color: 0x8a93a0, roughness: 0.3, metalness: 0.85 });
        const bladeMt = new THREE.MeshStandardMaterial({ color: 0x14161a, roughness: 0.6, side: THREE.DoubleSide });
        const lensMt = new THREE.MeshStandardMaterial({ color: 0x0a0c10, roughness: 0.1, metalness: 0.9 });
        // Thermal signature per material: a number, or 'motor' / 'battery' for live temperatures
        const heatOf = new Map([[carbon, 0.3], [shell, 'battery'], [metal, 'motor'], [bladeMt, 0.2], [lensMt, 0.3]]);
        const mesh = (geo, mat, x = 0, y = 0, z = 0) => {
            const m = new THREE.Mesh(geo, mat);
            m.position.set(x, y, z);
            m.castShadow = m.receiveShadow = true;
            m.userData.heat = heatOf.get(mat);
            return m;
        };
        // Body frame, top shell, camera gimbal (front = +X)
        drone.add(mesh(new THREE.BoxGeometry(0.7, 0.14, 0.5), carbon));
        drone.add(mesh(new THREE.BoxGeometry(0.5, 0.12, 0.36), shell, 0, 0.11, 0));
        drone.add(mesh(new THREE.SphereGeometry(0.09, 20, 16), carbon, 0.36, -0.06, 0));
        drone.add(mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.05, 16), lensMt, 0.44, -0.06, 0).rotateZ(Math.PI / 2));
        // Landing skids
        for (const side of [-1, 1]) {
            drone.add(mesh(new THREE.BoxGeometry(1.0 * armScale, 0.04, 0.04), carbon, 0, -SKID_DROP + 0.02, side * 0.38));
            for (const end of [-1, 1]) {
                drone.add(mesh(new THREE.BoxGeometry(0.03, 0.22, 0.03), carbon, end * 0.32 * armScale, -0.15, side * 0.36));
            }
        }
        // Arms, motors, LEDs, counter-rotating rotors
        const rotors = [];
        [45, 135, 225, 315].map(d => THREE.MathUtils.degToRad(d)).forEach((angle, i) => {
            const dx = Math.cos(angle), dz = Math.sin(angle);
            const mx = dx * L, mz = dz * L;
            const arm = mesh(new THREE.BoxGeometry(L, 0.06, 0.11), carbon, mx / 2, 0, mz / 2);
            arm.rotation.y = -angle;
            drone.add(arm);
            drone.add(mesh(new THREE.CylinderGeometry(0.11, 0.12, 0.13, 24), metal, mx, 0.07, mz));
            const led = new THREE.Mesh(new THREE.SphereGeometry(0.03, 12, 8), new THREE.MeshBasicMaterial({ color: dx > 0 ? 0xff3b3b : 0x3bff7a }));
            led.position.set(mx, -0.03, mz);
            drone.add(led);
            const rotor = new THREE.Group();
            rotor.position.set(mx, 0.16, mz);
            rotor.add(mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.05, 16), metal));
            const blade = mesh(new THREE.BoxGeometry(0.95 * armScale, 0.012, 0.09 * Math.sqrt(armScale)), bladeMt);
            blade.rotation.z = 0.08;
            rotor.add(blade);
            rotor.rotation.y = i * 0.7;
            rotor.userData.direction = i % 2 === 0 ? 1 : -1; // adjacent props counter-rotate
            drone.add(rotor);
            rotors.push(rotor);
        });
        drone.userData.rotors = rotors;
        return drone;
    }
    let drone = createQuadcopter(FRAMES[DEFAULT_BUILD.frame].armScale); // replaced when the frame changes
    scene.add(drone);
    /* =====================================================================
     * Physics world
     * ===================================================================== */
    const world = new RAPIER.World({ x: 0, y: -G, z: 0 });
    world.timestep = FIXED_DT;
    // A generous flat cuboid well below the lowest possible terrain point: a safety net so the
    // drone can never fall through the world even if a terrain/collider edge case is missed.
    world.createCollider(RAPIER.ColliderDesc.cuboid((env.isReal || env.isFactory) ? 1200 : 400, 0.5, (env.isReal || env.isFactory) ? 1200 : 400)
        .setTranslation(0, (env.isReal || env.isFactory) ? env.floorY : -5, 0).setFriction(0.9).setRestitution(0.1));
    if (env.heightData) {
        // Flat ground plane at y = 0, sized to the terrain. A real heightfield (matching the visual
        // hills exactly) was here before, but its exact column/row convention was never confirmed
        // against the real Rapier engine, and it turned out to cause the physics state to go
        // non-finite every frame right after arming -- the drone would freeze at a fixed altitude
        // and stop responding to any input, because the NaN-safety net was silently resetting it
        // back to the same pose every single step. This flat collider is simple enough to trust:
        // the hills still LOOK like hills (the visual terrain mesh is unchanged), the drone just
        // collides with a level plane rather than the actual slopes for now.
        const { size } = env.heightData;
        world.createCollider(RAPIER.ColliderDesc.cuboid(size / 2, 0.1, size / 2).setTranslation(0, -0.1, 0)
            .setFriction(0.9).setRestitution(0.1));
    }
    else if (env.gltfColliderMeshes) {
        // A loaded GLTF map: build a static trimesh collider per mesh so the drone collides with
        // building roofs, walls and any elevated surface in the model, not just a flat floor.
        for (const o of env.gltfColliderMeshes) {
            const g = o.geometry;
            if (!g || !g.attributes.position)
                continue;
            const verts = new Float32Array(g.attributes.position.array);
            const idx = g.index ? Uint32Array.from(g.index.array) : Uint32Array.from({ length: verts.length / 3 }, (_, i) => i);
            o.updateWorldMatrix(true, false);
            const desc = RAPIER.ColliderDesc.trimesh(verts, idx).setFriction(0.9).setRestitution(0.1);
            desc.setTranslation(o.position.x, o.position.y, o.position.z);
            desc.setRotation({ x: o.quaternion.x, y: o.quaternion.y, z: o.quaternion.z, w: o.quaternion.w });
            world.createCollider(desc);
        }
    }
    if (env.isReal || env.isFactory) {
        // Real area: four tall invisible walls at the edge of the downloaded square, so the drone can't leave the loaded data.
        const wx = env.siteHalfX, wz = env.siteHalfZ;
        for (const [x, z, hx, hz] of [[0, -wz, wx, 0.5], [0, wz, wx, 0.5], [-wx, 0, 0.5, wz], [wx, 0, 0.5, wz]]) {
            world.createCollider(RAPIER.ColliderDesc.cuboid(hx, 300, hz).setTranslation(x, 0, z).setFriction(0.3).setRestitution(0.1));
        }
    }
    else {
        // Boundary wall: a ring of static box colliders around the play area, so pilots can't fly off the map
        const WALL_SEGS = 24;
        for (let i = 0; i < WALL_SEGS; i++) {
            const a = (i / WALL_SEGS) * Math.PI * 2, chord = 2 * PLAY_RADIUS * Math.sin(Math.PI / WALL_SEGS);
            const x = Math.cos(a) * PLAY_RADIUS, z = Math.sin(a) * PLAY_RADIUS;
            world.createCollider(RAPIER.ColliderDesc.cuboid(chord / 2 + 0.3, WALL_HEIGHT / 2, 0.6)
                .setTranslation(x, WALL_HEIGHT / 2, z).setRotation({ x: 0, y: Math.sin((a + Math.PI / 2) / 2), z: 0, w: Math.cos((a + Math.PI / 2) / 2) })
                .setFriction(0.6).setRestitution(0.2));
        }
        { // Low-poly visual for the same boundary: a translucent, gently striped cylinder wall
            const wallMat = new THREE.MeshStandardMaterial({ color: 0xff6b4a, transparent: true, opacity: 0.18, side: THREE.DoubleSide, roughness: 0.6 });
            const wall = new THREE.Mesh(new THREE.CylinderGeometry(PLAY_RADIUS, PLAY_RADIUS, WALL_HEIGHT, 48, 1, true), wallMat);
            wall.position.y = WALL_HEIGHT / 2;
            scene.add(wall);
        }
    } // end: built-in maps' boundary ring
    // Building colliders: static boxes matching the visual boxes from loadEnvironment, so the
    // drone collides realistically with roofs and walls instead of clipping through them.
    for (const b of env.buildingBoxes) {
        world.createCollider(RAPIER.ColliderDesc.cuboid(b.hx, b.hy, b.hz)
            .setTranslation(b.x, b.y, b.z).setRotation({ x: 0, y: Math.sin(b.ry / 2), z: 0, w: Math.cos(b.ry / 2) })
            .setFriction(0.8).setRestitution(0.1));
    }
    for (const c of env.buildingCylinders) { // vertical cylinders (refinery tanks, towers, columns)
        world.createCollider(RAPIER.ColliderDesc.cylinder(c.hh, c.r).setTranslation(c.x, c.y, c.z).setFriction(0.8).setRestitution(0.1));
    }
    // Landing pad colliders: the flat ground collider is a plain slab at y = 0, but each pad's
    // disc is raised visual geometry (its own group position plus a local 0.075 offset, radius
    // 3.2, half-height 0.075 -- matching addPad() in loadEnvironment) -- without a matching
    // collider here the drone rested on the invisible flat floor underneath instead of on the
    // pad's visible surface, which is exactly why the pads looked hollow.
    if (landingPads) {
        for (const pad of landingPads.children) {
            world.createCollider(RAPIER.ColliderDesc.cylinder(0.075, 3.2)
                .setTranslation(pad.position.x, pad.position.y + 0.075, pad.position.z)
                .setFriction(0.8).setRestitution(0.1));
        }
    }
    // Dynamic rigid body for the drone. It must start ON TOP of the home pad: the pad now has a real
    // collider (disc top = pad group y + 0.15), so spawning at the old fixed height put the airframe
    // inside the disc, pinned underneath it with the motors jammed into its underside.
    const homePad = landingPads && landingPads.children[0];
    const spawnY = (homePad ? homePad.position.y + 0.15 : 0) + SKID_DROP + 0.02;
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic()
        .setCcdEnabled(!!(env.isReal || env.isFactory)) // thin trimesh walls/roofs: stop a fast drone tunnelling through them
        .setTranslation(0, spawnY, 0)
        .setLinearDamping(ARMED_LINEAR_DAMPING) // air drag: keeps translation from running away
        .setAngularDamping(2.5) // keeps the airframe from spinning/wobbling
    );
    /* =====================================================================
     * Shared state (declared before the build code below runs)
     * ===================================================================== */
    const clamp = THREE.MathUtils.clamp;
    const wind = { speed: 0, dir: 0 }; // km/h, and the compass bearing the wind blows FROM
    let manualThrottle = 0, holdValid = false;
    // Height of whatever surface is under (x, z): terrain, or a landing-pad disc if we are over one.
    const surfaceHeight = (x, z) => {
        let h = terrainHeight(x, z);
        for (const pad of landingPads.children) {
            if (Math.hypot(x - pad.position.x, z - pad.position.z) <= 3.2)
                h = Math.max(h, pad.position.y + 0.15);
        }
        return h;
    };
    let missionGates = 0, missionCrashes = 0, prevSpeed = 0;
    const clearedGates = new Set();
    /* ---- Factory training missions: gates flown in order, timer, impacts, valid-landing check, score, reset to last safe pose ---- */
    const FM = env.isFactory ? FACTORY.missions[launchMode] : null;
    let lastImpactT = -9, fmT0 = null, fmDone = null, fmResets = 0, fmSafe = null, fmSafeT = -9;
    const fmBox = FM ? document.createElement('div') : null;
    if (FM) {
        fmBox.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:30;padding:6px 12px;border:1px solid rgba(47,216,255,.4);border-radius:6px;background:rgba(8,12,18,.72);color:#dff6ff;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;text-align:center;pointer-events:none;white-space:pre';
        document.body.appendChild(fmBox);
    }
    const mmss = t => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    const fmScore = el => Math.max(0, Math.round(1000 - 50 * missionCrashes - 25 * fmResets - Math.max(0, el - FM.par)));
    function fmTick(mp, speed) {
        if (!FM || fmDone)
            return;
        if (fmT0 === null) {
            if (window.isFlying)
                fmT0 = simTime;
            else
                return;
        } // the clock starts when you first arm
        if (simTime - fmSafeT > 1 && !landed && aglReading >= 1.5 && speed <= 10 && simTime - lastImpactT > 1.5) { // remember a safe place to come back to
            const r = body.rotation();
            fmSafe = { x: mp.x, y: mp.y, z: mp.z, yaw: new THREE.Euler().setFromQuaternion(new THREE.Quaternion(r.x, r.y, r.z, r.w), 'YXZ').y };
            fmSafeT = simTime;
        }
        if (clearedGates.size === FM.gates.length && landed && speed < 0.6) { // all gates in order, then a VALID landing (on the skids, slow) on the finish pad
            const pd = FACTORY.pads[FM.finishPad];
            if (Math.hypot(mp.x - pd[0], mp.z - pd[1]) <= 4) {
                const t = simTime - fmT0;
                fmDone = { time: t, score: fmScore(t) };
            }
        }
    }
    function fmReset() {
        if (!FM || fmDone)
            return;
        const q = fmSafe || { x: 0, y: HOVER_Y, z: 0, yaw: 0 };
        resetDrone();
        body.setTranslation({ x: q.x, y: q.y, z: q.z }, true);
        body.setRotation({ x: 0, y: Math.sin(q.yaw / 2), z: 0, w: Math.cos(q.yaw / 2) }, true);
        manualThrottle = 1 / build.twr; // hold a hover so non-assisted builds don't drop straight after a reset
        fmResets++;
    }
    function updateMissionBox() {
        if (!FM)
            return;
        const el = fmT0 === null ? 0 : (fmDone ? fmDone.time : simTime - fmT0), n = FM.gates.length, c = clearedGates.size;
        gates.children.forEach((g, i) => { g.material.emissiveIntensity = i < c ? 0.15 : i === c ? 2.6 : 0.9; }); // next gate glows, cleared gates dim
        const nxt = c < n ? `next gate ${c + 1}/${n}` : `gates done \u2192 land on ${FACTORY.pads[FM.finishPad][2]}`;
        fmBox.textContent = fmDone
            ? `MISSION COMPLETE \u00b7 score ${fmDone.score}\ntime ${mmss(fmDone.time)} \u00b7 impacts ${missionCrashes} \u00b7 resets ${fmResets} \u00b7 M = next mission`
            : `${FM.label}\n${nxt} \u00b7 ${mmss(el)} \u00b7 impacts ${missionCrashes} \u00b7 resets ${fmResets}   [R reset \u00b7 M mode]`;
    }
    const IMPACT_DROP_MPS = 4.5; // a sudden speed loss bigger than this, in one physics step, counts as an impact
    const hold = new THREE.Vector2(), posInt = new THREE.Vector2();
    let batteryUsedWh = 0, drawW = 0, simTime = 0;
    let landed = false, rotorRpm = 0; // ground/idle state
    /* ---- NaN protection ---- */
    const finite = (...xs) => xs.every(Number.isFinite);
    let resetCount = 0;
    function resetDrone() {
        body.setTranslation({ x: 0, y: HOVER_Y, z: 0 }, true);
        body.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true); // a NaN quaternion would survive a position-only reset
        body.setLinvel({ x: 0, y: 0, z: 0 }, true);
        body.setAngvel({ x: 0, y: 0, z: 0 }, true);
        holdValid = false;
        posInt.set(0, 0);
        manualThrottle = 0;
        prevSpeed = 0;
    }
    const guardHitCounts = {};
    function logGuardHit(name, detail) {
        const n = (guardHitCounts[name] = (guardHitCounts[name] || 0) + 1);
        if (n <= 20 || n % 60 === 0) { // dense at first (catches the very first occurrence), then throttled
            console.warn(`[drone-sim] GUARD "${name}" caught a non-finite value (hit #${n}). ${detail}`);
            const diagTag = document.getElementById('diagTag');
            if (diagTag) {
                diagTag.textContent = `GUARD: ${name} #${n} \u00b7 ${detail}`;
                diagTag.style.display = 'block';
            }
        }
    }
    function sanitizeBody() {
        const pos = body.translation(), r = body.rotation(), lv = body.linvel(), av = body.angvel();
        const ok = finite(pos.x, pos.y, pos.z, r.x, r.y, r.z, r.w, lv.x, lv.y, lv.z, av.x, av.y, av.z)
            && r.x * r.x + r.y * r.y + r.z * r.z + r.w * r.w > 0.5;
        if (!ok) {
            // Diagnostic build: name exactly which field broke and print the full pre-reset state, roughly
            // once a second (every 60th hit) rather than only 3 times ever -- if this is firing continuously,
            // F12 -> Console will now show precisely what's going non-finite instead of a generic warning.
            if (resetCount % 60 === 0) {
                const bad = Object.entries({ 'pos.x': pos.x, 'pos.y': pos.y, 'pos.z': pos.z, 'rot.x': r.x, 'rot.y': r.y,
                    'rot.z': r.z, 'rot.w': r.w, 'vel.x': lv.x, 'vel.y': lv.y, 'vel.z': lv.z, 'angvel.x': av.x, 'angvel.y': av.y, 'angvel.z': av.z })
                    .filter(([, v]) => !Number.isFinite(v)).map(([k]) => k);
                const badList = bad.length ? bad.join(', ') : 'quaternion near-zero';
                console.warn(`[drone-sim] Rigid body state invalid (hit #${resetCount}). Non-finite: ${badList}.`, { pos: { ...pos }, rot: { ...r }, vel: { ...lv }, angvel: { ...av }, build, manualThrottle, spin });
                const diagTag = document.getElementById('diagTag');
                if (diagTag) {
                    diagTag.textContent = `DIAG: reset #${resetCount} \u00b7 bad: ${badList} \u00b7 mass=${build.mass.toFixed(2)} thrust=${build.maxThrust.toFixed(1)} throttle=${manualThrottle.toFixed(2)} spin=${spin.toFixed(2)}`;
                    diagTag.style.display = 'block';
                }
            }
            resetCount++;
            resetDrone();
        }
    }
    function sanitizeState() {
        if (!Number.isFinite(spin))
            spin = 0;
        if (!Number.isFinite(manualThrottle))
            manualThrottle = 0;
        if (!Number.isFinite(batteryUsedWh))
            batteryUsedWh = 0;
        if (!Number.isFinite(drawW))
            drawW = 0;
        if (!Number.isFinite(thrustPct))
            thrustPct = 0;
        if (!Number.isFinite(simTime))
            simTime = 0;
        if (!Number.isFinite(gimbalPitch))
            gimbalPitch = -0.6;
        if (!finite(hold.x, hold.y, posInt.x, posInt.y)) {
            hold.set(0, 0);
            posInt.set(0, 0);
            holdValid = false;
        }
        if (!finite(ou.x, ou.y, ou.z))
            ou.set(0, 0, 0);
    }
    /* =====================================================================
     * Build customizer: spec engine -> 3D mesh + rigid-body synchronisation
     * ===================================================================== */
    const byId = id => document.getElementById(id);
    const colliders = [];
    let visualScale = FRAMES[DEFAULT_BUILD.frame].armScale;
    let build = null; // derived numbers the flight controller reads (mass, thrust, inertia, ...)
    function applyBuild(sel) {
        const specs = computeSpecs(sel);
        const { frame, motor, battery } = sel;
        const S = frame.armScale, armLen = ARM_LENGTH * S;
        // 1. Visuals: rebuild the airframe at the new scale (arms, props, skids)
        if (visualScale !== S) {
            scene.remove(drone);
            drone.traverse(o => { if (o.geometry)
                o.geometry.dispose(); if (o.material)
                o.material.dispose(); });
            drone = createQuadcopter(S);
            scene.add(drone);
            visualScale = S;
        }
        // 2. Physics: rebuild colliders with per-part masses (kg) so the body's mass and
        //    inertia follow the build. Battery + 40% of the frame sit in the body block,
        //    10% of the frame in each skid, and each motor carries 1/4 of the motor weight
        //    plus 10% of the frame (its arm).
        const fm = frame.weight / 1000, mm = motor.weight / 1000, bm = battery.weight / 1000;
        const skidY = -SKID_DROP + 0.02;
        const parts = [
            { desc: RAPIER.ColliderDesc.cuboid(0.35, 0.07, 0.25), mass: bm + 0.4 * fm, pos: [0, 0, 0] },
            ...[-1, 1].map(sd => ({
                desc: RAPIER.ColliderDesc.cuboid(0.5 * S, 0.02, 0.02).setTranslation(0, skidY, sd * 0.38),
                mass: 0.1 * fm, pos: [0, skidY, sd * 0.38]
            })),
            ...[45, 135, 225, 315].map(d => {
                const a = THREE.MathUtils.degToRad(d), x = Math.cos(a) * armLen, z = Math.sin(a) * armLen;
                return { desc: RAPIER.ColliderDesc.ball(0.12).setTranslation(x, 0.07, z),
                    mass: mm / 4 + 0.1 * fm, pos: [x, 0.07, z] };
            })
        ];
        colliders.forEach(c => world.removeCollider(c, true));
        colliders.length = 0;
        let Ix = 0, Iy = 0, Iz = 0; // approximate principal inertia (point masses), for gain scheduling
        for (const { desc, mass, pos: [x, y, z] } of parts) {
            colliders.push(world.createCollider(desc.setMass(mass).setFriction(0.8).setRestitution(0.1), body));
            Ix += mass * (y * y + z * z);
            Iy += mass * (x * x + z * z);
            Iz += mass * (x * x + y * y);
        }
        const mb = parts[0].mass; // plus the body block's own box inertia (0.7 x 0.14 x 0.5 m)
        Ix += mb * (0.14 ** 2 + 0.5 ** 2) / 12;
        Iy += mb * (0.7 ** 2 + 0.5 ** 2) / 12;
        Iz += mb * (0.7 ** 2 + 0.14 ** 2) / 12;
        body.wakeUp();
        // 3. Controller data. maxThrust is the PROP SIZE's own fixed thrust rating (see FRAMES) --
        //    it does not rescale with mass, so pairing a bigger prop size with a heavier battery
        //    genuinely lowers that build's TWR, same as computeSpecs() above. Torque is still capped
        //    by arm length as before.
        const maxThrust = frame.thrustKgf * G; // N; MaxThrust = prop size's thrust rating * g
        build = {
            mass: specs.mass, twr: specs.twr, maxThrust, inertia: { x: Ix, y: Iy, z: Iz },
            hoverW: specs.hoverW, usableWh: specs.energyWh * DISCHARGE_EFF, cdA: 0.012 * S * S, // cdA: drag area for wind
            authority: clamp((specs.twr - 1) / 3, 0.35, 1),
            tiltLimit: specs.twr * 0.85 > 1 ? Math.min(MAX_TILT, Math.acos(1 / (specs.twr * 0.85))) : 0,
            torqueLimit: 0.35 * maxThrust * 0.707 * armLen,
            propIn: frame.sizeIn // prop diameter: sets the pitch of the motor sound
        };
        batteryUsedWh = 0; // a fresh pack goes in with every build change
        renderSpecs(sel, specs);
    }
    /* Compact, read-only build readout -- there is no in-sim customizer any more.
     * Frame (prop size) and the motor/battery preset are both chosen on the Mission
     * Control portal and arrive here as ?props= and ?type=; see DRONE_TYPES below. */
    function renderSpecs(sel, s) {
        const { frame: f, motor: m, battery: b } = sel;
        const twrNote = s.twr < 1 ? ' -- cannot lift off' : '';
        byId('buildSummary').innerHTML =
            `${f.sizeIn}" ${f.name.replace(/^\d+" /, '')} &middot; ${s.mass.toFixed(2)} kg<br>` +
                `${m.name} &middot; ${b.name}<br>` +
                `TWR ${s.twr.toFixed(1)}${twrNote} &middot; ${s.twr < 1 ? 'n/a' : s.flightMin.toFixed(1) + ' min'}<br>` +
                (typePreset.hoverAssist
                    ? `<b>${typePreset.label}</b>: throttle stick = climb rate (centred holds hover, max 3 m/s)`
                    : `<b>${typePreset.label}</b>: throttle stick = raw power (manual)`);
    }
    // The drone TYPE picked on the portal selects a motor/battery preset; it is not
    // chosen separately in the simulator. Prop size (?props=) picks FRAMES directly.
    const DRONE_TYPES = {
        // tiltMult/yawMult scale how far the airframe is ALLOWED to lean/turn (gentler for commercial); damping (optional) overrides the air drag;
        // throttleRateMult slows how fast the throttle lever itself can move (smoother power delivery);
        // hoverAssist turns on auto-hover: releasing the stick cancels vertical drift instead of needing
        // constant manual throttle, the way a real GPS/barometer-assisted commercial drone behaves.
        commercial: { motor: 1, battery: 2, label: 'Commercial', tiltMult: 0.8, damping: 0.64, yawMult: 0.5, throttleRateMult: 0.6, hoverAssist: true },
        fpv: { motor: 1, battery: 1, label: 'FPV Freestyle', tiltMult: 1.0, yawMult: 1.0, throttleRateMult: 1.0, hoverAssist: false },
        racing: { motor: 2, battery: 0, label: 'Racing FPV', tiltMult: 1.0, damping: 0.37, yawMult: 1.0, throttleRateMult: 1.0, hoverAssist: false },
        kamikaze: { motor: 2, battery: 0, label: 'FPV Kamikaze', tiltMult: 1.0, yawMult: 1.0, throttleRateMult: 1.0, hoverAssist: false }
    };
    const requestedType = (launchParams.get('type') || 'fpv').trim().toLowerCase();
    const typePreset = DRONE_TYPES[requestedType] || DRONE_TYPES.fpv;
    if (Number.isFinite(requestedProps)) {
        const matchIdx = FRAMES.findIndex(f => f.sizeIn === Math.max(7, Math.min(20, requestedProps)));
        if (matchIdx >= 0)
            DEFAULT_BUILD.frame = matchIdx;
    }
    DEFAULT_BUILD.motor = typePreset.motor;
    DEFAULT_BUILD.battery = typePreset.battery;
    applyBuild({ frame: FRAMES[DEFAULT_BUILD.frame], motor: MOTORS[DEFAULT_BUILD.motor], battery: BATTERIES[DEFAULT_BUILD.battery] });
    if (window.innerWidth < 720)
        byId('customizer').open = false;
    /* =====================================================================
     * Tactical suite: ground targets, wind engine, cameras, FLIR thermal
     * ===================================================================== */
    const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    const Y_AXIS = new THREE.Vector3(0, 1, 0), X_AXIS = new THREE.Vector3(1, 0, 0);
    /* ---- Ground surveillance targets; userData.heat drives the thermal shader ---- */
    const targets = new THREE.Group();
    scene.add(targets);
    if (env.isReal)
        targets.visible = false; // they patrol at y = 0, which is not the ground on a real map
    function addPart(parent, geo, color, heat, x, y, z) {
        const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.7 }));
        m.position.set(x, y, z);
        m.castShadow = m.receiveShadow = true;
        m.userData.heat = heat;
        parent.add(m);
        return m;
    }
    const vehicle = new THREE.Group();
    vehicle.userData.target = 'vehicle';
    addPart(vehicle, new THREE.BoxGeometry(4.2, 0.7, 1.8), 0x5b6470, 0.55, 0, 0.65, 0); // hull
    addPart(vehicle, new THREE.BoxGeometry(2.0, 0.6, 1.6), 0x3b4350, 0.45, -0.3, 1.3, 0); // cabin
    addPart(vehicle, new THREE.BoxGeometry(1.2, 0.12, 1.4), 0x2a2d33, 1.0, 1.35, 1.04, 0); // hot engine bay
    for (const wx of [-1.3, 1.3])
        for (const wz of [-0.95, 0.95]) {
            addPart(vehicle, new THREE.CylinderGeometry(0.35, 0.35, 0.25, 16), 0x15171a, 0.4, wx, 0.35, wz).rotation.x = Math.PI / 2;
        }
    vehicle.position.set(24, 0, -16);
    vehicle.rotation.y = -Math.PI / 2; // facing +Z
    targets.add(vehicle);
    for (const [hx, hz] of [[-8, -10], [10, 7]]) { // stationary people
        const person = new THREE.Group();
        person.userData.target = 'person';
        addPart(person, new THREE.CapsuleGeometry(0.25, 1.2, 4, 12), 0xc8a27a, 0.78, 0, 0.85, 0);
        person.position.set(hx, 0, hz);
        targets.add(person);
    }
    const PATROL = [[24, -16], [24, 16], [-24, 16], [-24, -16]]; // rectangular perimeter loop
    let patrolIdx = 1;
    function updateTargets(dt) {
        const [wx, wz] = PATROL[patrolIdx];
        const dx = wx - vehicle.position.x, dz = wz - vehicle.position.z;
        if (Math.hypot(dx, dz) < 4) {
            patrolIdx = (patrolIdx + 1) % PATROL.length;
            return;
        }
        let d = Math.atan2(-dz, dx) - vehicle.rotation.y; // steer toward the waypoint
        d = Math.atan2(Math.sin(d), Math.cos(d));
        vehicle.rotation.y += d * (1 - Math.exp(-3 * dt));
        vehicle.position.x += Math.cos(vehicle.rotation.y) * VEHICLE_SPEED * dt;
        vehicle.position.z -= Math.sin(vehicle.rotation.y) * VEHICLE_SPEED * dt;
    }
    /* ---- Wind + turbulence: relative-airspeed drag, Perlin-style noise, Gaussian noise, gust impulses ---- */
    const hash1 = n => { const v = Math.sin(n * 127.1 + 311.7) * 43758.5453; return v - Math.floor(v); };
    const noise1 = x => { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); return (hash1(i) * (1 - u) + hash1(i + 1) * u) * 2 - 1; };
    const fbm = x => noise1(x) * 0.6 + noise1(x * 2.3 + 17) * 0.3 + noise1(x * 5.1 + 41) * 0.1;
    const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
    const windVec = new THREE.Vector3(), vAir = new THREE.Vector3(), fWind = new THREE.Vector3();
    const ou = new THREE.Vector3(); // smoothed Gaussian (Ornstein-Uhlenbeck) air-speed noise
    let nextGust = 2;
    function applyWind() {
        if (wind.speed <= 0)
            return;
        const ms = wind.speed / 3.6, t = simTime, A = THREE.MathUtils.degToRad(wind.dir);
        windVec.set(-Math.sin(A), 0, Math.cos(A)).multiplyScalar(ms * (1 + 0.4 * fbm(t * 0.3))); // blowing TOWARD (from + 180 deg)
        const k = 0.3 * ms, a = FIXED_DT / 0.4, sg = 0.12 * ms * Math.sqrt(2 * a);
        ou.set(ou.x - ou.x * a + sg * gauss(), ou.y - ou.y * a + 0.4 * sg * gauss(), ou.z - ou.z * a + sg * gauss());
        vAir.set(windVec.x + k * fbm(t * 0.9 + 3.1) + ou.x, 0.4 * k * fbm(t * 1.1 + 11.7) + ou.y, windVec.z + k * fbm(t * 0.8 + 23.9) + ou.z);
        const v = body.linvel();
        fWind.set(vAir.x - v.x, vAir.y - v.y, vAir.z - v.z);
        fWind.multiplyScalar(0.5 * AIR_DENSITY * build.cdA * fWind.length()); // 0.5 rho CdA |v| v
        body.addForce(fWind, true);
        if (t >= nextGust) { // random gust impulse
            nextGust = t + 1.5 + Math.random() * 3.5;
            const dv = ms * (0.08 + 0.17 * Math.random()), lat = 0.4 * dv * gauss(), m = build.mass;
            const ux = -Math.sin(A), uz = Math.cos(A);
            body.applyImpulse({ x: m * (dv * ux + lat * uz), y: m * 0.2 * dv * gauss(), z: m * (dv * uz - lat * ux) }, true);
            const dw = 0.5 * ms / 11, I = build.inertia;
            body.applyTorqueImpulse({ x: I.x * (Math.random() - 0.5) * dw, y: I.y * (Math.random() - 0.5) * dw * 0.5,
                z: I.z * (Math.random() - 0.5) * dw }, true);
        }
    }
    const rngWind = byId('rngWind'), rngDir = byId('rngWindDir');
    function updateWindUI() {
        wind.speed = +rngWind.value;
        wind.dir = +rngDir.value;
        byId('vWind').textContent = `${wind.speed} km/h`;
        byId('vWindDir').textContent = `${wind.dir}° ${COMPASS[Math.round(wind.dir / 45) % 8]}`;
    }
    for (const r of [rngWind, rngDir]) {
        r.addEventListener('input', updateWindUI);
        r.addEventListener('change', () => r.blur());
    }
    updateWindUI();
    /* ---- Cameras: 0 chase, 1 FPV nose, 2 gimbal recon ---- */
    const CAM_NAMES = ['Chase', 'FPV nose', 'Gimbal recon'];
    const CAM_FOV = [50, 100, 40];
    let camMode = 0, gimbalPitch = -0.6, userOrbiting = false;
    const FPV_ROT = new THREE.Quaternion().setFromAxisAngle(Y_AXIS, -Math.PI / 2); // camera -Z -> drone +X
    const FPV_TILT = new THREE.Quaternion().setFromAxisAngle(X_AXIS, 0.26); // ~15 deg uptilt, as on FPV quads
    const camV = new THREE.Vector3(), camD = new THREE.Vector3(), camF = new THREE.Vector3();
    controls.addEventListener('start', () => { userOrbiting = true; });
    controls.addEventListener('end', () => { userOrbiting = false; });
    function droneHeading() {
        camF.set(1, 0, 0).applyQuaternion(drone.quaternion);
        const h = Math.atan2(-camF.z, camF.x);
        return Number.isFinite(h) ? h : 0;
    }
    const headQ = new THREE.Quaternion();
    function compassHeading() {
        const r = body.rotation();
        headQ.set(r.x, r.y, r.z, r.w);
        if (!finite(headQ.x, headQ.y, headQ.z, headQ.w) || headQ.lengthSq() < 1e-6)
            return 0;
        camF.set(1, 0, 0).applyQuaternion(headQ.normalize());
        const deg = THREE.MathUtils.radToDeg(Math.atan2(camF.x, -camF.z));
        return Number.isFinite(deg) ? (deg + 360) % 360 : 0;
    }
    function placeChase() {
        const h = droneHeading();
        camera.rotation.order = 'XYZ';
        controls.target.copy(drone.position);
        controls.target.y += 0.4;
        camera.position.set(drone.position.x - Math.cos(h) * 6, drone.position.y + 2.5, drone.position.z + Math.sin(h) * 6);
        controls.update();
    }
    function cycleCamera() {
        camMode = (camMode + 1) % 3;
        camera.fov = CAM_FOV[camMode];
        camera.updateProjectionMatrix();
        controls.enabled = camMode === 0;
        byId('reticle').hidden = camMode !== 2;
        if (camMode === 0)
            placeChase();
    }
    function updateCamera(dt) {
        if (!finite(camera.position.x, camera.position.y, camera.position.z, controls.target.x, controls.target.y, controls.target.z)) {
            camera.position.set(5, 3, 6);
            controls.target.set(0, 0.9, 0); // camera / orbit state was corrupted
        }
        if (camMode === 0) {
            // Follow the drone (keeps the user's orbit offset) and ease around to sit behind its heading
            camV.copy(drone.position);
            camV.y += 0.4;
            camD.subVectors(camV, controls.target);
            camera.position.add(camD);
            controls.target.copy(camV);
            if (!userOrbiting) {
                camD.subVectors(camera.position, controls.target);
                const h = droneHeading();
                let d = Math.atan2(Math.sin(h), -Math.cos(h)) - Math.atan2(camD.z, camD.x);
                d = Math.atan2(Math.sin(d), Math.cos(d));
                camD.applyAxisAngle(Y_AXIS, -d * (1 - Math.exp(-1.5 * dt)));
                camera.position.copy(controls.target).add(camD);
            }
            controls.update();
        }
        else if (camMode === 1) {
            // Mounted inside the nose camera housing; rolls and pitches with the airframe
            camera.position.set(0.44, -0.06, 0).applyQuaternion(drone.quaternion).add(drone.position);
            camera.quaternion.copy(drone.quaternion).multiply(FPV_ROT).multiply(FPV_TILT);
        }
        else {
            // Under-slung gimbal: stabilised (no roll/pitch from the airframe), yaw follows heading, tilt is pilot-controlled
            camera.position.set(0.15, -0.14, 0).applyQuaternion(drone.quaternion).add(drone.position);
            camera.rotation.set(gimbalPitch, droneHeading() - Math.PI / 2, 0, 'YXZ');
        }
    }
    /* ---- Ground-distance sensor: raycasts straight down from the drone to the terrain/obstacles
     * below it, giving a true above-ground-level reading (and a visual beam) instead of just y - 0.
     * The flight controller itself uses the cheaper analytic terrainHeight() every physics substep;
     * this raycast (once per rendered frame) is what actually hits building roofs too, and is what
     * the HUD's AGL figure and the on-screen beam are drawn from. ---- */
    const downRay = new THREE.Raycaster();
    const sensorTargets = (env.isReal ? [landingPads] : env.isFactory ? [buildings, landingPads] : [terrain, buildings, landingPads]).filter(Boolean); // real mode: terrain height is analytic (the mesh has ~50k triangles)
    const beamGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
    const beam = new THREE.Line(beamGeo, new THREE.LineBasicMaterial({ color: 0x7fe8ff, transparent: true, opacity: 0.55 }));
    beam.frustumCulled = false;
    scene.add(beam);
    let aglReading = 0;
    const rayOrigin = new THREE.Vector3(), rayDown = new THREE.Vector3(0, -1, 0);
    function updateGroundSensor() {
        const p = drone.position;
        rayOrigin.set(p.x, p.y + 0.2, p.z);
        downRay.set(rayOrigin, rayDown);
        downRay.far = 300;
        const hits = sensorTargets.length ? downRay.intersectObjects(sensorTargets, true) : [];
        const hitY = hits.length ? hits[0].point.y : terrainHeight(p.x, p.z);
        aglReading = Math.max(0, p.y - hitY);
        beamGeo.attributes.position.setXYZ(0, p.x, p.y, p.z);
        beamGeo.attributes.position.setXYZ(1, p.x, hitY, p.z);
        beamGeo.attributes.position.needsUpdate = true;
        beam.visible = camMode !== 0; // only draw the beam in FPV / gimbal views, to avoid clutter in chase cam
    }
    /* ---- FLIR thermal: heat pass (per-object signature) + ironbow palette pass ---- */
    let thermalOn = false;
    const temps = { motor: 0.22, battery: 0.28 }; // live temperatures for tagged drone parts
    const heatMats = new Map();
    const heatMat = h => {
        const k = Math.round(h * 64);
        if (!heatMats.has(k))
            heatMats.set(k, new THREE.MeshBasicMaterial({ color: new THREE.Color().setScalar(k / 64), toneMapped: false }));
        return heatMats.get(k);
    };
    const heatOfMesh = o => { const h = o.userData.heat; return typeof h === 'string' ? temps[h] : (h === undefined ? COLD_HEAT : h); };
    const heatRT = new THREE.WebGLRenderTarget(1, 1, { samples: 4 });
    const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }));
    composer.addPass(new RenderPass(scene, camera));
    const thermalPass = new ShaderPass({
        uniforms: { tDiffuse: { value: null }, tHeat: { value: null }, uRes: { value: new THREE.Vector2(1, 1) }, uTime: { value: 0 } },
        vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: `
      varying vec2 vUv;
      uniform sampler2D tDiffuse, tHeat;
      uniform vec2 uRes;
      uniform float uTime;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      vec3 ironbow(float t) {                       // black -> navy -> purple -> orange -> yellow -> white
        vec3 c = mix(vec3(0.0, 0.0, 0.03), vec3(0.06, 0.04, 0.38), smoothstep(0.0, 0.22, t));
        c = mix(c, vec3(0.55, 0.06, 0.52), smoothstep(0.22, 0.42, t));
        c = mix(c, vec3(0.96, 0.30, 0.04), smoothstep(0.42, 0.62, t));
        c = mix(c, vec3(1.00, 0.86, 0.12), smoothstep(0.62, 0.82, t));
        return mix(c, vec3(1.0), smoothstep(0.82, 1.0, t));
      }
      void main() {
        float heat = texture2D(tHeat, vUv).r;                                   // per-object thermal signature
        float lum  = dot(texture2D(tDiffuse, vUv).rgb, vec3(0.299, 0.587, 0.114)); // lit scene adds faint surface detail
        float t = 0.08 + heat * 0.8 + lum * 0.15;                               // cold scene sits in dark blue
        t += (hash(vUv * uRes + fract(uTime)) - 0.5) * 0.035;                   // sensor noise
        float vig = 1.0 - 0.35 * smoothstep(0.35, 0.85, length(vUv - 0.5));
        gl_FragColor = vec4(ironbow(clamp(t, 0.0, 1.0)) * vig, 1.0);
      }`
    });
    composer.addPass(thermalPass);
    function resizeThermal() {
        composer.setPixelRatio(renderer.getPixelRatio());
        composer.setSize(window.innerWidth, window.innerHeight);
        const size = renderer.getDrawingBufferSize(new THREE.Vector2());
        heatRT.setSize(size.x, size.y);
        thermalPass.uniforms.uRes.value.copy(size);
    }
    resizeThermal();
    function updateThermalTemps(dt) {
        const armed = !!window.isFlying;
        const motorT = armed ? 0.5 + 0.5 * clamp(thrustPct / 45, 0, 1) : 0.22;
        const batT = armed ? 0.4 + 0.45 * clamp(drawW / (build.hoverW * 2), 0, 1) : 0.28;
        const k = 1 - Math.exp(-0.35 * dt);
        temps.motor += (motorT - temps.motor) * k;
        temps.battery += (batT - temps.battery) * k;
    }
    function renderThermal() {
        // 1) heat pass: every mesh becomes a flat grey level = its thermal signature. Terrain and
        // buildings carry a cold ambient tag, the sky reads near-black, and pads/gates/motors/
        // battery are tagged warm-to-hot, so no per-object exclusion list is needed any more.
        const swapped = [];
        scene.traverse(o => { if (o.isMesh) {
            swapped.push(o, o.material);
            o.material = heatMat(heatOfMesh(o));
        } });
        const bg = scene.background;
        scene.background = null;
        renderer.shadowMap.autoUpdate = false;
        try {
            renderer.setRenderTarget(heatRT);
            renderer.setClearColor(0x000000, 1);
            renderer.clear();
            renderer.render(scene, camera);
        }
        finally {
            renderer.setRenderTarget(null);
            renderer.shadowMap.autoUpdate = true;
            scene.background = bg;
            for (let i = 0; i < swapped.length; i += 2)
                swapped[i].material = swapped[i + 1];
        }
        // 2) normal scene render + palette pass
        thermalPass.uniforms.tHeat.value = heatRT.texture;
        thermalPass.uniforms.uTime.value = performance.now() / 1000;
        composer.render();
    }
    const toggleThermal = () => { thermalOn = !thermalOn; };
    const renderFrame = () => { thermalOn ? renderThermal() : renderer.render(scene, camera); };
    /* =====================================================================
     * Pilot input: keyboard + Gamepad API, RC Mode 2 layout
     *   Left stick / W,S,A,D      -> throttle (Y), yaw (X)
     *   Right stick / arrow keys  -> pitch (Y), roll (X)
     *   Space / gamepad button 0  -> arm / disarm
     * ===================================================================== */
    const keys = new Set();
    const kb = { thr: 0, yaw: 0, pit: 0, rol: 0 }; // smoothed keyboard "stick"
    const input = { thr: 0, yaw: 0, pit: 0, rol: 0 }; // combined stick positions, -1..1
    const cmd = { thr: 0, yaw: 0, pit: 0, rol: 0 }; // after the expo curve (what the flight code uses)
    let lastDevice = 'keyboard', padName = '', prevArmBtn = false, gimbalPad = 0;
    const padPrev = {};
    const axisKey = (neg, pos) => (keys.has(pos) ? 1 : 0) - (keys.has(neg) ? 1 : 0);
    // Digital keys ease toward +-1 (and back to 0) so they feel like an analog stick
    const slew = (cur, tgt, dt) => { const r = (tgt === 0 ? 8 : 5) * dt; return cur + clamp(tgt - cur, -r, r); };
    // Radial deadzone: ignore tiny deflections, then rescale so full deflection still reaches 1
    const radial = (x, y) => {
        const m = Math.hypot(x, y);
        if (m < DEADZONE)
            return [0, 0];
        const k = (Math.min(m, 1) - DEADZONE) / (1 - DEADZONE) / m;
        return [x * k, y * k];
    };
    // Exponential stick curve: soft around centre, full authority at the ends
    const expo = v => Math.sign(v) * (EXPO * Math.abs(v) ** 3 + (1 - EXPO) * Math.abs(v));
    const toggleArm = () => { window.isFlying = !window.isFlying; };
    const CONTROL_KEYS = new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyQ', 'KeyE']);
    window.addEventListener('keydown', e => {
        if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement)
            return; // let dropdowns use their own keys
        if (e.code === 'Space') {
            e.preventDefault();
            if (!e.repeat) {
                toggleArm();
                lastDevice = 'keyboard';
            }
        }
        else if (!e.repeat && e.code === 'KeyC') {
            cycleCamera();
        }
        else if (!e.repeat && e.code === 'KeyT') {
            toggleThermal();
        }
        else if (!e.repeat && e.code === 'KeyN') {
            toggleSound();
        }
        else if (!e.repeat && e.code === 'KeyX') {
            toggleSport();
        }
        else if (!e.repeat && e.code === 'KeyR' && FM) {
            fmReset();
        }
        else if (!e.repeat && e.code === 'KeyM' && FM) {
            const modes = Object.keys(FACTORY.missions), u = new URL(window.location.href); // switching mission reloads the page at the next mode
            u.searchParams.set('mode', modes[(modes.indexOf(launchMode) + 1) % modes.length]);
            window.location.href = u.toString();
        }
        else if (CONTROL_KEYS.has(e.code)) {
            e.preventDefault(); // stop arrow keys scrolling the page
            keys.add(e.code);
            lastDevice = 'keyboard';
        }
    });
    window.addEventListener('keyup', e => { if (e.code === 'Space')
        e.preventDefault(); keys.delete(e.code); });
    window.addEventListener('blur', () => keys.clear());
    window.addEventListener('gamepadconnected', () => { lastDevice = 'gamepad'; });
    /* Called once per frame: merges keyboard + gamepad into input{} / cmd{}. */
    let gpThrottleAbs = null; // gamepad left-stick Y read as an ABSOLUTE throttle position (0..1), or null if no pad
    function pollInput(dt) {
        kb.thr = slew(kb.thr, axisKey('KeyS', 'KeyW'), dt);
        kb.yaw = slew(kb.yaw, axisKey('KeyA', 'KeyD'), dt);
        kb.pit = slew(kb.pit, axisKey('ArrowDown', 'ArrowUp'), dt); // Up = nose down / fly forward
        kb.rol = slew(kb.rol, axisKey('ArrowLeft', 'ArrowRight'), dt);
        let gp = { thr: 0, yaw: 0, pit: 0, rol: 0 };
        gpThrottleAbs = null;
        // getGamepads() must be re-read every frame (it returns a fresh snapshot)
        const pad = Array.from(navigator.getGamepads ? navigator.getGamepads() : []).find(p => p && p.connected);
        if (pad) {
            const a = pad.axes; // standard mapping: 0=LX 1=LY 2=RX 3=RY (up = -1)
            // Axis layout. A 'standard' pad puts the right stick on axes 2/3. Generic USB joysticks (the
            // 'Generic USB Joystick' type) usually report a non-standard layout where the right stick is on
            // axes 2 and 5 (Z / Rz) and 3/4 are triggers or unused, so default to that when there are 6+ axes.
            // Override with ?padmap=lx,ly,rx,ry (for example ?padmap=0,1,2,5) if your pad differs.
            const m = padMapOverride || (pad.mapping === 'standard' ? [0, 1, 2, 3] : (a.length >= 6 ? [0, 1, 2, 5] : [0, 1, 2, 3]));
            const [yaw, thr] = radial(a[m[0]] || 0, -(a[m[1]] || 0)); // left stick, radial deadzone per stick (pitch/roll/yaw only)
            const [rol, pit] = radial(a[m[2]] || 0, -(a[m[3]] || 0)); // right stick
            const dbg = document.getElementById('padDbg');
            if (dbg) {
                dbg.style.display = 'block';
                dbg.textContent = `pad ${pad.mapping || 'non-standard'} \u00b7 axes ${Array.from(a).map(v => v.toFixed(1)).join(' ')} \u00b7 using ${m.join(',')}`;
            }
            gp = { thr, yaw, pit, rol };
            // Throttle itself is read as a raw ABSOLUTE stick position, not a spring-centred deflection:
            // no deadzone, no expo, no rate integration -- push the stick up = that much power, right now.
            // (A standard gamepad stick still springs back to centre in HARDWARE when released, which reads
            // as ~50% here; that's a physical limitation of using a self-centring stick as a position control,
            // not a software auto-centre -- holding any other position takes deliberately holding the stick there.)
            gpThrottleAbs = clamp((1 - (a[m[1]] || 0)) / 2, 0, 1);
            const btn = !!(pad.buttons[0] && pad.buttons[0].pressed);
            if (btn && !prevArmBtn)
                toggleArm(); // edge-triggered so holding doesn't flicker
            prevArmBtn = btn;
            const edge = (i, fn) => { const on = !!(pad.buttons[i] && pad.buttons[i].pressed); if (on && !padPrev[i])
                fn(); padPrev[i] = on; };
            edge(3, cycleCamera);
            edge(2, toggleThermal);
            edge(1, toggleSport); // Y, X
            gimbalPad = (pad.buttons[12] && pad.buttons[12].pressed ? 1 : 0) - (pad.buttons[13] && pad.buttons[13].pressed ? 1 : 0);
            padName = pad.id.replace(/\s*\(.*$/, '').replace(/^[0-9a-f]{4}-[0-9a-f]{4}-/i, '') || pad.id;
            if (btn || Math.abs(thr) + Math.abs(yaw) + Math.abs(pit) + Math.abs(rol) > 0)
                lastDevice = 'gamepad';
        }
        else {
            prevArmBtn = false;
            gimbalPad = 0;
            if (lastDevice === 'gamepad')
                lastDevice = 'keyboard';
        }
        for (const k of ['thr', 'yaw', 'pit', 'rol']) {
            input[k] = clamp(kb[k] + gp[k], -1, 1);
            cmd[k] = expo(input[k]);
        }
        return pad;
    }
    /* =====================================================================
     * Flight control (Mode 2, absolute throttle)
     *  - Throttle: an ABSOLUTE lever position [0..1], read directly, with an AirMode idle floor.
     *    'W'/'S' (or the left stick's Y deflection) drive its RATE of change; the lever itself never
     *    auto-centres, decays, or snaps back -- it holds wherever it's left, in every flight mode.
     *  - Roll/Pitch/Yaw: spring-returned stick deflections [-1..+1], unchanged from before.
     *  - Vertical lift: TotalVerticalLift = MaxThrust * EffectiveThrottle * cos(pitch) * cos(roll),
     *    NetVerticalAcceleration = TotalVerticalLift / Mass - 9.81, with MaxThrust = prop size's own thrustKgf * G.
     *  - A mode-independent governor smoothly caps upward climb at +8 m/s.
     * ===================================================================== */
    const WN = 4.5, KDR = 7.0, KYAW_RATE = 6.0; // attitude bandwidth (rad/s), rate damping (1/s), yaw-rate gain (1/s)
    const up = new THREE.Vector3(), fwd = new THREE.Vector3(), rightVec = new THREE.Vector3(), desiredUp = new THREE.Vector3();
    const axis = new THREE.Vector3(), wl = new THREE.Vector3(), tq = new THREE.Vector3(), localThrust = new THREE.Vector3();
    const quat = new THREE.Quaternion(), qInv = new THREE.Quaternion();
    let spin = 0; // rotor spool factor 0..1 (visual spin and thrust build-up)
    let wasArmed = false;
    let thrustPct = 0; // telemetry
    const batteryPercent = () => build.usableWh > 0 ? Math.max(0, 100 - 100 * batteryUsedWh / build.usableWh) : 100;
    function applyFlightForces() {
        sanitizeBody(); // never apply forces to a non-finite body
        body.resetForces(false); // Rapier accumulates forces/torques until reset
        body.resetTorques(false);
        simTime += FIXED_DT;
        /* ---- Mission tracking: gate pass-throughs and hard impacts, every substep so nothing is
         * missed, independent of armed state (a crash while falling disarmed still counts). ---- */
        {
            const mp = body.translation(), mv = body.linvel();
            if (finite(mp.x, mp.y, mp.z, mv.x, mv.y, mv.z)) {
                const speed = Math.hypot(mv.x, mv.y, mv.z);
                if (prevSpeed - speed > IMPACT_DROP_MPS) {
                    missionCrashes++;
                    lastImpactT = simTime;
                    audio.impact(prevSpeed - speed);
                }
                prevSpeed = speed;
                if (gates) {
                    gates.children.forEach((gate, i) => {
                        if (clearedGates.has(i) || (FM && i !== clearedGates.size))
                            return; // factory missions: gates must be flown in order
                        if (gate.position.distanceTo(mp) < 2.2) {
                            clearedGates.add(i);
                            missionGates++;
                        }
                    });
                }
                fmTick(mp, speed);
            }
        }
        applyWind(); // wind acts on the airframe even when disarmed or falling
        if (!window.isFlying || spin < 0.01) {
            thrustPct = 0;
            drawW = 0;
            landed = false;
            return;
        }
        const r = body.rotation(), p = body.translation(), v = body.linvel();
        const droneQuaternion = quat.set(r.x, r.y, r.z, r.w);
        // Defensive: a rigid body's rotation quaternion can drift from unit length over many
        // integration steps; if it drifts far enough, every rotation-dependent calculation below
        // (up, fwd, desiredUp, torque) inherits the error, and in the worst case produces NaN that
        // then poisons position too. Renormalize here, and write the corrected value back to Rapier,
        // rather than only ever reacting after the fact in sanitizeBody().
        const qLenSq = droneQuaternion.lengthSq();
        if (!Number.isFinite(qLenSq) || qLenSq < 0.5) {
            logGuardHit('quat-degenerate', `lengthSq=${qLenSq}`);
            body.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
            droneQuaternion.set(0, 0, 0, 1);
        }
        else if (Math.abs(qLenSq - 1) > 0.01) {
            droneQuaternion.normalize();
            body.setRotation({ x: droneQuaternion.x, y: droneQuaternion.y, z: droneQuaternion.z, w: droneQuaternion.w }, true);
        }
        qInv.copy(droneQuaternion).invert();
        up.set(0, 1, 0).applyQuaternion(droneQuaternion); // drone's local Y in world space
        const auth = build.authority;
        /* --- Ground clearance (analytic heightmap, cheap & exact) drives "landed": near the ground,
         * nearly still, and throttle held below hover -- used only to gate position-hold and rotor
         * idle-visual-RPM now, not to branch the thrust formula (that's the same in every state). --- */
        const groundY = surfaceHeight(p.x, p.z);
        const hoverThrottle = 1 / build.twr;
        // (commercial types fly by climb rate, so the throttle LEVER means nothing for them)
        landed = (p.y - groundY) <= LAND_BAND && Math.abs(v.y) < 0.4 && (typePreset.hoverAssist || manualThrottle < hoverThrottle * 0.6);
        /* --- Absolute-throttle collective thrust: EffectiveThrottle is the pilot's lever position
         * directly, in EVERY flight mode (GPS hold assists heading/position only, never altitude).
         * AirMode keeps a small idle floor spinning the props for attitude authority even at 0%. */
        const effectiveThrottle = Math.max(manualThrottle, IDLE_FLOOR);
        // Decompose the drone's CURRENT attitude into pitch/roll angles about its own axes (forward =
        // local +X, right = local -Z), so cos(pitch)*cos(roll) below reflects the real, current tilt.
        fwd.set(1, 0, 0).applyQuaternion(droneQuaternion);
        fwd.y = 0;
        if (fwd.lengthSq() < 1e-4)
            fwd.set(1, 0, 0);
        fwd.normalize();
        rightVec.set(-fwd.z, 0, fwd.x);
        const projFwd = clamp(fwd.x * up.x + fwd.y * up.y + fwd.z * up.z, -1, 1);
        const projRight = clamp(rightVec.x * up.x + rightVec.y * up.y + rightVec.z * up.z, -1, 1);
        const pitchAngle = Math.asin(projFwd), rollAngle = Math.asin(projRight);
        // MaxThrust = Mass * Gravity * TWR (build.maxThrust; recomputed by the customizer -- see applyBuild()).
        let totalThrustMagnitude = build.maxThrust * effectiveThrottle * spin;
        /* --- Commercial flight mode (drone types with hoverAssist): the throttle stick commands a
         * CLIMB RATE instead of an absolute power level. Stick centred = hold the hover; push up =
         * climb gently, push down = descend gently -- the way a real GPS/barometer-assisted
         * commercial drone behaves, and it lands softly instead of dropping when you ease off.
         * Deliberately stateless (no stored altitude target, no integral term), so there is nothing
         * that can wind up or go stale -- just a bounded P-controller on vertical speed. The body's
         * own linear damping (ARMED_LINEAR_DAMPING) is fed forward so the commanded speed is truly
         * reached instead of settling short. FPV/racing/kamikaze skip this and stay fully manual. --- */
        if (typePreset.hoverAssist) {
            const VZ_MAX = 3.0; // m/s climb/descent at full stick -- gentle, commercial-style
            const KV = 3.0; // 1/s: how firmly vertical speed is pulled toward the commanded value
            const vzCmd = cmd.thr * VZ_MAX;
            const tiltProj = Math.max(Math.cos(pitchAngle) * Math.cos(rollAngle), 0.5);
            const accelCmd = clamp(KV * (vzCmd - v.y) + armedDamping() * v.y, -0.6 * G, 0.6 * G); // m/s^2, bounded
            totalThrustMagnitude = clamp(build.mass * (G + accelCmd) / tiltProj, 0, build.maxThrust) * spin;
        }
        /* --- Climb-rate governor: a smooth, hard ceiling at +8.0 m/s, active in every flight mode
         * (it scales the WHOLE thrust magnitude, not just its vertical share, since real motors can't
         * reduce only their vertical contribution -- tilted flight stays physically consistent). */
        const MAX_CLIMB_MPS = 8.0, GOVERNOR_BAND = 1.5, GOVERNOR_KV = 3.0;
        if (v.y > MAX_CLIMB_MPS - GOVERNOR_BAND) {
            const tiltProj = Math.max(Math.cos(pitchAngle) * Math.cos(rollAngle), 0.5);
            const hoverThrustMag = build.mass * G / tiltProj;
            const fade = clamp((v.y - (MAX_CLIMB_MPS - GOVERNOR_BAND)) / GOVERNOR_BAND, 0, 1);
            let capped = THREE.MathUtils.lerp(totalThrustMagnitude, hoverThrustMag, fade);
            const overshoot = Math.max(0, v.y - MAX_CLIMB_MPS);
            if (overshoot > 0)
                capped -= GOVERNOR_KV * build.mass * overshoot / tiltProj;
            totalThrustMagnitude = clamp(Math.min(totalThrustMagnitude, capped), 0, build.maxThrust);
        }
        // TotalVerticalLift = MaxThrust * EffectiveThrottle * cos(pitch) * cos(roll) (exactly as specified);
        // NetVerticalAcceleration = TotalVerticalLift / Mass - 9.81 follows directly from it.
        const totalVerticalLift = totalThrustMagnitude * Math.cos(pitchAngle) * Math.cos(rollAngle);
        const netVerticalAcceleration = totalVerticalLift / build.mass - G; // kept for telemetry/reference
        thrustPct = totalThrustMagnitude / build.maxThrust * 100;
        // Battery: electrical power ~ thrust^1.5 around the hover operating point
        drawW = IDLE_POWER_W + build.hoverW * (totalThrustMagnitude / (build.mass * G)) ** 1.5;
        batteryUsedWh += drawW * FIXED_DT / 3600 * BATTERY_TIME_SCALE;
        // Apply as a world-space force: the vertical share is exactly the formula above; the horizontal
        // share is the SAME thrust vector's forward/right projection, so tilting the airframe still
        // produces real translational flight (forward/back, strafing) as in earlier phases.
        localThrust.set(fwd.x * totalThrustMagnitude * projFwd + rightVec.x * totalThrustMagnitude * projRight, totalVerticalLift, fwd.z * totalThrustMagnitude * projFwd + rightVec.z * totalThrustMagnitude * projRight);
        // Hard guard: never hand Rapier a non-finite force, regardless of which upstream formula
        // produced it -- this is the last line of defence against the whole class of bug this is.
        if (finite(localThrust.x, localThrust.y, localThrust.z))
            body.addForce(localThrust, true);
        else
            logGuardHit('force', `localThrust=(${localThrust.x},${localThrust.y},${localThrust.z}) totalThrustMagnitude=${totalThrustMagnitude} projFwd=${projFwd} projRight=${projRight} pitchAngle=${pitchAngle} rollAngle=${rollAngle}`);
        /* --- Desired "up" vector: pitch/roll sticks (spring-centred, up to +-MAX_TILT), plus a
         * horizontal position hold when centred -- altitude is always the pilot's own throttle, so
         * this only ever assists heading/position, never vertical speed. --- */
        const pitCmd = landed ? 0 : cmd.pit, rolCmd = landed ? 0 : cmd.rol; // no leaning while sitting on the skids
        const tanP = Math.tan(pitCmd * tiltEff()); // + = lean forward (nose down)
        const tanR = Math.tan(rolCmd * tiltEff()); // + = lean right (right side down)
        desiredUp.set(fwd.x * tanP - fwd.z * tanR, 1, fwd.z * tanP + fwd.x * tanR); // right = (-fwd.z, 0, fwd.x)
        if (!typePreset.hoverAssist || landed || Math.hypot(pitCmd, rolCmd) > 0.02) {
            holdValid = false; // pilot is steering (or we are parked): no position hold
        }
        else {
            if (!holdValid) {
                hold.set(p.x + v.x * 1.2, p.z + v.z * 1.2);
                posInt.set(0, 0);
                holdValid = true;
            } // brake to a stop point
            const ex = hold.x - p.x, ez = hold.y - p.z; // hold is a Vector2: its .y holds the world-Z anchor (there is no hold.z)
            posInt.x = clamp(posInt.x + ex * FIXED_DT, -6, 6); // integral term soaks up steady wind
            posInt.y = clamp(posInt.y + ez * FIXED_DT, -6, 6);
            let ax = 0.9 * ex - 2.0 * v.x + 0.5 * posInt.x, az = 0.9 * ez - 2.0 * v.z + 0.5 * posInt.y;
            const aMax = G * Math.tan(build.tiltLimit) * 0.8, m = Math.hypot(ax, az);
            if (m > aMax) {
                ax *= aMax / m;
                az *= aMax / m;
            }
            desiredUp.x += ax / G;
            desiredUp.z += az / G; // tilt the thrust vector toward the wanted acceleration
        }
        // Guard before normalize(): dividing a zero-length (or non-finite) vector by its own length
        // produces NaN directly -- catch it here rather than downstream.
        if (!finite(desiredUp.x, desiredUp.y, desiredUp.z) || desiredUp.lengthSq() < 1e-8) {
            logGuardHit('desiredUp', `desiredUp=(${desiredUp.x},${desiredUp.y},${desiredUp.z}) landed=${landed} pitCmd=${pitCmd} rolCmd=${rolCmd} holdValid=${holdValid} hold=(${hold.x},${hold.y})`);
            desiredUp.set(0, 1, 0);
            // The position-hold anchor (`hold`) is set once and then reused every frame until the pilot
            // steers or lands -- if it (or the math built from it) ever goes bad, it would otherwise stay
            // bad forever, re-triggering this guard every single step. Clearing holdValid forces a fresh,
            // known-good anchor to be captured on the very next frame instead.
            holdValid = false;
        }
        desiredUp.normalize();
        /* --- Local torque: attitude PD (roll/pitch), rate control (yaw). --- */
        axis.crossVectors(up, desiredUp).applyQuaternion(qInv);
        const w = body.angvel();
        wl.set(w.x, w.y, w.z).applyQuaternion(qInv);
        const I = build.inertia, ka = WN * WN * auth, kd = KDR * Math.sqrt(auth), lim = build.torqueLimit;
        tq.set(clamp(I.x * (ka * axis.x - kd * wl.x), -lim, lim), // roll  (local X)
        clamp(I.y * KYAW_RATE * (-cmd.yaw * MAX_YAW_RATE * typePreset.yawMult - wl.y), -0.4 * lim, 0.4 * lim), // yaw   (local Y)
        clamp(I.z * (ka * axis.z - kd * wl.z), -lim, lim) // pitch (local Z)
        ).applyQuaternion(droneQuaternion);
        // Same hard guard as the force above: never hand Rapier a non-finite torque.
        if (finite(tq.x, tq.y, tq.z))
            body.addTorque(tq, true);
        else
            logGuardHit('torque', `tq=(${tq.x},${tq.y},${tq.z}) axis=(${axis.x},${axis.y},${axis.z}) wl=(${wl.x},${wl.y},${wl.z}) I=(${I.x},${I.y},${I.z}) lim=${lim}`);
    }
    /* =====================================================================
     * HUD: gimbals + telemetry
     * ===================================================================== */
    const $ = id => document.getElementById(id);
    const hud = { armed: $('armed'), armedText: $('armedText'), dotL: $('dotL'), dotR: $('dotR'),
        thr: $('tThr'), alt: $('tAlt'), altNow: $('tAltNow'), agl: $('tAgl'), dev: $('tDev'), btn: $('toggle'),
        spd: $('tSpd'), vs: $('tVs'), bat: $('tBat'), hdg: $('tHdg'), cam: $('tCam'),
        btnCam: $('btnCam'), btnThermal: $('btnThermal'), btnSound: $('btnSound'),
        gates: $('tGates'), crashes: $('tCrashes'), btnReturn: $('btnReturn') };
    // Send session stats back to Mission Control so the pilot's profile can add them in.
    // A local sim (file://) CAN navigate out to the hosted portal (https://) -- just not the
    // other way around, which is why the portal's own Launch button can only show a query
    // string rather than opening this file directly.
    hud.btnReturn.addEventListener('click', () => {
        const flightMinutes = (simTime / 60).toFixed(1);
        const url = new URL(returnUrl);
        url.searchParams.set('return', '1');
        if (pilotName)
            url.searchParams.set('pilot', pilotName);
        url.searchParams.set('gates', String(missionGates));
        url.searchParams.set('crashes', String(missionCrashes));
        url.searchParams.set('minutes', flightMinutes);
        window.location.href = url.toString();
    });
    /* ---- Sound: synthesised by audio.ts. Browsers only allow audio after a key press or click, so it wakes on the first one. ---- */
    const audio = new SimAudio();
    let soundOn = true;
    try {
        soundOn = localStorage.getItem('droneops.sound') !== 'off';
    }
    catch (e) { /* storage blocked: keep the default */ }
    audio.setEnabled(soundOn);
    function showSoundState() { if (hud.btnSound) {
        hud.btnSound.classList.toggle('on', soundOn);
        hud.btnSound.textContent = soundOn ? 'Sound on (N)' : 'Sound off (N)';
    } }
    function toggleSound() {
        soundOn = !soundOn;
        audio.setEnabled(soundOn);
        if (soundOn)
            audio.resume();
        try {
            localStorage.setItem('droneops.sound', soundOn ? 'on' : 'off');
        }
        catch (e) { /* ignore */ }
        showSoundState();
    }
    showSoundState();
    window.addEventListener('keydown', () => audio.resume());
    window.addEventListener('pointerdown', () => audio.resume());
    document.addEventListener('visibilitychange', () => { if (document.hidden)
        audio.suspend();
    else
        audio.resume(); }); // no buzzing from a background tab
    for (const [btn, fn] of [[hud.btnCam, cycleCamera], [hud.btnThermal, toggleThermal], [hud.btnSound, toggleSound]].filter(([b]) => b)) {
        btn.addEventListener('click', () => { fn(); btn.blur(); });
    }
    const TRAVEL = 42; // dot travel in px (gimbal is 96px)
    hud.btn.addEventListener('click', () => { toggleArm(); hud.btn.blur(); }); // blur: Space must not re-click it
    function updateHUD(pad) {
        const armed = !!window.isFlying;
        hud.armed.classList.toggle('on', armed);
        hud.armedText.textContent = armed ? 'Motors armed' : 'Motors disarmed';
        hud.btn.textContent = armed ? 'Disarm motors' : 'Arm motors';
        hud.dotL.style.transform = `translate(${input.yaw * TRAVEL}px, ${-input.thr * TRAVEL}px)`;
        hud.dotR.style.transform = `translate(${input.rol * TRAVEL}px, ${-input.pit * TRAVEL}px)`;
        const throttleVal = thrustPct / 100;
        const throttlePct = Number.isFinite(throttleVal) ? Math.round(throttleVal * 100) : 0;
        hud.thr.textContent = `${throttlePct}%`;
        const pos = body.translation(); // altitude straight from the rigid body
        const altitude = Number.isFinite(pos.y) ? pos.y : 0;
        hud.altNow.textContent = altitude.toFixed(1) + ' m';
        hud.agl.textContent = (Number.isFinite(aglReading) ? aglReading : 0).toFixed(1) + ' m';
        // Raw pilot lever position -- distinct from "Throttle" above, which also reflects the AirMode
        // idle floor and the climb-rate governor's own adjustments to the OUTPUT sent to the motors.
        hud.alt.textContent = typePreset.hoverAssist ? 'climb-rate mode' : `${Math.round((Number.isFinite(manualThrottle) ? manualThrottle : 0) * 100)}%`;
        hud.dev.textContent = lastDevice === 'gamepad' && pad ? `Gamepad: ${padName}` : 'Keyboard Active';
        const lv = body.linvel(); // plain {x, y, z} object (Rapier vectors have no length())
        const groundSpeed = Math.hypot(lv.x, lv.z);
        const speed = Number.isFinite(groundSpeed) ? groundSpeed * 3.6 : 0;
        const climb = Number.isFinite(lv.y) ? lv.y : 0;
        hud.spd.textContent = `${speed.toFixed(1)} km/h${sportMode ? ' \u00b7 SPORT' : ''}`;
        hud.vs.textContent = `${climb >= 0 ? '+' : ''}${climb.toFixed(1)} m/s`;
        const drawRate = armed ? drawW * BATTERY_TIME_SCALE / 60 / build.usableWh * 100 : 0; // %/min at the current draw
        const batteryLevel = batteryPercent();
        const batPct = Number.isFinite(batteryLevel) ? Math.round(batteryLevel) : 100;
        hud.bat.textContent = `${batPct}% · ${(Number.isFinite(drawRate) ? drawRate : 0).toFixed(1)}%/min`;
        const heading = compassHeading();
        const headingDeg = Number.isFinite(heading) ? Math.round(heading) % 360 : 0;
        hud.hdg.textContent = `${headingDeg}° ${COMPASS[Math.round(headingDeg / 45) % 8]}`;
        hud.cam.textContent = CAM_NAMES[camMode] + (camMode === 2 ? ` ${Math.round(THREE.MathUtils.radToDeg(gimbalPitch))}°` : '') + (thermalOn ? ' · FLIR' : '');
        hud.gates.textContent = String(missionGates);
        hud.crashes.textContent = String(missionCrashes);
        updateMissionBox();
        hud.btnThermal.classList.toggle('on', thermalOn);
    }
    /* =====================================================================
     * Animation loop: input -> fixed-step physics -> mesh sync -> render
     * ===================================================================== */
    const clock = new THREE.Clock();
    let accumulator = 0;
    function animate() {
        requestAnimationFrame(animate); // scheduled first, so one bad frame can never stop the loop
        try {
            frame();
        }
        catch (err) {
            console.error('Frame error (recovering):', err);
            resetDrone();
            sanitizeState();
            renderer.setRenderTarget(null);
        }
    }
    function frame() {
        const dt = Math.max(0.001, Math.min(clock.getDelta(), 0.1)); // never 0, never a huge jump
        const pad = pollInput(dt);
        const armed = !!window.isFlying;
        if (armed !== wasArmed) {
            // The 1.2 linear damping that keeps the airframe stable in flight also quietly caps a
            // disarmed fall at a constant terminal velocity (damping-limited, not gravity-limited --
            // g / damping = 9.81 / 1.2 ~= 8.2 m/s, which is exactly the "gentle glide down" that
            // wasn't supposed to happen). Drop damping to near-zero on disarm so gravity alone governs
            // the fall, and restore it on arm so flight stays stable.
            body.setLinearDamping(armed ? armedDamping() : 0.05);
            if (!armed)
                manualThrottle = 0; // disarm: lever drops to zero, nothing to auto-hover back to
        }
        wasArmed = armed;
        // Absolute throttle lever. With a gamepad connected,
        // its left-stick Y is read directly as an absolute position every frame (see pollInput()) --
        // no rate, no integration, no centring. Keyboard has no analog position to read, so 'W'/'S'
        // instead drive the RATE of change of the SAME persistent lever; either way, the lever never
        // auto-centres, decays, or snaps back toward zero/hover when released.
        if (armed) {
            manualThrottle = gpThrottleAbs !== null ? gpThrottleAbs
                : clamp(manualThrottle + cmd.thr * MANUAL_THROTTLE_RATE * typePreset.throttleRateMult * dt, 0, 1);
        }
        gimbalPitch = clamp(gimbalPitch + (axisKey('KeyE', 'KeyQ') + gimbalPad) * GIMBAL_RATE * dt, -Math.PI / 2, 0.2);
        // Rotor spool-up / spool-down
        spin += ((armed ? 1 : 0) - spin) * (1 - Math.exp(-(armed ? 2.5 : 1.2) * dt));
        if (spin < 0.001)
            spin = 0;
        // Fixed-rate physics, applying wind + pilot/controller forces before each step
        accumulator += dt;
        while (accumulator >= FIXED_DT) {
            applyFlightForces();
            world.step();
            accumulator -= FIXED_DT;
        }
        // Sync Three.js drone with the rigid body (after a finite-state check)
        sanitizeBody();
        sanitizeState();
        const p = body.translation(), q = body.rotation();
        drone.position.set(p.x, p.y, p.z);
        drone.quaternion.set(q.x, q.y, q.z, q.w);
        // Props idle at low RPM while parked on the skids, full RPM once airborne
        rotorRpm += (spin * (landed ? IDLE_RPM_VISUAL : 1) - rotorRpm) * (1 - Math.exp(-5 * dt));
        for (const rotor of drone.userData.rotors) {
            rotor.rotation.y += rotor.userData.direction * MAX_SPIN * rotorRpm * dt;
        }
        const lv = body.linvel();
        audio.update({ rpm: rotorRpm, throttle: clamp(thrustPct / 100, 0, 1), airspeed: Math.hypot(lv.x, lv.y, lv.z), propInches: build.propIn });
        updateTargets(dt);
        updateThermalTemps(dt);
        updateHUD(pad);
        // The shadow-casting light follows the drone, keeping its tight shadow frustum centred
        sun.position.set(p.x + 6, 10, p.z + 4);
        sun.target.position.set(p.x, 0, p.z);
        if (sky)
            sky.material.uniforms.uSunDir.value.copy(sun.position).sub(sun.target.position).normalize();
        updateGroundSensor();
        updateCamera(dt);
        renderFrame();
    }
    /* Resize handling */
    window.addEventListener('resize', () => {
        camera.aspect = window.innerWidth / window.innerHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(window.innerWidth, window.innerHeight);
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        resizeThermal();
    });
    animate();
}
main().catch(err => console.error('Failed to start simulation:', err));
//# sourceMappingURL=main.js.map