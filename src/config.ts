/* Tunable constants, drone specs (frames, motors, batteries) and the spec calculator. */

/* Shown in the HUD tag so you can tell which copy of the site your browser is running. */
export const VERSION = '0.10.0';

/* ---------- Tunables ---------- */
export const ARM_LENGTH  = 1.3;    // centre -> motor (m)
export const SKID_DROP   = 0.27;   // body centre -> bottom of skids (m)
export const HOVER_Y     = 1.6;    // target hover altitude of the body centre (m)
export const G           = 9.81;
export const MAX_SPIN    = 60;     // rotor visual speed at full throttle (rad/s)
export const FIXED_DT    = 1 / 60; // physics timestep (s)
export const MAX_TILT     = 25 * Math.PI / 180;   // lean angle at full pitch/roll stick (25 deg)
export const MAX_YAW_RATE = 2.2;   // yaw rate at full yaw stick (rad/s)
export const LAND_BAND    = 0.08;  // "on the skids" ground-clearance tolerance (m)
export const DEADZONE     = 0.05;  // radial stick deadzone
export const EXPO         = 0.45;  // 0 = linear, 1 = fully cubic stick curve

/* Spec-engine constants */
export const AIR_DENSITY     = 1.225;  // kg/m^3
export const FIGURE_OF_MERIT = 0.55;   // hover efficiency of small props
export const DISCHARGE_EFF   = 0.85;   // usable fraction of pack energy

/* Component catalogue. Weights in g, cost in USD, prop size in inches.
 * FRAMES is generated below from the same 5 anchor classes (7/9/11/13/15") the
 * Mission Control pilot portal uses, so picking "11-inch" here and "11-inch" on
 * the portal produce the same airframe. thrustKgf is the PROP SIZE'S own max
 * thrust rating (bigger props move more air), independent of which motor/
 * battery you pair with it -- that pairing instead changes MASS, so TWR still
 * depends on your whole build, exactly like a real aircraft. */
export const PROP_ANCHORS = [
  { in: 7,  cls: 'Racing / micro-long', weight: 320,  thrustKgf: 2.6,  cost: 30 },
  { in: 9,  cls: 'Sport / freestyle',   weight: 650,  thrustKgf: 3.6,  cost: 45 },
  { in: 11, cls: 'Long-range',          weight: 1400, thrustKgf: 5.2,  cost: 70 },
  { in: 13, cls: 'Heavy-lift',          weight: 2600, thrustKgf: 7.8,  cost: 110 },
  { in: 15, cls: 'Cargo / survey',      weight: 4200, thrustKgf: 11.0, cost: 160 },
  { in: 17, cls: 'Industrial lift',     weight: 6200, thrustKgf: 14.5, cost: 220 },
  { in: 20, cls: 'Heavy industrial',    weight: 9000, thrustKgf: 19.5, cost: 310 }
];
export function buildPropCatalog() {
  const lerp = (a, b, t) => a + (b - a) * t;
  const out = [];
  for (let size = 7; size <= 20; size++) {
    let a = PROP_ANCHORS[0], b = PROP_ANCHORS[PROP_ANCHORS.length - 1], t = 0;
    for (let i = 0; i < PROP_ANCHORS.length - 1; i++) {
      if (size >= PROP_ANCHORS[i].in && size <= PROP_ANCHORS[i + 1].in) {
        a = PROP_ANCHORS[i]; b = PROP_ANCHORS[i + 1]; t = (size - a.in) / (b.in - a.in); break;
      }
    }
    out.push({
      name: `${size}" ${t < 0.5 ? a.cls : b.cls}`,
      sizeIn: size,
      cost: Math.round(lerp(a.cost, b.cost, t)),
      weight: Math.round(lerp(a.weight, b.weight, t)),
      thrustKgf: lerp(a.thrustKgf, b.thrustKgf, t),
      armScale: size / 10,                        // 10" => 1.0x, matches the original reference scale
      propR: (size * 0.0254) / 2                  // real prop radius in metres
    });
  }
  return out;
}
export const FRAMES = buildPropCatalog();
export const MOTORS = [
  { name: 'Brushed Coreless (Low Efficiency)', cost: 15, weight: 20, eff: 0.45 },
  { name: 'Micro Brushless (High Efficiency)', cost: 35, weight: 45, eff: 0.72 },
  { name: 'Long-Range Low-KV Brushless',       cost: 60, weight: 80, eff: 0.82 }
];
export const BATTERIES = [
  { name: '1S 500mAh LiPo',           cost: 10, weight: 15,  ah: 0.5,  volts: 3.7 },
  { name: '2S 550mAh LiPo',           cost: 18, weight: 35,  ah: 0.55, volts: 7.4 },
  { name: '4S 3000mAh 18650 Li-Ion',  cost: 35, weight: 200, ah: 3.0,  volts: 14.8 }
];
export const DEFAULT_BUILD = { frame: 3, motor: 1, battery: 1 };   // frame 3 = 10" (index = size - 7), indices into the lists above

/* Tactical-suite tunables */
export const GIMBAL_RATE          = 0.9;   // gimbal tilt speed (rad/s)
export const MANUAL_THROTTLE_RATE = 0.45;  // throttle-lever travel per second at full stick deflection (every mode)
export const BATTERY_TIME_SCALE   = 1;     // >1 drains the pack faster than real time (useful for drills)
export const IDLE_POWER_W         = 1.5;   // avionics draw while armed
export const COLD_HEAT            = 0.02;  // thermal signature of unheated objects
export const VEHICLE_SPEED        = 6;     // patrol vehicle speed (m/s)

/* Absolute-throttle flight model */
export const IDLE_FLOOR  = 0.045;  // AirMode: idle power floor (4.5%) when armed with the throttle lever at 0
export const SPORT_TILT = 50 * Math.PI / 180;   // Sport mode: lean angle at full stick (default modes: 25 deg x the drone type's tilt multiplier)
export const SPORT_LINEAR_DAMPING = 0.35;       // Sport mode: much less air drag while armed, so it can really build speed (default 1.2)
export const ARMED_LINEAR_DAMPING = 1.2;   // body linear damping while armed (stable flight); near-zero when disarmed so a fall is gravity-driven
export const IDLE_RPM_VISUAL      = 0.35;  // visual prop speed at idle

/* Map-environment tunables. Leave the two URLs blank to use the built-in procedural
 * sky dome + heightmap terrain; set them to load a real HDRI / GLTF map instead
 * (both loaders are already wired up in loadEnvironment() below). */
export const CONFIG = { hdriUrl: '', mapModelUrl: '' };
export const MAP_SIZE      = 400;   // terrain full width/depth (m)
export const MAP_SEGS      = 96;    // terrain grid subdivisions per side
export const MAX_HILL      = 8;     // maximum hill elevation (m) -- hills map only; city map is flat
export const PAD_RADIUS    = 7;     // flat landing-pad clearing around the origin (m), hills map
export const PLAY_RADIUS   = 190;   // boundary wall radius (m)
export const WALL_HEIGHT   = 4;     // boundary wall height (m)

/* Engineering spec engine: mass, cost, TWR and flight time for a build. TWR comes from the
 * selected PROP SIZE's own thrust rating (bigger props move more air) divided by the build's
 * actual total mass -- so a 7" racing frame is genuinely twitchier than a 15" cargo frame, and
 * loading a heavier battery onto the same frame lowers its TWR too, just like a real aircraft. */
export function computeSpecs({ frame, motor, battery }) {
  const mass = (frame.weight + motor.weight + battery.weight) / 1000;      // kg
  const cost = frame.cost + motor.cost + battery.cost;                     // USD
  const twr  = frame.thrustKgf / mass;
  const energyWh = battery.ah * battery.volts;                             // pack energy
  // Hover power from actuator-disk momentum theory: P = T^1.5 / sqrt(2 rho A) / (FM * efficiency)
  const diskArea = 4 * Math.PI * frame.propR ** 2;
  const hoverW = (mass * G) ** 1.5 / Math.sqrt(2 * AIR_DENSITY * diskArea) / (FIGURE_OF_MERIT * motor.eff);
  const flightMin = energyWh / hoverW * 60 * DISCHARGE_EFF;
  return { mass, cost, twr, energyWh, hoverW, hoverThrottle: 1 / twr, flightMin };
}
