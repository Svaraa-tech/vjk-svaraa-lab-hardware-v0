#!/usr/bin/env node
// Builds tests/web/ble_vectors.ts with esbuild and writes contracts/pendant_ble_v2_vectors.json.
// --check: exit 1 if the committed vectors differ from what the firmware core produces now.
import { build } from '../../apps/workbench/node_modules/esbuild/lib/main.js';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const target = resolve(here, '../../contracts/pendant_ble_v2_vectors.json');
const out = join(mkdtempSync(join(tmpdir(), 'pendant-vec-')), 'vec.mjs');
await build({ entryPoints: [resolve(here, 'ble_vectors.ts')], bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'error' });
globalThis.window = globalThis;
const { generate } = await import(pathToFileURL(out).href);
const text = JSON.stringify(await generate(), null, 1) + '\n';

if (process.argv.includes('--check')) {
  if (!existsSync(target) || readFileSync(target, 'utf8').replace(/\r\n/g, '\n') !== text) {
    console.error('BLE vectors differ from the firmware core — run: node tests/web/run_ble_vectors.mjs');
    process.exit(1);
  }
  console.log('BLE v2 vectors match the firmware core.');
} else {
  writeFileSync(target, text);
  const n = JSON.parse(text).vectors.length;
  console.log(`wrote ${n} vectors to contracts/pendant_ble_v2_vectors.json`);
}
