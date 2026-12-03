#!/usr/bin/env node
// Bundles the real-phone (bridge) test with esbuild (from the workbench's node_modules) and runs it in Node.
// Browser globals the simulation touches are provided minimally; audio runs muted.
import { build } from '../../apps/workbench/node_modules/esbuild/lib/main.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(mkdtempSync(join(tmpdir(), 'pendant-bridge-')), 'run.mjs');
await build({
  entryPoints: [resolve(here, 'pendant_bridge.test.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: out,
  logLevel: 'error',
});

globalThis.window = globalThis;
const mod = await import(pathToFileURL(out).href);
await mod.main();
