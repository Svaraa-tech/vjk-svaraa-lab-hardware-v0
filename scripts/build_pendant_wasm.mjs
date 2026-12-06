#!/usr/bin/env node
// Builds the pendant core (firmware/pendant) to WebAssembly for the browser pendant.
// Output: apps/workbench/src/pendant/generated/pendant_core.mjs (single file, wasm embedded).
// Needs Emscripten 4.0.10: set EMSDK, or install it at ../tools/emsdk next to this repo.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const emsdk = process.env.EMSDK ?? resolve(root, '..', 'tools', 'emsdk');
const win = process.platform === 'win32';
const empp = join(emsdk, 'upstream', 'emscripten', win ? 'em++.bat' : 'em++');
if (!existsSync(empp)) {
  console.error(`em++ not found at ${empp}. Install emsdk 4.0.10 or set EMSDK.`);
  process.exit(1);
}

const out = join(root, 'apps/workbench/src/pendant/generated/pendant_core.mjs');
mkdirSync(dirname(out), { recursive: true });

const exported = [
  'pd_init', 'pd_tick', 'pd_button', 'pd_privacy', 'pd_accel', 'pd_altitude', 'pd_battery',
  'pd_link', 'pd_ble_write', 'pd_voice_end', 'pd_audio', 'pd_wake_word', 'pd_state', 'pd_drain', 'pd_clip', 'malloc', 'free',
].map((n) => `_${n}`);

const args = [
  '-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror', '-fno-exceptions',
  join(root, 'firmware/wasm/pendant_wasm.cpp'),
  join(root, 'firmware/pendant/pendant.cpp'),
  '-o', out,
  // web: the Pages site; node: headless scenario tests (tests/web/pendant_scenarios.test.mjs).
  '-sMODULARIZE=1', '-sEXPORT_ES6=1', '-sSINGLE_FILE=1', '-sENVIRONMENT=web,node',
  '-sALLOW_MEMORY_GROWTH=1', '-sEXPORT_NAME=createPendantCore',
  `-sEXPORTED_FUNCTIONS=${exported.join(',')}`,
  '-sEXPORTED_RUNTIME_METHODS=ccall,cwrap,UTF8ToString,HEAPU8',
];

// Point em++ at emsdk's own config and bundled Python (no system Python needed).
const env = { ...process.env, EMSDK: emsdk, EM_CONFIG: join(emsdk, '.emscripten') };
const pyDir = join(emsdk, 'python');
if (existsSync(pyDir)) {
  const ver = readdirSync(pyDir).sort().pop();
  const py = join(pyDir, ver, win ? 'python.exe' : 'bin/python3');
  if (ver && existsSync(py)) env.EMSDK_PYTHON = py;
}
// On Windows the .bat wrapper must run through the shell.
const r = spawnSync(empp, args, { stdio: 'inherit', env, shell: win });
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`built ${out}`);
