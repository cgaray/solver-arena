// Classic Web Worker hosting HiGHS Emscripten WASM (highs-js).

importScripts('../vendor/highs/highs.js');

let highs = null;

async function boot() {
  try {
    highs = await Module({
      locateFile: (file) => new URL(`../vendor/highs/${file}`, self.location.href).href,
    });
    self.postMessage({ type: 'ready' });
  } catch (err) {
    self.postMessage({ type: 'error', error: String(err) });
  }
}

self.onmessage = (event) => {
  const { id, payload } = event.data;
  if (!highs) {
    self.postMessage({ type: 'result', id, result: { ok: false, error: 'HiGHS WASM not ready' }, elapsed_ms: 0 });
    return;
  }
  try {
    const t0 = performance.now();
    const sol = highs.solve(payload.cplex_lp);
    const elapsed_ms = performance.now() - t0;
    const rawStatus = String(sol.Status || 'Unknown');
    const st = rawStatus.toLowerCase();
    let status = st;
    if (st === 'optimal') status = 'optimal';
    else if (st.includes('infeasible')) status = 'infeasible';
    else if (st.includes('unbounded')) status = 'unbounded';

    const values = {};
    if (sol.Columns) {
      for (const [name, col] of Object.entries(sol.Columns)) {
        if (typeof col.Primal === 'number' && Number.isFinite(col.Primal)) {
          values[name] = col.Primal;
        }
      }
    }
    const duals = [];
    if (sol.Rows && Array.isArray(sol.Rows)) {
      for (const row of sol.Rows) {
        if (typeof row.Dual === 'number' && Number.isFinite(row.Dual)) {
          duals.push({ name: row.Name || `r${row.Index}`, dual: row.Dual });
        }
      }
    }
    self.postMessage({
      type: 'result',
      id,
      elapsed_ms,
      result: {
        ok: true,
        solver: 'highs',
        status,
        objective: typeof sol.ObjectiveValue === 'number' ? sol.ObjectiveValue + (payload.obj_offset || 0) : null,
        values,
        duals,
      },
    });
  } catch (err) {
    self.postMessage({
      type: 'result',
      id,
      elapsed_ms: 0,
      result: { ok: false, solver: 'highs', error: String(err) },
    });
  }
};

boot();
