// Build script: bundles with esbuild, copies static files + local ONNX wasm, writes dist/ and the zip.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const OUT = 'dist';
rmSync(OUT, { recursive: true, force: true });
mkdirSync(`${OUT}/vendor`, { recursive: true });

const common = { bundle: true, platform: 'browser', target: 'chrome114', logLevel: 'info', legalComments: 'none' };

// Classic scripts
for (const name of ['panel', 'content', 'background']) {
  await build({ ...common, entryPoints: [`src/${name}.js`], outfile: `${OUT}/${name}.js`, format: 'iife' });
}
// Web Worker: ES module (new Worker(url, { type: 'module' })) so ONNX Runtime can dynamic-import its wasm glue
await build({ ...common, entryPoints: ['src/embed-worker.js'], outfile: `${OUT}/embed-worker.js`, format: 'esm', minify: true });

// Static files
for (const f of ['manifest.json', 'panel.html', 'panel.css']) cpSync(`static/${f}`, `${OUT}/${f}`);
cpSync('static/icons', `${OUT}/icons`, { recursive: true });

// ONNX Runtime wasm (same files Transformers.js would otherwise pull from a CDN)
const ort = 'node_modules/onnxruntime-web/dist';
for (const f of ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm']) {
  if (!existsSync(`${ort}/${f}`)) throw new Error(`missing ${f}`);
  cpSync(`${ort}/${f}`, `${OUT}/vendor/${f}`);
}

rmSync('tubechat-extension.zip', { force: true });
execFileSync('zip', ['-r', '-X', '-q', '../tubechat-extension.zip', '.'], { cwd: OUT });
console.log('zip size MB:', (statSync('tubechat-extension.zip').size / 1048576).toFixed(1));
