// Embedding Web Worker (ES module). Xenova/all-MiniLM-L6-v2, quantized, WASM backend, no API key.
import { pipeline, env } from '@huggingface/transformers';

env.allowLocalModels = false;
env.allowRemoteModels = true;   // model weights come from huggingface.co on first use, then Cache API
env.useBrowserCache = typeof caches !== 'undefined'; // Cache API keeps the ~23 MB model after the first download
env.useWasmCache = false;       // blob: URLs are blocked in extension contexts -> load wasm straight from the package

// ONNX Runtime wasm shipped inside the extension (vendor/) – no CDN.
const base = new URL('./vendor/', self.location.href).href;
env.backends.onnx.wasm.wasmPaths = {
  mjs: base + 'ort-wasm-simd-threaded.asyncify.mjs',
  wasm: base + 'ort-wasm-simd-threaded.asyncify.wasm',
};
env.backends.onnx.wasm.numThreads = 1; // no SharedArrayBuffer / cross-origin isolation in extension pages
env.backends.onnx.wasm.proxy = false;

const MODEL = 'Xenova/all-MiniLM-L6-v2';
let extractorPromise = null;

function getExtractor() {
  if (!extractorPromise) {
    extractorPromise = pipeline('feature-extraction', MODEL, {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: (data) => self.postMessage({ type: 'progress', data }),
    }).catch((err) => {
      extractorPromise = null; // allow a retry
      throw err;
    });
  }
  return extractorPromise;
}

self.onmessage = async (e) => {
  const { id, type, texts } = e.data;
  try {
    const extractor = await getExtractor();
    if (type === 'init') {
      self.postMessage({ id, type: 'ready' });
    } else if (type === 'embed') {
      const out = await extractor(texts, { pooling: 'mean', normalize: true });
      const flat = Float32Array.from(out.data);
      self.postMessage({ id, type: 'result', flat, dim: out.dims[out.dims.length - 1], n: texts.length }, [flat.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String(err?.message || err) });
  }
};
