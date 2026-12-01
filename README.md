# Drone Ops

Mission Control (`index.html`) and a browser drone simulator (`drone-simulation-map.html`), built with Three.js (3D) and Rapier (physics). Everything here is free: TypeScript, Node, GitHub Pages and GitHub Actions need no payment.

## What is where

| Path | What it is |
|---|---|
| `index.html` | Mission Control: pick a map, drone type and options |
| `drone-simulation-map.html` | The simulator page (HTML only; loads the files below) |
| `css/sim.css` | Simulator styling |
| `js/` | The program the browser runs (built from `src/`). **Upload this.** |
| `src/` | The program as TypeScript, the files you edit |
| `src/config.ts` | Numbers: frames, motors, batteries, limits, version |
| `src/noise.ts` | Terrain noise |
| `src/realworld.ts` | Real World map: elevation, satellite imagery, buildings, roads |
| `src/refinery.ts` | Refinery + Earthworks map: layout, terrain, colliders, mountains |
| `src/environment.ts` | Builds sky, terrain, buildings, pads and gates for the chosen map |
| `src/audio.ts` | Synthesised sound: motor whine, prop wash, wind, impacts (no audio files) |
| `src/main.ts` | Physics, flight controller, HUD, cameras, missions |
| `tests/` | Automatic tests (geometry, missions, flight speeds, wiring) |
| `drone-simulation-map-single.html` | Frozen single-file copy that works by double-click (no updates) |

## Put it online (GitHub Pages)

Upload these to your repository, replacing the old files: `index.html`, `drone-simulation-map.html`, the `css` folder and the `js` folder. The other files are optional but good to keep.

The HUD tag in the simulator shows the version (for example `v0.9.0`), so you can see which copy your browser is running. After uploading, wait about a minute and hard refresh (Ctrl+F5).

## Run it on your own computer

Modules do not load when you double-click the HTML file. Serve the folder instead, with either:

- Python: `python -m http.server 8000`, then open `http://localhost:8000`
- VS Code: install the free "Live Server" extension, right-click the page, "Open with Live Server"

## Change the code (needs Node, free: nodejs.org)

1. `npm install` (once; installs TypeScript)
2. Edit files in `src/`
3. `npm run verify` (type check, build into `js/`, run the tests)
4. Upload the changed files in `js/` (and `src/`)

Commands: `npm run check` (type check only), `npm run build`, `npm test`.

Optional real-browser check of the sound (needs Playwright and Chromium): `node tests/browser/audio-render.mjs`

## Automatic checks (free)

`.github/workflows/ci.yml` runs the type check, build and tests on every upload to a public GitHub repository. A green tick means everything passed.

## Tips

- Real World map options: add `&smooth=0` (raw terrain) up to `&smooth=20` (flatter) to the URL.
- Sport mode: press X in flight (or tick the box in Mission Control).
- Sound: press N (or the Sound button) to switch it on or off; your choice is remembered. Browsers only allow sound after a key press or click, so it starts when you arm.
- In the refinery map: R resets to the last safe spot, M switches mission.
- `src/shims.d.ts` stands in for the Three.js and Rapier type definitions. If you run `npm install three @types/three`, delete its `three` lines to get full type checking.
