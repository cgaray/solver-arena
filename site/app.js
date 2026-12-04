// solver-arena frontend:
// - Per-class apples-to-apples native benchmark leaderboards (8 solvers, solve-only, 1 thread)
// - Full methodology & authorship disclosure view
// - Interactive Problem Explorer with 1e-6 unscaled residual & status verification
// - Live WebAssembly arena (feasible, HiGHS, microlp, Clarabel, GLPK) with Sequential (accurate) & Parallel modes

import GLPK from './vendor/glpk/index.js';

const WASM_SOLVERS = [
  { id: 'feasible', label: 'feasible', supports: ['LP', 'QP', 'MIP', 'MIQP'] },
  { id: 'highs', label: 'HiGHS (highs-js)', supports: ['LP', 'MIP'] }, // highs-js LP parser does not support CPLEX QP blocks; HiGHS native supports QP
  { id: 'microlp', label: 'microlp', supports: ['LP', 'MIP'] },
  { id: 'clarabel', label: 'Clarabel', supports: ['LP', 'QP'] },
  { id: 'glpk', label: 'GLPK', supports: ['LP', 'MIP'] },
];

const CUSTOM_STARTER_MODEL = `\\ Paste any CPLEX LP or MPS model (or upload .lp/.mps/.gz) and run all 5 WASM solvers!
Maximize
  profit: 10 x + 6 y + 4 z
Subject To
  labor:    x + y + z <= 100
  material: 10 x + 4 y + 5 z <= 600
  machine:  2 x + 2 y + 6 z <= 300
End
`;

const EDITOR_PREVIEW_LIMIT = 250_000;

let benchData = null;
let activeSuite = 'lp';
let activeRuntime = 'all';
let currentProblem = null;
let originalModelText = CUSTOM_STARTER_MODEL;
let fullModelText = CUSTOM_STARTER_MODEL;
let editorTruncated = false;
let activeWorkers = [];
let activeGlpk = null;
let runCancelled = false;
let liveResults = new Map();
let inspectedResult = null;
let rustParserWorker = null;
let rustParserReady = null;
let reqSeq = 0;

// DOM refs
const els = {
  metaPill: document.getElementById('meta-pill'),
  navTabs: document.querySelectorAll('.nav-tab'),
  views: document.querySelectorAll('.view'),
  themeToggle: document.getElementById('theme-toggle'),
  hwCard: document.getElementById('hw-card'),
  openMethodologyBtn: document.getElementById('open-methodology-btn'),
  suitePills: document.getElementById('suite-pills'),
  runtimePills: document.querySelectorAll('[data-runtime]'),
  subsetNotice: document.getElementById('subset-notice'),
  lbTitle: document.getElementById('lb-title'),
  lbSubtitle: document.getElementById('lb-subtitle'),
  lbBody: document.getElementById('leaderboard-body'),
  matrixHead: document.getElementById('matrix-head'),
  matrixBody: document.getElementById('matrix-body'),
  problemSelect: document.getElementById('problem-select'),
  problemBadges: document.getElementById('problem-badges'),
  problemDescCard: document.getElementById('problem-desc-card'),
  backToLb: document.getElementById('back-to-lb'),
  nativeBars: document.getElementById('native-bars'),
  nativeBody: document.getElementById('native-results-body'),
  wasmStatusPill: document.getElementById('wasm-status-pill'),
  solverChecks: document.getElementById('arena-solver-checks'),
  raceBtn: document.getElementById('race-btn'),
  parallelMode: document.getElementById('parallel-mode'),
  exactBtn: document.getElementById('arena-exact-btn'),
  iisBtn: document.getElementById('arena-iis-btn'),
  stopRaceBtn: document.getElementById('stop-race-btn'),
  liveBody: document.getElementById('live-results-body'),
  inspectorBox: document.getElementById('inspector-box'),
  inspectorTitle: document.getElementById('inspector-title'),
  inspectorContent: document.getElementById('inspector-content'),
  varFilter: document.getElementById('var-filter'),
  showZeros: document.getElementById('show-zeros'),
  formatSelect: document.getElementById('format-select'),
  editorNote: document.getElementById('editor-note'),
  fileUpload: document.getElementById('file-upload'),
  resetModelBtn: document.getElementById('reset-model-btn'),
  shareModelBtn: document.getElementById('share-model-btn'),
  editor: document.getElementById('model-editor'),
  methodologyContent: document.getElementById('methodology-content'),
};

// Theme
function initTheme() {
  const saved = localStorage.getItem('solver-arena-theme');
  const dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
els.themeToggle.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('solver-arena-theme', next);
});
initTheme();

// Navigation
function switchView(name) {
  const target = name === 'custom' ? 'explorer' : name;
  els.navTabs.forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  els.views.forEach((v) => v.classList.toggle('active', v.id === `view-${target}`));
  if (name === 'custom') {
    openCustomMode();
  }
}
els.navTabs.forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));
els.backToLb.addEventListener('click', () => switchView('leaderboard'));
els.openMethodologyBtn.addEventListener('click', () => switchView('methodology'));

// Helpers
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1.0) return `${ms.toFixed(2)} ms`;
  if (ms < 1000.0) return `${ms.toFixed(1)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function fmtObj(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1e-3 && a < 1e7) return Number(v.toPrecision(8)).toString();
  return v.toExponential(4);
}

function fmtViol(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  return v.toExponential(1);
}

function shiftedGeoMean(times, shift = 10.0) {
  if (!times.length) return null;
  const sum = times.reduce((acc, t) => acc + Math.log(Math.max(0, t) + shift), 0);
  return Math.exp(sum / times.length) - shift;
}

function isResultVerified(r) {
  return Boolean(r && r.correct === true && typeof r.time_ms === 'number');
}

function setEditorModel(text, format = 'auto') {
  originalModelText = text;
  fullModelText = text;
  els.formatSelect.value = format;
  if (text.length > EDITOR_PREVIEW_LIMIT) {
    editorTruncated = true;
    els.editor.value = text.slice(0, EDITOR_PREVIEW_LIMIT) + `\n\\ ... [preview truncated at 250 KB; full ${(text.length / 1024).toFixed(0)} KB model is loaded in memory for WASM solves]`;
    els.editorNote.textContent = `Full ${(text.length / 1024).toFixed(0)} KB model loaded in memory (edit to override)`;
  } else {
    editorTruncated = false;
    els.editor.value = text;
    els.editorNote.textContent = '';
  }
}

els.editor.addEventListener('input', () => {
  editorTruncated = false;
  fullModelText = els.editor.value;
  els.editorNote.textContent = '';
});

function getActiveModelText() {
  return editorTruncated ? fullModelText : els.editor.value;
}

// Persistent Rust utility worker for parsing, gzip decompression, exporting, and verification
function ensureRustHelper() {
  if (rustParserReady) return rustParserReady;
  rustParserWorker = new Worker('./workers/rust-worker.js', { type: 'module' });
  rustParserReady = new Promise((resolve, reject) => {
    const onInit = (ev) => {
      if (ev.data.type === 'ready') {
        rustParserWorker.removeEventListener('message', onInit);
        resolve(rustParserWorker);
      } else if (ev.data.type === 'error') {
        reject(new Error(ev.data.error));
      }
    };
    rustParserWorker.addEventListener('message', onInit);
  });
  return rustParserReady;
}

async function callRustHelper(type, payload) {
  const w = await ensureRustHelper();
  return new Promise((resolve) => {
    const id = ++reqSeq;
    const onMsg = (ev) => {
      if (ev.data.type === 'result' && ev.data.id === id) {
        w.removeEventListener('message', onMsg);
        resolve(ev.data);
      }
    };
    w.addEventListener('message', onMsg);
    w.postMessage({ id, type, payload });
  });
}

// Load benchmark dataset
async function init() {
  try {
    const res = await fetch('./data/benchmarks.json');
    benchData = await res.json();
  } catch (err) {
    els.lbBody.innerHTML = `<tr><td colspan="8" class="empty-cell">Failed to load benchmarks.json: ${escapeHtml(err)}</td></tr>`;
    return;
  }

  const wasmCount = benchData.solvers.filter((s) => s.wasm).length;
  const nativeOnlyCount = benchData.solvers.length - wasmCount;
  els.metaPill.textContent = `${benchData.solvers.length} solvers · ${wasmCount} live in WASM · ${benchData.problems.length} problems`;
  document.querySelector('[data-runtime="wasm"]').textContent = `WASM-Enabled (${wasmCount})`;
  document.querySelector('[data-runtime="native"]').textContent = `Native-Only (${nativeOnlyCount})`;

  els.hwCard.innerHTML = `
    <div><strong>Host:</strong> ${escapeHtml(benchData.hardware)}</div>
    <div><strong>Limits:</strong> ${benchData.threads || 1} thread · ${benchData.timeout_secs}s timeout · MIP gap ${benchData.mip_rel_gap || '1e-4'}</div>
    <div><strong>Verifier:</strong> unscaled ${benchData.feas_tol || '1e-6'} · obj rel ${benchData.obj_rel_tol || '1e-4'} · ${escapeHtml(benchData.generated_at)}</div>
  `;

  if (!benchData.suites.some((s) => s.id === activeSuite)) {
    activeSuite = benchData.suites[0]?.id || 'all';
  }

  renderSuitePills();
  renderProblemSelect();
  renderLeaderboard();
  renderMatrix();
  renderMethodology();

  // Check URL hash (#p=<id> or #m=<base64> or #methodology)
  const hash = window.location.hash;
  if (hash === '#methodology') {
    switchView('methodology');
  } else if (hash.startsWith('#m=')) {
    switchView('custom');
    try {
      const b64 = hash.slice(3).replace(/-/g, '+').replace(/_/g, '/');
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      setEditorModel(new TextDecoder().decode(bytes), 'auto');
    } catch (_) {}
  } else if (hash.startsWith('#p=')) {
    const id = hash.slice(3);
    if (benchData.problems.some((p) => p.id === id)) {
      await openProblem(id);
    }
  } else if (benchData.problems.length > 0) {
    currentProblem = benchData.problems[0];
    els.problemSelect.value = currentProblem.id;
  }
}

function renderSuitePills() {
  els.suitePills.innerHTML = '';
  for (const s of benchData.suites) {
    const count = s.id === 'all'
      ? benchData.problems.length
      : benchData.problems.filter((p) => p.suite === s.id).length;
    const btn = document.createElement('button');
    btn.className = `filter-pill${s.id === activeSuite ? ' active' : ''}`;
    btn.textContent = `${s.name} (${count})`;
    btn.addEventListener('click', () => {
      activeSuite = s.id;
      renderSuitePills();
      renderLeaderboard();
      renderMatrix();
    });
    els.suitePills.appendChild(btn);
  }
}

els.runtimePills.forEach((btn) => {
  btn.addEventListener('click', () => {
    activeRuntime = btn.dataset.runtime;
    els.runtimePills.forEach((b) => b.classList.toggle('active', b === btn));
    renderLeaderboard();
    renderMatrix();
  });
});

function filteredProblems() {
  return activeSuite === 'all'
    ? benchData.problems
    : benchData.problems.filter((p) => p.suite === activeSuite);
}

function filteredSolvers(problems = filteredProblems()) {
  return benchData.solvers.filter((s) => {
    if (activeRuntime === 'wasm' && !s.wasm) return false;
    if (activeRuntime === 'native' && s.wasm) return false;
    // In per-category suites, only show solvers that support at least one problem in that suite
    if (activeSuite !== 'all') {
      return problems.some((p) => p.results[s.id] && p.results[s.id].status !== 'unsupported');
    }
    return true;
  });
}

function renderLeaderboard() {
  const problems = filteredProblems();
  const solvers = filteredSolvers(problems);
  const timeoutMs = benchData.timeout_secs * 1000;
  const isOverview = activeSuite === 'all';
  const suiteMeta = benchData.suites.find((s) => s.id === activeSuite);

  els.subsetNotice.hidden = !isOverview;
  els.lbTitle.textContent = `Solver Rankings — ${suiteMeta ? suiteMeta.name : 'All Problems'}`;
  els.lbSubtitle.textContent = isOverview
    ? `Overview across mixed subsets · sorted by total verified solves, then shifted geo-mean (${benchData.timeout_secs}s penalty)`
    : `Apples-to-apples on ${problems.length} problems · ranked by verified solves, then solve-only shifted geo-mean (10 ms shift, ${benchData.timeout_secs}s penalty)`;

  // Per-problem fastest verified solver
  const winners = new Map();
  for (const p of problems) {
    let bestId = null;
    let bestT = Infinity;
    for (const s of solvers) {
      const r = p.results[s.id];
      if (isResultVerified(r) && r.time_ms < bestT) {
        bestT = r.time_ms;
        bestId = s.id;
      }
    }
    if (bestId) winners.set(p.id, bestId);
  }

  const rows = solvers.map((s) => {
    let applicable = 0;
    let attemptedNonTimeout = 0;
    let verified = 0;
    let wins = 0;
    const times = [];

    for (const p of problems) {
      const r = p.results[s.id];
      if (!r || r.status === 'unsupported') continue;
      applicable++;
      if (r.status !== 'timeout') attemptedNonTimeout++;
      if (isResultVerified(r)) {
        verified++;
        times.push(r.time_ms);
        if (winners.get(p.id) === s.id) wins++;
      } else {
        times.push(timeoutMs);
      }
    }
    const sgm = applicable > 0 ? shiftedGeoMean(times, 10.0) : null;
    return { solver: s, applicable, attemptedNonTimeout, verified, wins, sgm };
  });

  // Sort by total verified solves (fair both per-suite where applicable is identical AND in Overview where skipping MIPs should not elevate rank), then SGM
  rows.sort((a, b) => {
    if (b.verified !== a.verified) return b.verified - a.verified;
    return (a.sgm ?? Infinity) - (b.sgm ?? Infinity);
  });

  els.lbBody.innerHTML = rows.map((r, idx) => {
    const s = r.solver;
    const runtimeBadge = s.wasm
      ? '<span class="pill pill-wasm">WASM + Native</span>'
      : '<span class="pill">Native Only</span>';
    const caps = s.supports.map((c) => `<span class="cap-tag">${escapeHtml(c)}</span>`).join('');
    const corrPill = r.attemptedNonTimeout === 0
      ? '<span class="muted">—</span>'
      : r.verified === r.attemptedNonTimeout
        ? `<span class="pill pill-ok">✓ ${r.verified}/${r.attemptedNonTimeout}</span>`
        : `<span class="pill pill-err">${r.verified}/${r.attemptedNonTimeout}</span>`;
    const solvedStr = r.applicable > 0 ? `${r.verified} / ${r.applicable}` : '—';
    return `
      <tr>
        <td class="rank-num ${idx === 0 ? 'rank-1' : ''}">#${idx + 1}</td>
        <td title="${escapeHtml(s.algo_note || '')}">
          <a class="solver-link" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.name)}</a>
          <span class="muted"> ${escapeHtml(s.version)} · ${escapeHtml(s.lang)} · ${escapeHtml(s.license)}</span>
        </td>
        <td>${runtimeBadge}</td>
        <td><div class="caps">${caps}</div></td>
        <td class="num">${corrPill}</td>
        <td class="num">${solvedStr}</td>
        <td class="num"><strong>${fmtMs(r.sgm)}</strong></td>
        <td class="num">${r.wins}</td>
      </tr>
    `;
  }).join('');
}

function renderMatrix() {
  const problems = filteredProblems();
  const solvers = filteredSolvers(problems);

  els.matrixHead.innerHTML = `
    <tr>
      <th>Problem</th>
      <th>Type</th>
      <th class="num">Size</th>
      ${solvers.map((s) => `<th class="num">${escapeHtml(s.name)}${s.wasm ? ' ⚡' : ''}</th>`).join('')}
      <th></th>
    </tr>
  `;

  els.matrixBody.innerHTML = problems.map((p) => {
    let bestT = Infinity;
    for (const s of solvers) {
      const r = p.results[s.id];
      if (isResultVerified(r) && r.time_ms < bestT) bestT = r.time_ms;
    }
    const cells = solvers.map((s) => {
      const r = p.results[s.id];
      if (!r || r.status === 'unsupported') return '<td class="num cell-na">—</td>';
      if (r.status === 'timeout') return `<td class="num cell-timeout">&gt;${benchData.timeout_secs}s</td>`;
      if (r.status === 'error') return `<td class="num cell-err" title="${escapeHtml(r.error || '')}">err</td>`;
      if (!r.correct) {
        const lbl = r.time_ms != null ? `${fmtMs(r.time_ms)} ✗` : `${r.status} ✗`;
        return `<td class="num cell-err" title="Failed verification (got ${escapeHtml(r.status)}, expected ${escapeHtml(p.expected_status || 'optimal')})">${escapeHtml(lbl)}</td>`;
      }
      const isBest = Math.abs(r.time_ms - bestT) < 1e-6;
      const suffix = p.expected_status && p.expected_status !== 'optimal' ? ` (${p.expected_status.slice(0, 3)})` : '';
      return `<td class="num ${isBest ? 'cell-best' : ''}">${fmtMs(r.time_ms)}${suffix}</td>`;
    }).join('');

    const expTag = p.expected_status && p.expected_status !== 'optimal'
      ? ` <span class="pill pill-warn">${escapeHtml(p.expected_status)}</span>`
      : '';

    return `
      <tr class="clickable" data-pid="${escapeHtml(p.id)}">
        <td><strong>${escapeHtml(p.name)}</strong>${expTag}</td>
        <td><span class="cap-tag">${escapeHtml(p.kind)}</span></td>
        <td class="num muted">${p.vars.toLocaleString()}v × ${p.constrs.toLocaleString()}r</td>
        ${cells}
        <td class="num"><button class="btn btn-ghost btn-sm">Explore →</button></td>
      </tr>
    `;
  }).join('');

  els.matrixBody.querySelectorAll('tr[data-pid]').forEach((tr) => {
    tr.addEventListener('click', () => openProblem(tr.dataset.pid));
  });
}

function renderMethodology() {
  const d = benchData;
  const solverRows = d.solvers.map((s) => `
    <tr>
      <td><a class="solver-link" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.name)}</a></td>
      <td class="mono">${escapeHtml(s.version)}</td>
      <td>${escapeHtml(s.lang)}</td>
      <td>${escapeHtml(s.license)}</td>
      <td>${s.wasm ? '<span class="pill pill-wasm">WASM + Native</span>' : '<span class="pill">Native</span>'}</td>
      <td style="white-space:normal">${escapeHtml(s.algo_note || '')}</td>
    </tr>
  `).join('');

  els.methodologyContent.innerHTML = `
    <div class="method-card">
      <h3>Authorship Disclosure</h3>
      <p>
        <strong>solver-arena</strong> is created and maintained by the author of
        <a href="https://github.com/cgaray/feasible" target="_blank" rel="noopener">feasible</a>.
        Because author-run benchmarks rightly draw skepticism, every benchmark harness file
        (<code>bench/src/main.rs</code>, <code>bench/c_shims.c</code>), model file, and verifier is published openly at
        <a href="https://github.com/cgaray/solver-arena" target="_blank" rel="noopener">github.com/cgaray/solver-arena</a>.
        We deliberately exclude synthetic author-crafted MIPs from the leaderboard and instead run established public Netlib, Kennington, MIPLIB 2017, and Maros–Mészáros instances plus explicit edge cases.
      </p>
    </div>

    <div class="method-card">
      <h3>Standardized Native Execution</h3>
      <ul>
        <li><strong>Host:</strong> <code>${escapeHtml(d.hardware)}</code></li>
        <li><strong>Toolchain:</strong> <code>${escapeHtml(d.compiler || 'rustc release')}</code></li>
        <li><strong>Threads:</strong> <code>${d.threads || 1}</code> thread per solver (strictly sequential execution across solvers to avoid cache/thermal contention)</li>
        <li><strong>MIP Relative Gap:</strong> <code>${d.mip_rel_gap || 1e-4}</code> (0.01%) applied uniformly to feasible, HiGHS, SCIP, CBC, and GLPK</li>
        <li><strong>Time Limit:</strong> <code>${d.timeout_secs}s</code> per solve (soft solver limit + hard process watchdog)</li>
        <li><strong>Timing:</strong> ${escapeHtml(d.timing_method || 'Solve-only wall-clock timing')}</li>
      </ul>
    </div>

    <div class="method-card">
      <h3>Verification &amp; Scoring Criteria</h3>
      <ul>
        <li><strong>Unscaled feasibility:</strong> Every returned primal vector <code>x</code> is evaluated against the original unscaled model for row violation, variable bound violation, and integrality violation. Passing requires <code>max viol ≤ ${d.feas_tol || '1e-6'}</code>.</li>
        <li><strong>Objective agreement:</strong> Computed unscaled objective must agree within <code>${d.obj_rel_tol || '1e-4'}</code> relative error of official MIPLIB 2017 (<code>miplib2017-v31.solu</code>) / analytical references (or median verified consensus where no official target is bundled).</li>
        <li><strong>Status accuracy:</strong> Infeasible and unbounded edge cases require exact status agreement.</li>
        <li><strong>Shifted Geometric Mean (SGM):</strong> <code>exp(mean(ln(t_i + 10 ms))) - 10 ms</code>, penalizing timeouts and failed checks at <code>${d.timeout_secs}s</code>.</li>
      </ul>
    </div>

    <div class="method-card">
      <h3>Known Caveats &amp; Browser WASM Notes</h3>
      <ul>
        <li><strong>Algorithmic differences on QP:</strong> HiGHS defaults to an active-set QP solver (<code>qpm</code>), whereas Clarabel and feasible use interior-point methods (IPM), which behave very differently on large sparse convex QPs.</li>
        <li><strong>HiGHS WASM (<code>highs-js</code>):</strong> While native HiGHS 1.16.0 supports QPs, the Emscripten <code>highs-js</code> browser build's CPLEX LP parser does not support quadratic <code>[ ... ] / 2</code> blocks and is therefore disabled on QP instances in the browser arena.</li>
        <li><strong>Browser serialization:</strong> In the live WASM arena, Rust solvers (<code>feasible</code>, <code>microlp</code>, <code>clarabel</code>) parse directly inside Rust WASM, while <code>highs-js</code> parses an exported CPLEX LP string and <code>glpk.js</code> consumes a JSON structure. Use <strong>Sequential mode</strong> (default) for contention-free browser timings.</li>
        <li><strong>Verifier note:</strong> The independent unscaled residual check runs inside the shared Rust WASM module (<code>wasm/src/lib.rs</code>) without invoking any solver code — only sparse matrix-vector evaluation <code>A·x</code> and bound/integrality checks.</li>
      </ul>
    </div>

    <div class="method-card full">
      <h3>Solvers, Versions &amp; Configurations</h3>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Solver</th><th>Version</th><th>Language</th><th>License</th><th>Runtime</th><th>Algorithm &amp; Binding Notes</th></tr>
          </thead>
          <tbody>${solverRows}</tbody>
        </table>
      </div>
    </div>

    <div class="method-card full">
      <h3>Reproduce Locally</h3>
      <pre>git clone https://github.com/cgaray/solver-arena
cd solver-arena
# Requires system libhighs, libglpk, libCbc (e.g. brew install highs glpk cbc)
# and Netlib/Kennington/MIPLIB/QP MPS files in $BENCH_DATA_DIR
BENCH_DATA_DIR=/path/to/bench/data cargo run --release --manifest-path bench/Cargo.toml</pre>
    </div>
  `;
}

// ---------- Problem Explorer & Live WASM Arena ----------

function renderProblemSelect() {
  els.problemSelect.innerHTML = benchData.problems.map((p) =>
    `<option value="${escapeHtml(p.id)}">[${escapeHtml(p.kind)}] ${escapeHtml(p.name)} (${p.vars}v × ${p.constrs}r)</option>`
  ).join('');
}

els.problemSelect.addEventListener('change', () => openProblem(els.problemSelect.value));

async function openProblem(id) {
  const p = benchData.problems.find((x) => x.id === id);
  if (!p) return;
  stopAllWorkers();
  currentProblem = p;
  els.problemSelect.value = p.id;
  window.history.replaceState(null, '', `#p=${p.id}`);
  els.navTabs.forEach((t) => t.classList.toggle('active', t.dataset.view === 'explorer'));
  els.views.forEach((v) => v.classList.toggle('active', v.id === 'view-explorer'));

  els.problemBadges.innerHTML = `
    <span class="pill pill-wasm">${escapeHtml(p.kind)}</span>
    <span class="pill">${escapeHtml(p.sense)}</span>
    ${p.expected_status && p.expected_status !== 'optimal' ? `<span class="pill pill-warn">expected: ${escapeHtml(p.expected_status)}</span>` : ''}
    ${p.integers > 0 ? `<span class="pill">${p.integers} integer</span>` : ''}
    ${p.quad_nonzeros > 0 ? `<span class="pill">${p.quad_nonzeros} quad nnz</span>` : ''}
  `;

  const refLabel = p.expected_status && p.expected_status !== 'optimal'
    ? escapeHtml(p.expected_status)
    : `${fmtObj(p.reference_obj)}${p.official_ref ? ' (official)' : ''}`;

  els.problemDescCard.innerHTML = `
    <div>
      <h3>${escapeHtml(p.name)}</h3>
      <p>${escapeHtml(p.description)}</p>
    </div>
    <div class="stat-strip">
      <div class="stat-item">Vars <strong>${p.vars.toLocaleString()}</strong></div>
      <div class="stat-item">Constrs <strong>${p.constrs.toLocaleString()}</strong></div>
      <div class="stat-item">Nonzeros <strong>${p.nonzeros.toLocaleString()}</strong></div>
      <div class="stat-item">Reference <strong>${refLabel}</strong></div>
    </div>
  `;

  renderNativeComparison(p);
  renderWasmCheckboxes(p.kind);
  resetLiveTable();

  if (p.model_url) {
    els.editor.value = 'Loading model…';
    els.editorNote.textContent = '';
    try {
      const r = await fetch(`./${p.model_url}`);
      if (p.model_format === 'mps_gz' || p.model_url.endsWith('.gz')) {
        const bytes = new Uint8Array(await r.arrayBuffer());
        const { result } = await callRustHelper('decompress_gz', bytes);
        if (!result.ok) throw new Error(result.error);
        setEditorModel(result.text, 'auto');
      } else {
        setEditorModel(await r.text(), 'lp');
      }
    } catch (err) {
      setEditorModel(`\\ Failed to load ${p.model_url}: ${err}`, 'auto');
    }
  }
}

function openCustomMode() {
  stopAllWorkers();
  currentProblem = null;
  els.problemBadges.innerHTML = '<span class="pill pill-wasm">Custom Model</span>';
  els.problemDescCard.innerHTML = `
    <div>
      <h3>Custom Model Arena</h3>
      <p>Edit the CPLEX LP or MPS model below (or upload <code>.lp</code>, <code>.mps</code>, <code>.lp.gz</code>, <code>.mps.gz</code>) and benchmark up to 5 WebAssembly solvers live in your browser.</p>
    </div>
  `;
  els.nativeBars.innerHTML = '<div class="muted">Pre-computed native benchmarks are shown for suite problems. Select any problem in the Leaderboard or dropdown above to view native rankings.</div>';
  els.nativeBody.innerHTML = '<tr><td colspan="7" class="empty-cell">Custom model — run the live WebAssembly arena on the right.</td></tr>';
  renderWasmCheckboxes('LP');
  resetLiveTable();
  if (!getActiveModelText().trim()) {
    setEditorModel(CUSTOM_STARTER_MODEL, 'auto');
  }
}

function renderNativeComparison(p) {
  const timeoutMs = benchData.timeout_secs * 1000;
  let bestT = Infinity;
  for (const s of benchData.solvers) {
    const r = p.results[s.id];
    if (isResultVerified(r) && r.time_ms < bestT) bestT = r.time_ms;
  }

  const barItems = benchData.solvers
    .map((s) => ({ s, r: p.results[s.id] }))
    .filter(({ r }) => r && r.status !== 'unsupported')
    .sort((a, b) => {
      const ta = isResultVerified(a.r) ? a.r.time_ms : timeoutMs * 2;
      const tb = isResultVerified(b.r) ? b.r.time_ms : timeoutMs * 2;
      return ta - tb;
    });

  const maxLog = Math.log10(timeoutMs + 1);
  els.nativeBars.innerHTML = barItems.map(({ s, r }) => {
    const ok = isResultVerified(r);
    const ms = ok ? r.time_ms : timeoutMs;
    const pct = Math.max(4, Math.min(100, (Math.log10(ms + 1) / maxLog) * 100));
    const cls = ok ? (Math.abs(r.time_ms - bestT) < 1e-6 ? 'best' : '') : 'timeout';
    const label = ok ? fmtMs(r.time_ms) : r.status === 'timeout' ? `>${benchData.timeout_secs}s` : `${r.status} ✗`;
    return `
      <div class="bar-row">
        <div class="bar-label">${escapeHtml(s.name)} ${s.wasm ? '<span title="WASM-enabled">⚡</span>' : ''}</div>
        <div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div>
        <div class="bar-val">${escapeHtml(label)}</div>
      </div>
    `;
  }).join('');

  els.nativeBody.innerHTML = benchData.solvers.map((s) => {
    const r = p.results[s.id];
    if (!r || r.status === 'unsupported') {
      return `<tr><td>${escapeHtml(s.name)}</td><td class="muted">unsupported</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td><td>—</td></tr>`;
    }
    let verBadge;
    if (r.status === 'timeout') {
      verBadge = '<span class="pill pill-warn">timeout</span>';
    } else if (r.correct === true) {
      verBadge = '<span class="pill pill-ok">✓ pass</span>';
    } else {
      verBadge = '<span class="pill pill-err">✗ fail</span>';
    }
    return `
      <tr>
        <td><strong>${escapeHtml(s.name)}</strong> ${s.wasm ? '<span class="pill pill-wasm">WASM</span>' : '<span class="pill">Native</span>'}</td>
        <td class="mono">${escapeHtml(r.status)}</td>
        <td class="num">${r.time_ms != null ? fmtMs(r.time_ms) : '—'}</td>
        <td class="num">${fmtObj(r.objective)}</td>
        <td class="num">${fmtViol(r.max_row_viol)}</td>
        <td class="num">${fmtViol(r.max_bound_viol)}</td>
        <td>${verBadge}</td>
      </tr>
    `;
  }).join('');
}

function renderWasmCheckboxes(kind) {
  els.solverChecks.innerHTML = WASM_SOLVERS.map((s) => {
    const supported = !kind || s.supports.includes(kind);
    const title = supported
      ? `Run ${s.label} in WebAssembly`
      : s.id === 'highs' && kind === 'QP'
        ? 'highs-js WASM does not support CPLEX LP quadratic syntax (native HiGHS supports QP)'
        : `${s.label} does not support ${kind}`;
    return `
      <label class="solver-check ${supported ? '' : 'disabled'}" title="${escapeHtml(title)}">
        <input type="checkbox" value="${s.id}" ${supported ? 'checked' : 'disabled'} />
        ${escapeHtml(s.label)}
      </label>
    `;
  }).join('');
}

function resetLiveTable() {
  liveResults.clear();
  inspectedResult = null;
  els.inspectorBox.hidden = true;
  els.liveBody.innerHTML = '<tr><td colspan="7" class="empty-cell">Click <strong>Run Selected in Browser</strong> to run WASM solvers directly on your CPU.</td></tr>';
}

function stopAllWorkers() {
  runCancelled = true;
  for (const w of activeWorkers) {
    try { w.terminate(); } catch (_) {}
  }
  activeWorkers = [];
  if (activeGlpk) {
    try { activeGlpk.terminate(); } catch (_) {}
    activeGlpk = null;
  }
  els.stopRaceBtn.hidden = true;
  els.raceBtn.disabled = false;
  els.exactBtn.disabled = false;
  els.iisBtn.disabled = false;
}

els.stopRaceBtn.addEventListener('click', () => {
  stopAllWorkers();
  els.wasmStatusPill.textContent = 'cancelled';
});

function isLiveVerified(r) {
  if (!r || !r.ok) return false;
  const exp = currentProblem?.expected_status || null;
  if (exp === 'infeasible' || exp === 'unbounded') {
    return r.status === exp;
  }
  if (r.status !== 'optimal' || !r.verification?.pass) return false;
  if (currentProblem?.reference_obj != null && r.objective != null) {
    const ro = currentProblem.reference_obj;
    return Math.abs(r.objective - ro) / Math.max(1.0, Math.abs(ro)) <= (benchData?.obj_rel_tol || 1e-4);
  }
  return true;
}

function renderLiveTable() {
  if (liveResults.size === 0) return;
  let bestT = Infinity;
  for (const r of liveResults.values()) {
    if (isLiveVerified(r) && r.elapsed_ms < bestT) bestT = r.elapsed_ms;
  }

  const rows = [];
  for (const s of WASM_SOLVERS) {
    const r = liveResults.get(s.id);
    if (!r) continue;
    if (r.queued) {
      rows.push(`<tr><td><strong>${escapeHtml(s.label)}</strong></td><td colspan="6" class="muted">Queued (sequential mode)…</td></tr>`);
      continue;
    }
    if (r.running) {
      rows.push(`<tr><td><strong>${escapeHtml(s.label)}</strong></td><td colspan="6" class="muted">Running in Web Worker…</td></tr>`);
      continue;
    }
    if (!r.ok) {
      rows.push(`<tr><td><strong>${escapeHtml(s.label)}</strong></td><td><span class="pill pill-err">error</span></td><td colspan="5" class="muted" style="white-space:normal">${escapeHtml(r.error || 'failed')}</td></tr>`);
      continue;
    }
    const v = r.verification;
    const maxV = v ? Math.max(v.max_row_viol ?? 0, v.max_bound_viol ?? 0, v.max_int_viol ?? 0) : null;
    const verified = isLiveVerified(r);
    let verBadge = '<span class="muted">—</span>';
    if (currentProblem?.expected_status === 'infeasible' || currentProblem?.expected_status === 'unbounded') {
      verBadge = verified
        ? '<span class="pill pill-ok">✓ status</span>'
        : '<span class="pill pill-err">✗ status</span>';
    } else if (v) {
      verBadge = verified
        ? '<span class="pill pill-ok">✓ pass</span>'
        : '<span class="pill pill-err">✗ fail</span>';
    }
    const isBest = verified && Math.abs(r.elapsed_ms - bestT) < 1e-6;
    rows.push(`
      <tr>
        <td><strong>${escapeHtml(s.label)}</strong></td>
        <td class="mono">${escapeHtml(r.status)}</td>
        <td class="num ${isBest ? 'cell-best' : ''}">${fmtMs(r.elapsed_ms)}</td>
        <td class="num">${fmtObj(r.objective)}</td>
        <td class="num">${fmtViol(maxV)}</td>
        <td>${verBadge}</td>
        <td class="num">${r.variables ? `<button class="btn btn-ghost btn-sm" data-inspect="${s.id}">Inspect</button>` : ''}</td>
      </tr>
    `);
  }
  els.liveBody.innerHTML = rows.join('');
  els.liveBody.querySelectorAll('button[data-inspect]').forEach((btn) => {
    btn.addEventListener('click', () => inspectSolver(btn.dataset.inspect));
  });
}

function inspectSolver(solverId) {
  const r = liveResults.get(solverId);
  if (!r) return;
  inspectedResult = { id: solverId, ...r };
  els.inspectorBox.hidden = false;
  els.inspectorTitle.textContent = `${solverId} — ${r.status}${r.objective_exact ? ` (${r.objective_exact})` : r.objective != null ? ` (${fmtObj(r.objective)})` : ''}`;
  renderInspectorBody();
}

function renderInspectorBody() {
  const r = inspectedResult;
  if (!r) return;
  if (r.iisMembers) {
    els.inspectorContent.innerHTML = r.iisMembers.length === 0
      ? '<div class="empty-cell">Model is feasible — no IIS.</div>'
      : `<table><thead><tr><th>Kind</th><th>Name</th><th>Expression</th></tr></thead><tbody>${r.iisMembers.map((m) => `<tr><td><span class="cap-tag">${escapeHtml(m.kind)}</span></td><td class="mono"><strong>${escapeHtml(m.name)}</strong></td><td class="mono">${escapeHtml(m.expr)}</td></tr>`).join('')}</tbody></table>`;
    return;
  }
  if (!r.variables) return;
  const q = els.varFilter.value.trim().toLowerCase();
  const showZeros = els.showZeros.checked;
  const isExact = r.variables.some((v) => v.value_exact !== undefined);
  const filtered = r.variables.filter((v) => {
    if (q && !v.name.toLowerCase().includes(q)) return false;
    if (!showZeros && Math.abs(v.value || 0) <= 1e-12) return false;
    return true;
  });
  if (filtered.length === 0) {
    els.inspectorContent.innerHTML = '<div class="empty-cell">No matching non-zero variables (toggle "Show zeros").</div>';
    return;
  }
  const head = isExact
    ? '<tr><th>Variable</th><th class="num">Exact</th><th class="num">Float</th></tr>'
    : '<tr><th>Variable</th><th class="num">Value</th><th>Type</th><th class="num">Reduced Cost</th></tr>';
  const body = filtered.slice(0, 500).map((v) => isExact
    ? `<tr><td class="mono">${escapeHtml(v.name)}</td><td class="num">${escapeHtml(v.value_exact)}</td><td class="num">${fmtObj(v.value)}</td></tr>`
    : `<tr><td class="mono">${escapeHtml(v.name)}</td><td class="num">${fmtObj(v.value)}</td><td><span class="cap-tag">${escapeHtml(v.kind)}</span></td><td class="num">${fmtObj(v.reduced_cost)}</td></tr>`
  ).join('');
  els.inspectorContent.innerHTML = `<table><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

els.varFilter.addEventListener('input', renderInspectorBody);
els.showZeros.addEventListener('change', renderInspectorBody);

// Run a single Rust solver in a dedicated Web Worker
function runRustSolver(solverId, modelText, format) {
  return new Promise((resolve) => {
    const w = new Worker('./workers/rust-worker.js', { type: 'module' });
    activeWorkers.push(w);
    const id = ++reqSeq;
    w.onmessage = (ev) => {
      if (ev.data.type === 'ready') {
        w.postMessage({ id, type: 'dispatch', payload: { action: 'solve', solver: solverId, model: modelText, format } });
      } else if (ev.data.type === 'error') {
        w.terminate();
        resolve({ ok: false, error: ev.data.error, elapsed_ms: 0 });
      } else if (ev.data.type === 'result' && ev.data.id === id) {
        w.terminate();
        resolve({ ...ev.data.result, elapsed_ms: ev.data.elapsed_ms });
      }
    };
    w.onerror = (err) => {
      w.terminate();
      resolve({ ok: false, error: err.message || String(err), elapsed_ms: 0 });
    };
  });
}

// Run HiGHS in its dedicated Web Worker, then verify via neutral Rust verifier
function runHighsSolver(parsed, modelText, format) {
  if (parsed.info?.has_quadratic) {
    return Promise.resolve({ ok: false, error: 'highs-js WASM LP parser does not support QP blocks (use native HiGHS)', elapsed_ms: 0 });
  }
  return new Promise((resolve) => {
    const w = new Worker('./workers/highs-worker.js');
    activeWorkers.push(w);
    const id = ++reqSeq;
    w.onmessage = async (ev) => {
      if (ev.data.type === 'ready') {
        w.postMessage({ id, payload: { cplex_lp: parsed.cplex_lp, obj_offset: parsed.info?.obj_offset || 0 } });
      } else if (ev.data.type === 'error') {
        w.terminate();
        resolve({ ok: false, error: ev.data.error, elapsed_ms: 0 });
      } else if (ev.data.type === 'result' && ev.data.id === id) {
        w.terminate();
        const r = ev.data.result;
        if (!r.ok) {
          resolve({ ...r, elapsed_ms: ev.data.elapsed_ms });
          return;
        }
        let ver = null;
        let variables = null;
        if (r.status === 'optimal' && r.values) {
          const check = await callRustHelper('dispatch', { action: 'verify', model: modelText, format, values: r.values });
          if (check.result.ok) {
            ver = check.result.verification;
            variables = check.result.variables;
          }
        }
        resolve({
          ok: true,
          solver: 'highs',
          status: r.status,
          objective: ver?.computed_obj ?? r.objective,
          verification: ver,
          variables,
          duals: r.duals,
          elapsed_ms: ev.data.elapsed_ms,
        });
      }
    };
    w.onerror = (err) => {
      w.terminate();
      resolve({ ok: false, error: err.message || String(err), elapsed_ms: 0 });
    };
  });
}

// Run GLPK in its built-in Web Worker, then verify via neutral Rust verifier
async function runGlpkSolver(parsed, modelText, format) {
  if (!parsed.glpk_json) {
    return { ok: false, error: 'GLPK does not support quadratic objectives (LP/MIP only)', elapsed_ms: 0 };
  }
  try {
    const glpk = await GLPK();
    activeGlpk = glpk;
    const t0 = performance.now();
    const res = await glpk.solve(parsed.glpk_json, { msglev: glpk.GLP_MSG_OFF });
    const elapsed_ms = performance.now() - t0;
    glpk.terminate();
    activeGlpk = null;

    const stCode = res?.result?.status;
    let status = 'unknown';
    if (stCode === 5) status = 'optimal';
    else if (stCode === 3 || stCode === 4) status = 'infeasible';
    else if (stCode === 6) status = 'unbounded';
    else if (stCode === 2) status = 'feasible';

    let ver = null;
    let variables = null;
    if ((status === 'optimal' || status === 'feasible') && res?.result?.vars) {
      const check = await callRustHelper('dispatch', { action: 'verify', model: modelText, format, values: res.result.vars });
      if (check.result.ok) {
        ver = check.result.verification;
        variables = check.result.variables;
      }
    }
    return {
      ok: true,
      solver: 'glpk',
      status,
      objective: ver?.computed_obj ?? ((res?.result?.z ?? 0) + (parsed.info?.obj_offset || 0)),
      verification: ver,
      variables,
      elapsed_ms,
    };
  } catch (err) {
    return { ok: false, error: String(err), elapsed_ms: 0 };
  }
}

async function runSingleWasm(id, parsed, modelText, format) {
  if (id === 'feasible' || id === 'microlp' || id === 'clarabel') {
    return runRustSolver(id, modelText, format);
  }
  if (id === 'highs') {
    return runHighsSolver(parsed, modelText, format);
  }
  if (id === 'glpk') {
    return runGlpkSolver(parsed, modelText, format);
  }
  return { ok: false, error: `unknown solver ${id}`, elapsed_ms: 0 };
}

async function runRace() {
  stopAllWorkers();
  runCancelled = false;
  const modelText = getActiveModelText();
  const format = els.formatSelect.value;
  const selected = [...els.solverChecks.querySelectorAll('input:checked:not(:disabled)')].map((i) => i.value);
  if (selected.length === 0) return;
  const parallel = els.parallelMode.checked;

  els.raceBtn.disabled = true;
  els.exactBtn.disabled = true;
  els.iisBtn.disabled = true;
  els.stopRaceBtn.hidden = false;
  els.wasmStatusPill.textContent = 'parsing…';

  const needExports = selected.includes('highs') || selected.includes('glpk');
  const parsedMsg = await callRustHelper('dispatch', { action: 'parse_info', model: modelText, format, exports: needExports });
  if (!parsedMsg.result.ok) {
    stopAllWorkers();
    els.wasmStatusPill.textContent = 'parse error';
    els.liveBody.innerHTML = `<tr><td colspan="7" class="cell-err">${escapeHtml(parsedMsg.result.error)}</td></tr>`;
    return;
  }
  const parsed = parsedMsg.result;

  liveResults.clear();
  for (const id of selected) liveResults.set(id, parallel ? { running: true } : { queued: true });
  renderLiveTable();

  if (parallel) {
    els.wasmStatusPill.textContent = `racing ${selected.length} WASM solvers in parallel…`;
    let doneCount = 0;
    await Promise.all(selected.map(async (id) => {
      const r = await runSingleWasm(id, parsed, modelText, format);
      if (runCancelled) return;
      liveResults.set(id, r);
      doneCount++;
      renderLiveTable();
      els.wasmStatusPill.textContent = doneCount < selected.length ? `${doneCount}/${selected.length} finished…` : 'complete (parallel)';
    }));
  } else {
    for (let i = 0; i < selected.length; i++) {
      if (runCancelled) break;
      const id = selected[i];
      liveResults.set(id, { running: true });
      renderLiveTable();
      els.wasmStatusPill.textContent = `running ${id} (${i + 1}/${selected.length})…`;
      const r = await runSingleWasm(id, parsed, modelText, format);
      if (runCancelled) break;
      liveResults.set(id, r);
      renderLiveTable();
    }
    if (!runCancelled) els.wasmStatusPill.textContent = 'complete (sequential)';
  }

  els.stopRaceBtn.hidden = true;
  els.raceBtn.disabled = false;
  els.exactBtn.disabled = false;
  els.iisBtn.disabled = false;
  activeWorkers = [];
}

els.raceBtn.addEventListener('click', runRace);

els.exactBtn.addEventListener('click', async () => {
  els.wasmStatusPill.textContent = 'exact rational LP…';
  const { result, elapsed_ms } = await callRustHelper('dispatch', { action: 'exact', model: getActiveModelText(), format: els.formatSelect.value });
  els.wasmStatusPill.textContent = result.ok ? `exact (${fmtMs(elapsed_ms)})` : 'exact error';
  if (!result.ok) {
    els.inspectorBox.hidden = false;
    els.inspectorTitle.textContent = 'Exact LP Error';
    els.inspectorContent.innerHTML = `<div class="empty-cell cell-err">${escapeHtml(result.error)}</div>`;
    return;
  }
  liveResults.set('feasible (exact)', { ...result, elapsed_ms });
  inspectSolver('feasible (exact)');
});

els.iisBtn.addEventListener('click', async () => {
  els.wasmStatusPill.textContent = 'computing IIS…';
  const { result, elapsed_ms } = await callRustHelper('dispatch', { action: 'iis', model: getActiveModelText(), format: els.formatSelect.value });
  els.wasmStatusPill.textContent = result.ok ? `IIS (${fmtMs(elapsed_ms)})` : 'IIS error';
  if (!result.ok) {
    els.inspectorBox.hidden = false;
    els.inspectorTitle.textContent = 'IIS Error';
    els.inspectorContent.innerHTML = `<div class="empty-cell cell-err">${escapeHtml(result.error)}</div>`;
    return;
  }
  inspectedResult = { id: 'feasible IIS', status: result.infeasible ? 'infeasible' : 'feasible', iisMembers: result.members };
  els.inspectorBox.hidden = false;
  els.inspectorTitle.textContent = result.infeasible
    ? `IIS: ${result.members.length} conflicting members (${result.minimal ? 'proven minimal' : 'not minimal'})`
    : 'IIS: Model is feasible';
  renderInspectorBody();
});

// Upload, reset, share
els.fileUpload.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isGz = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (isGz) {
    const { result } = await callRustHelper('decompress_gz', bytes);
    if (!result.ok) {
      alert(`Gzip error: ${result.error}`);
      return;
    }
    setEditorModel(result.text, 'auto');
  } else {
    setEditorModel(new TextDecoder().decode(bytes), 'auto');
  }
  e.target.value = '';
});

els.resetModelBtn.addEventListener('click', () => {
  setEditorModel(originalModelText, els.formatSelect.value);
});

els.shareModelBtn.addEventListener('click', async () => {
  const text = getActiveModelText();
  if (text.length > 64_000) {
    alert('Model is larger than 64 KB — link sharing is limited to compact models.');
    return;
  }
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const url = `${window.location.origin}${window.location.pathname}#m=${b64}`;
  window.history.replaceState(null, '', `#m=${b64}`);
  try { await navigator.clipboard.writeText(url); } catch (_) {}
  const orig = els.shareModelBtn.textContent;
  els.shareModelBtn.textContent = 'Copied!';
  setTimeout(() => { els.shareModelBtn.textContent = orig; }, 1400);
});

init();
