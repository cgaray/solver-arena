// Module Web Worker hosting the pure-Rust WASM bundle:
// feasible (LP/QP/MIP/MIQP/exact/IIS), microlp (LP/MIP), clarabel (LP/QP),
// LP/MPS/gzip parser, and the neutral unscaled residual verifier.

import init, { dispatch, decompress_gz } from '../vendor/rust/solver_arena_wasm.js';

let ready = false;

async function boot() {
  try {
    await init(new URL('../vendor/rust/solver_arena_wasm_bg.wasm', import.meta.url));
    ready = true;
    const ver = JSON.parse(dispatch(JSON.stringify({ action: 'version' })));
    self.postMessage({ type: 'ready', versions: ver });
  } catch (err) {
    self.postMessage({ type: 'error', error: String(err) });
  }
}

self.onmessage = (event) => {
  const { id, type, payload } = event.data;
  if (!ready) {
    self.postMessage({ type: 'result', id, result: { ok: false, error: 'WASM not ready' }, elapsed_ms: 0 });
    return;
  }
  try {
    const t0 = performance.now();
    let raw;
    if (type === 'decompress_gz') {
      raw = decompress_gz(new Uint8Array(payload));
    } else {
      raw = dispatch(JSON.stringify(payload));
    }
    const elapsed_ms = performance.now() - t0;
    self.postMessage({ type: 'result', id, result: JSON.parse(raw), elapsed_ms });
  } catch (err) {
    self.postMessage({ type: 'result', id, result: { ok: false, error: String(err) }, elapsed_ms: 0 });
  }
};

boot();
