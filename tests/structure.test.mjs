import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

test('the page loads the compiled modules, the stylesheet and a complete import map', () => {
  const html = read('drone-simulation-map.html');
  assert.ok(html.includes('<script type="module" src="js/main.js"></script>'), 'module entry point');
  assert.ok(html.includes('href="css/sim.css"') && fs.existsSync(path.join(root, 'css/sim.css')), 'stylesheet exists');
  const map = JSON.parse(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]).imports;
  const covered = spec => spec in map || Object.keys(map).some(k => k.endsWith('/') && spec.startsWith(k));
  for (const f of fs.readdirSync(path.join(root, 'js')).filter(f => f.endsWith('.js'))) {
    for (const m of read('js/' + f).matchAll(/from\s+'([^']+)'/g)) {
      if (m[1].startsWith('.')) assert.ok(fs.existsSync(path.join(root, 'js', m[1])), `${f}: ${m[1]} exists`);
      else assert.ok(covered(m[1]), `${f}: "${m[1]}" is covered by the import map`);
    }
  }
});

test('Mission Control points at files that exist', () => {
  const portal = read('index.html');
  assert.ok(portal.includes("drone-simulation-map.html") && fs.existsSync(path.join(root, 'drone-simulation-map.html')));
  assert.ok(!/claude\.ai\/artifact/.test(portal + read('drone-simulation-map.html')), 'no leftover preview links');
});

test('every module links: each named import has a matching export (libraries stubbed)', async () => {
  register('./stub-hooks.mjs', import.meta.url);
  globalThis.window = globalThis;
  const quiet = console.error; console.error = () => {};   // main() starts and stops at once without a browser; that is expected here
  try { await import('../js/main.js'); } finally { console.error = quiet; }
  for (const m of ['config', 'noise', 'realworld', 'refinery', 'environment']) assert.ok(Object.keys(await import(`../js/${m}.js`)).length > 0, m);
});
