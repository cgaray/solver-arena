// solver-arena frontend:
// - Hash-routed views (#/lp, #/miplib, #/qp, #/edge, #/all, #/p/<id>, #/custom, #/m/<b64>, #/methodology)
// - Per-class apples-to-apples native benchmarks + sortable heat-tinted sticky matrix
// - Merged native results table with labelled log-scale bars + live WASM arena with native ratios & elapsed timer

import GLPK from './vendor/glpk/index.js';

const WASM_SOLVERS = [
  { id: 'feasible', label: 'feasible', supports: ['LP', 'QP', 'MIP', 'MIQP'] },
  { id: 'highs', label: 'HiGHS (highs-js)', supports: ['LP', 'MIP'] },
  { id: 'microlp', label: 'microlp', supports: ['LP', 'MIP'] },
  { id: 'clarabel', label: 'Clarabel', supports: ['LP', 'QP'] },
  { id: 'glpk', label: 'GLPK', supports: ['LP', 'MIP'] },
];

const CUSTOM_STARTER_MODEL = `\\ Paste any CPLEX LP or MPS model (or drag & drop .lp/.mps/.gz) and run all 5 WASM solvers!
Maximize
  profit: 10 x + 6 y + 4 z
Subject To
  labor:    x + y + z <= 100
  material: 10 x + 4 y + 5 z <= 600
  machine:  2 x + 2 y + 6 z <= 300
End
`;

const EDITOR_PREVIEW_LIMIT = 250_000;
const INSPECTOR_PAGE = 500;

let benchData = null;
let activeView = 'leaderboard'; // 'leaderboard' | 'explorer' | 'custom' | 'methodology'
let activeSuite = 'lp';
let activeRuntime = 'all';
let matrixSort = { key: null, dir: 'asc' }; // null = default benchmark order

let currentProblem = null;
let lastViewedProblemId = null;
let loadedProblemId = null;
let modelModified = false;
let originalModelText = CUSTOM_STARTER_MODEL;
let fullModelText = CUSTOM_STARTER_MODEL;
let customModelText = CUSTOM_STARTER_MODEL;
let editorTruncated = false;

let activeWorkers = [];
let activeGlpk = null;
let runCancelled = false;
let timerInterval = null;
let liveResults = new Map();
let inspectedResult = null;
let inspectorShowAll = false;
let rustParserWorker = null;
let rustParserReady = null;
let reqSeq = 0;

// DOM refs
const els = {
  metaPill: document.getElementById('meta-pill'),
  navTabs: document.querySelectorAll('.nav-tab'),
  views: document.querySelectorAll('.view'),
  themeToggle: document.getElementById('theme-toggle'),
  configStrip: document.getElementById('config-strip'),
  suitePills: document.getElementById('suite-pills'),
  runtimePills: document.querySelectorAll('[data-runtime]'),
  rtWasm: document.getElementById('rt-wasm'),
  rtNative: document.getElementById('rt-native'),
  subsetNotice: document.getElementById('subset-notice'),
  lbTitle: document.getElementById('lb-title'),
  lbSubtitle: document.getElementById('lb-subtitle'),
  lbBody: document.getElementById('leaderboard-body'),
  matrixHead: document.getElementById('matrix-head'),
  matrixBody: document.getElementById('matrix-body'),
  explorerBar: document.getElementById('explorer-bar'),
  prevProblemBtn: document.getElementById('prev-problem-btn'),
  nextProblemBtn: document.getElementById('next-problem-btn'),
  problemSelect: document.getElementById('problem-select'),
  problemBadges: document.getElementById('problem-badges'),
  backToLb: document.getElementById('back-to-lb'),
  inlineAlert: document.getElementById('inline-alert'),
  inlineAlertText: document.getElementById('inline-alert-text'),
  inlineAlertClose: document.getElementById('inline-alert-close'),
  problemDescCard: document.getElementById('problem-desc-card'),
  explorerGrid: document.getElementById('explorer-grid'),
  nativeCard: document.getElementById('native-card'),
  nativeCardTitle: document.getElementById('native-card-title'),
  nativeScaleTh: document.getElementById('native-scale-th'),
  nativeBody: document.getElementById('native-results-body'),
  wasmStatusPill: document.getElementById('wasm-status-pill'),
  solverChecks: document.getElementById('arena-solver-checks'),
  raceBtn: document.getElementById('race-btn'),
  parallelMode: document.getElementById('parallel-mode'),
  iisCallout: document.getElementById('iis-callout'),
  iisCalloutBtn: document.getElementById('iis-callout-btn'),
  exactBtn: document.getElementById('arena-exact-btn'),
  iisBtn: document.getElementById('arena-iis-btn'),
  stopRaceBtn: document.getElementById('stop-race-btn'),
  liveTimeTh: document.getElementById('live-time-th'),
  liveBody: document.getElementById('live-results-body'),
  inspectorBox: document.getElementById('inspector-box'),
  inspectorTitle: document.getElementById('inspector-title'),
  inspectorContent: document.getElementById('inspector-content'),
  varFilter: document.getElementById('var-filter'),
  showZeros: document.getElementById('show-zeros'),
  formatSelect: document.getElementById('format-select'),
  modifiedPill: document.getElementById('modified-pill'),
  editorNote: document.getElementById('editor-note'),
  editorDrop: document.getElementById('editor-drop'),
  fileUpload: document.getElementById('file-upload'),
  resetModelBtn: document.getElementById('reset-model-btn'),
  shareModelBtn: document.getElementById('share-model-btn'),
  editor: document.getElementById('model-editor'),
  methodologyContent: document.getElementById('methodology-content'),
};

// Theme toggle (initial theme already applied synchronously in <head>)
els.themeToggle.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('solver-arena-theme', next); } catch (_) {}
});

// Inline alert helper (replaces alert())
function showAlert(msg) {
  els.inlineAlertText.textContent = msg;
  els.inlineAlert.hidden = false;
}
function hideAlert() {
  els.inlineAlert.hidden = true;
}
els.inlineAlertClose.addEventListener('click', hideAlert);

// Helpers
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 0.01) return '<0.01 ms';
  if (ms < 1.0) return `${ms.toFixed(2)} ms`;
  if (ms < 1000.0) return `${ms.toFixed(1)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function fmtRatio(ratio) {
  if (!Number.isFinite(ratio)) return '—';
  if (ratio < 10) return `${ratio.toFixed(2)}×`;
  if (ratio < 100) return `${ratio.toFixed(1)}×`;
  return `${Math.round(ratio)}×`;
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

function maxViolationOf(r) {
  if (!r || r.status !== 'optimal') return null;
  return Math.max(r.max_row_viol ?? 0, r.max_bound_viol ?? 0, r.max_int_viol ?? 0);
}

// Editor backing state (keeps huge MPS files responsive while preserving full text)
function setEditorModel(text, format = 'auto', { asOriginal = true, modified = false } = {}) {
  if (asOriginal) originalModelText = text;
  fullModelText = text;
  modelModified = modified;
  els.modifiedPill.hidden = !(currentProblem && modelModified);
  els.formatSelect.value = format;
  if (text.length > EDITOR_PREVIEW_LIMIT) {
    editorTruncated = true;
    els.editor.value = text.slice(0, EDITOR_PREVIEW_LIMIT)
      + `\n\\ ... [preview truncated at 250 KB; full ${(text.length / 1024).toFixed(0)} KB model is loaded in memory for WASM solves]`;
    els.editorNote.textContent = `Full ${(text.length / 1024).toFixed(0)} KB model in memory`;
  } else {
    editorTruncated = false;
    els.editor.value = text;
    els.editorNote.textContent = '';
  }
  updateContextToolButtons();
}

function getActiveModelText() {
  return editorTruncated ? fullModelText : els.editor.value;
}

els.editor.addEventListener('input', () => {
  editorTruncated = false;
  fullModelText = els.editor.value;
  els.editorNote.textContent = '';
  if (currentProblem) {
    modelModified = fullModelText !== originalModelText;
    els.modifiedPill.hidden = !modelModified;
    updateContextToolButtons();
  } else {
    customModelText = fullModelText;
  }
});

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

// ---------- Hash Routing (pushState + popstate/hashchange) ----------

function suiteHash(suite = activeSuite, runtime = activeRuntime) {
  const rt = runtime && runtime !== 'all' ? `?runtime=${encodeURIComponent(runtime)}` : '';
  return `#/${suite}${rt}`;
}

function navigate(hash, { replace = false } = {}) {
  if (window.location.hash !== hash) {
    if (replace) {
      window.history.replaceState(null, '', hash);
    } else {
      window.history.pushState(null, '', hash);
    }
  }
  applyRoute();
}

function setActiveTab(viewName) {
  activeView = viewName;
  const targetPanel = viewName === 'custom' ? 'explorer' : viewName;
  els.navTabs.forEach((t) => {
    const isAct = t.dataset.view === viewName;
    t.classList.toggle('active', isAct);
    t.setAttribute('aria-selected', isAct ? 'true' : 'false');
  });
  els.views.forEach((v) => v.classList.toggle('active', v.id === `view-${targetPanel}`));
}

async function applyRoute() {
  if (!benchData) return;
  hideAlert();
  const raw = window.location.hash || '#/lp';

  // Legacy & new routes
  if (raw === '#/methodology' || raw === '#methodology') {
    stopAllWorkers();
    setActiveTab('methodology');
    return;
  }
  if (raw === '#/custom') {
    openCustomMode(null);
    return;
  }
  if (raw.startsWith('#/m/') || raw.startsWith('#m=')) {
    const b64Raw = raw.startsWith('#/m/') ? raw.slice(4) : raw.slice(3);
    try {
      const b64 = b64Raw.replace(/-/g, '+').replace(/_/g, '/');
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      openCustomMode(new TextDecoder().decode(bytes));
    } catch (_) {
      openCustomMode(null);
      showAlert('Could not decode shared model link.');
    }
    return;
  }
  if (raw.startsWith('#/p/') || raw.startsWith('#p=')) {
    const id = decodeURIComponent(raw.startsWith('#/p/') ? raw.slice(4) : raw.slice(3));
    if (benchData.problems.some((p) => p.id === id)) {
      await openProblem(id);
      return;
    }
    showAlert(`Unknown problem "${id}" — showing first problem instead.`);
    await openProblem(benchData.problems[0].id);
    return;
  }

  // Leaderboard suite routes: #/lp, #/miplib, #/qp, #/edge, #/all (+ optional ?runtime=wasm|native)
  const cleaned = raw.startsWith('#/') ? raw.slice(2) : raw.replace(/^#/, '');
  const [pathPart, queryPart] = cleaned.split('?');
  const params = new URLSearchParams(queryPart || '');
  const rt = params.get('runtime');
  activeRuntime = (rt === 'wasm' || rt === 'native') ? rt : 'all';

  if (benchData.suites.some((s) => s.id === pathPart)) {
    activeSuite = pathPart;
  } else if (!benchData.suites.some((s) => s.id === activeSuite)) {
    activeSuite = benchData.suites[0]?.id || 'lp';
  }

  stopAllWorkers();
  setActiveTab('leaderboard');
  syncRuntimePills();
  renderSuitePills();
  renderLeaderboard();
  renderMatrix();
}

window.addEventListener('hashchange', applyRoute);
window.addEventListener('popstate', applyRoute);

// Tab clicks & keyboard navigation (ArrowLeft / ArrowRight per WAI-ARIA tablist)
els.navTabs.forEach((tab, idx) => {
  tab.addEventListener('click', () => {
    const v = tab.dataset.view;
    if (v === 'leaderboard') {
      navigate(suiteHash());
    } else if (v === 'explorer') {
      const id = lastViewedProblemId || benchData?.problems?.[0]?.id;
      if (id) navigate(`#/p/${encodeURIComponent(id)}`);
    } else if (v === 'custom') {
      navigate('#/custom');
    } else if (v === 'methodology') {
      navigate('#/methodology');
    }
  });
  tab.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
      ev.preventDefault();
      const delta = ev.key === 'ArrowRight' ? 1 : -1;
      const next = els.navTabs[(idx + delta + els.navTabs.length) % els.navTabs.length];
      next.focus();
      next.click();
    }
  });
});

els.backToLb.addEventListener('click', () => navigate(suiteHash()));

// ---------- Init ----------

async function init() {
  try {
    const res = await fetch('./data/benchmarks.json');
    benchData = await res.json();
  } catch (err) {
    els.lbBody.innerHTML = `<tr><td colspan="7" class="empty-cell">Failed to load benchmarks.json: ${escapeHtml(err)}</td></tr>`;
    return;
  }

  const totalSolvers = benchData.solvers.length;
  const wasmCount = benchData.solvers.filter((s) => s.wasm).length;
  const nativeOnlyCount = totalSolvers - wasmCount;

  els.metaPill.textContent = `${totalSolvers} solvers · ${wasmCount} in WASM · ${benchData.problems.length} problems`;
  els.rtWasm.textContent = `WASM (${wasmCount})`;
  els.rtNative.textContent = `Native-Only (${nativeOnlyCount})`;
  els.nativeCardTitle.textContent = `Pre-Computed Native Results (${totalSolvers} Solvers)`;
  els.nativeScaleTh.textContent = `Log (0.01ms–${benchData.timeout_secs}s)`;

  els.configStrip.innerHTML = `
    <span>
      <code>${escapeHtml(benchData.hardware)}</code> ·
      <code>${benchData.threads || 1} thread</code> ·
      <code>${benchData.timeout_secs}s limit</code> ·
      <code>gap ${benchData.mip_rel_gap || '1e-4'}</code> ·
      <code>tol ${benchData.feas_tol || '1e-5'}</code> ·
      ${escapeHtml(benchData.generated_at)}
    </span>
    <span>
      Built by the author of <a href="https://github.com/cgaray/feasible" target="_blank" rel="noopener">feasible</a> ·
      <a href="#/methodology">Methodology &amp; caveats →</a>
    </span>
  `;

  renderProblemSelect();
  renderMethodology();

  if (!window.location.hash) {
    window.history.replaceState(null, '', '#/lp');
  }
  await applyRoute();
}

// ---------- Leaderboard & Sortable Sticky Matrix ----------

function syncRuntimePills() {
  els.runtimePills.forEach((b) => b.classList.toggle('active', b.dataset.runtime === activeRuntime));
}

els.runtimePills.forEach((btn) => {
  btn.addEventListener('click', () => {
    navigate(suiteHash(activeSuite, btn.dataset.runtime));
  });
});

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
      matrixSort = { key: null, dir: 'asc' };
      navigate(suiteHash(s.id, activeRuntime));
    });
    els.suitePills.appendChild(btn);
  }
}

function filteredProblems() {
  return activeSuite === 'all'
    ? benchData.problems
    : benchData.problems.filter((p) => p.suite === activeSuite);
}

function filteredSolvers(problems = filteredProblems()) {
  return benchData.solvers.filter((s) => {
    if (activeRuntime === 'wasm' && !s.wasm) return false;
    if (activeRuntime === 'native' && s.wasm) return false;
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
  els.lbTitle.textContent = `Rankings — ${suiteMeta ? suiteMeta.name : 'All Problems'}`;
  els.lbSubtitle.textContent = isOverview
    ? `Sorted by total verified solves, then SGM (${benchData.timeout_secs}s penalty)`
    : `${problems.length} problems · ranked by verified solves, then solve-only SGM (10 ms shift)`;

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
    let verified = 0;
    let timeouts = 0;
    let failed = 0;
    let wins = 0;
    const times = [];

    for (const p of problems) {
      const r = p.results[s.id];
      if (!r || r.status === 'unsupported') continue;
      applicable++;
      if (isResultVerified(r)) {
        verified++;
        times.push(r.time_ms);
        if (winners.get(p.id) === s.id) wins++;
      } else {
        times.push(timeoutMs);
        if (r.status === 'timeout') timeouts++;
        else failed++;
      }
    }
    const sgm = applicable > 0 ? shiftedGeoMean(times, 10.0) : null;
    return { solver: s, applicable, verified, timeouts, failed, wins, sgm };
  });

  rows.sort((a, b) => {
    if (b.verified !== a.verified) return b.verified - a.verified;
    return (a.sgm ?? Infinity) - (b.sgm ?? Infinity);
  });

  const bestSgm = rows.reduce((m, r) => (r.sgm != null && r.sgm < m ? r.sgm : m), Infinity);
  const maxSgm = rows.reduce((m, r) => (r.sgm != null && r.sgm > m ? r.sgm : m), 1);

  els.lbBody.innerHTML = rows.map((r, idx) => {
    const s = r.solver;
    const runtimeBadge = s.wasm
      ? '<span class="pill pill-wasm">WASM + Native</span>'
      : '<span class="pill">Native Only</span>';
    const caps = s.supports.map((c) => `<span class="cap-tag">${escapeHtml(c)}</span>`).join('');

    const pctOk = r.applicable ? (100 * r.verified) / r.applicable : 0;
    const pctTo = r.applicable ? (100 * r.timeouts) / r.applicable : 0;
    const pctErr = r.applicable ? (100 * r.failed) / r.applicable : 0;
    const breakdown = [
      `${r.verified} verified`,
      r.timeouts ? `${r.timeouts} timeout` : null,
      r.failed ? `${r.failed} failed/error` : null,
    ].filter(Boolean).join(', ');

    const ratio = (r.sgm != null && bestSgm > 0 && Number.isFinite(bestSgm))
      ? (r.sgm + 10) / (bestSgm + 10)
      : null;
    const isFastest = r.sgm != null && Math.abs(r.sgm - bestSgm) < 1e-6;
    const barPct = r.sgm != null
      ? Math.max(6, Math.min(100, (Math.log10(r.sgm + 10) / Math.log10(maxSgm + 10)) * 100))
      : 0;

    return `
      <tr>
        <td class="rank-num ${idx === 0 ? 'rank-1' : ''}">#${idx + 1}</td>
        <td>
          <a class="solver-link" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.name)}</a>
          <span class="muted"> ${escapeHtml(s.version)} · ${escapeHtml(s.lang)} · ${escapeHtml(s.license)}</span>
          <span class="solver-note-line">${escapeHtml(s.algo_note || '')}</span>
        </td>
        <td>${runtimeBadge}</td>
        <td><div class="caps">${caps}</div></td>
        <td class="num">
          <div class="solved-cell" aria-label="${escapeHtml(breakdown)}">
            <span><strong>${r.verified}</strong> / ${r.applicable}${r.failed ? ` <span class="pill pill-err">${r.failed} err</span>` : ''}</span>
            <span class="stacked-bar" aria-hidden="true">
              <span class="sb-ok" style="width:${pctOk.toFixed(1)}%"></span>
              <span class="sb-to" style="width:${pctTo.toFixed(1)}%"></span>
              <span class="sb-err" style="width:${pctErr.toFixed(1)}%"></span>
            </span>
          </div>
        </td>
        <td class="num">
          <div class="sgm-cell">
            <strong>${fmtMs(r.sgm)}</strong>
            ${ratio != null ? `<span class="ratio-tag ${isFastest ? 'best' : ''}">${isFastest ? '1.00×' : fmtRatio(ratio)}</span>` : ''}
            <span class="mini-bar ${isFastest ? 'best' : ''}" aria-hidden="true"><span style="width:${barPct.toFixed(1)}%"></span></span>
          </div>
        </td>
        <td class="num">${r.wins}</td>
      </tr>
    `;
  }).join('');
}

function solverSortValue(r, timeoutMs) {
  if (!r || r.status === 'unsupported') return timeoutMs * 4;
  if (isResultVerified(r)) return r.time_ms;
  if (r.status === 'timeout') return timeoutMs * 2;
  return timeoutMs * 3;
}

function renderMatrix() {
  const baseProblems = filteredProblems();
  const solvers = filteredSolvers(baseProblems);
  const timeoutMs = benchData.timeout_secs * 1000;

  // Apply column sort if active
  const problems = [...baseProblems];
  if (matrixSort.key) {
    const dir = matrixSort.dir === 'asc' ? 1 : -1;
    problems.sort((a, b) => {
      if (matrixSort.key === 'name') return dir * a.name.localeCompare(b.name);
      if (matrixSort.key === 'size') return dir * (a.nonzeros - b.nonzeros);
      const va = solverSortValue(a.results[matrixSort.key], timeoutMs);
      const vb = solverSortValue(b.results[matrixSort.key], timeoutMs);
      return dir * (va - vb);
    });
  }

  const sortTh = (key, label, isNum = false) => {
    const active = matrixSort.key === key;
    const ariaSort = active ? (matrixSort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
    const ind = active ? (matrixSort.dir === 'asc' ? '▲' : '▼') : '';
    return `<th class="${isNum ? 'num' : ''}" aria-sort="${ariaSort}"><button class="sort-btn" data-sort="${escapeHtml(key)}">${label}<span class="sort-ind" aria-hidden="true">${ind}</span></button></th>`;
  };

  els.matrixHead.innerHTML = `
    <tr>
      ${sortTh('name', 'Problem', false)}
      <th>Type</th>
      ${sortTh('size', 'Size', true)}
      ${solvers.map((s) => sortTh(s.id, `${escapeHtml(s.name)}${s.wasm ? ' ⚡' : ''}`, true)).join('')}
    </tr>
  `;

  els.matrixHead.querySelectorAll('button[data-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.sort;
      if (matrixSort.key === k) {
        matrixSort.dir = matrixSort.dir === 'asc' ? 'desc' : 'asc';
      } else {
        matrixSort = { key: k, dir: 'asc' };
      }
      renderMatrix();
    });
  });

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
      if (r.status === 'error') {
        const msg = r.error ? escapeHtml(r.error) : 'solve error';
        return `<td class="num cell-err" aria-label="${msg}">solve err</td>`;
      }
      if (!r.correct) {
        const exp = p.expected_status || 'optimal';
        const reason = r.status !== exp ? `got ${r.status}` : 'resid/obj ✗';
        return `<td class="num cell-err" aria-label="Failed verification (${escapeHtml(reason)})">${escapeHtml(reason)}</td>`;
      }
      const ratio = (r.time_ms + 0.5) / (bestT + 0.5);
      let cls = '';
      if (Math.abs(r.time_ms - bestT) < 1e-6) cls = 'cell-best';
      else if (ratio <= 1.5) cls = 'cell-h2';
      else if (ratio <= 3.0) cls = 'cell-h3';
      else cls = 'cell-h4';
      const suffix = p.expected_status && p.expected_status !== 'optimal' ? ` (${p.expected_status.slice(0, 3)})` : '';
      return `<td class="num ${cls}">${fmtMs(r.time_ms)}${suffix}</td>`;
    }).join('');

    const expTag = p.expected_status && p.expected_status !== 'optimal'
      ? ` <span class="pill pill-warn">${escapeHtml(p.expected_status)}</span>`
      : '';

    return `
      <tr class="clickable" tabindex="0" data-pid="${escapeHtml(p.id)}">
        <td><strong>${escapeHtml(p.name)}</strong>${expTag}</td>
        <td><span class="cap-tag cap-tag-kind">${escapeHtml(p.kind)}</span></td>
        <td class="num muted">${p.vars.toLocaleString()}v × ${p.constrs.toLocaleString()}r</td>
        ${cells}
      </tr>
    `;
  }).join('');

  els.matrixBody.querySelectorAll('tr[data-pid]').forEach((tr) => {
    const go = () => navigate(`#/p/${encodeURIComponent(tr.dataset.pid)}`);
    tr.addEventListener('click', go);
    tr.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        go();
      }
    });
  });
}

// ---------- Methodology ----------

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
        All benchmark harness code (<code>bench/src/main.rs</code>, <code>bench/c_shims.c</code>), model files, and verification logic are open-source at
        <a href="https://github.com/cgaray/solver-arena" target="_blank" rel="noopener">github.com/cgaray/solver-arena</a>.
        No synthetic author-crafted MIPs are used on the leaderboard; every LP, MIP, and QP instance comes from public Netlib, Kennington, MIPLIB 2017, or Maros–Mészáros libraries, plus explicit status/numerics edge cases.
      </p>
    </div>

    <div class="method-card">
      <h3>Standardized Native Execution</h3>
      <ul>
        <li><strong>Host:</strong> <code>${escapeHtml(d.hardware)}</code></li>
        <li><strong>Toolchain:</strong> <code>${escapeHtml(d.compiler || 'rustc release')}</code></li>
        <li><strong>Threads:</strong> <code>${d.threads || 1}</code> thread per solver (run strictly sequentially to avoid cache/thermal contention)</li>
        <li><strong>MIP Relative Gap:</strong> <code>${d.mip_rel_gap || 1e-4}</code> (0.01%) applied uniformly to feasible, HiGHS, SCIP, CBC, and GLPK</li>
        <li><strong>Time Limit:</strong> <code>${d.timeout_secs}s</code> per solve (soft solver limit + hard process watchdog)</li>
        <li><strong>Timing:</strong> ${escapeHtml(d.timing_method || 'Solve-only wall-clock timing')}</li>
      </ul>
    </div>

    <div class="method-card">
      <h3>Verification &amp; Scoring</h3>
      <ul>
        <li><strong>Unscaled feasibility:</strong> Every returned primal vector <code>x</code> is checked against the original unscaled model for row, variable bound, and integrality violations (<code>max viol ≤ ${d.feas_tol || '1e-5'}</code>).</li>
        <li><strong>Objective agreement:</strong> Computed unscaled objective must match official MIPLIB 2017 (<code>miplib2017-v31.solu</code>) / analytical references (or median verified consensus) within <code>${d.obj_rel_tol || '1e-4'}</code> relative error.</li>
        <li><strong>Status accuracy:</strong> Infeasible and unbounded edge cases require exact status agreement.</li>
        <li><strong>Shifted Geometric Mean (SGM):</strong> <code>exp(mean(ln(t_i + 10 ms))) - 10 ms</code>, penalizing timeouts and failed checks at <code>${d.timeout_secs}s</code>.</li>
      </ul>
    </div>

    <div class="method-card">
      <h3>Known Caveats &amp; Browser WASM Notes</h3>
      <ul>
        <li><strong>QP algorithms:</strong> HiGHS defaults to an active-set QP solver (<code>qpm</code>), whereas Clarabel and feasible use interior-point methods (IPM).</li>
        <li><strong>HiGHS WASM (<code>highs-js</code>):</strong> Native HiGHS 1.16.0 supports QPs, but the Emscripten <code>highs-js</code> LP parser does not support CPLEX quadratic <code>[ ... ] / 2</code> blocks and is disabled on QPs in the browser arena.</li>
        <li><strong>Browser serialization:</strong> Rust WASM solvers (<code>feasible</code>, <code>microlp</code>, <code>clarabel</code>) parse in Rust, while <code>highs-js</code> parses exported CPLEX LP text and <code>glpk.js</code> consumes JSON. Use <strong>Sequential mode</strong> (default) for contention-free browser timings.</li>
        <li><strong>Verifier note:</strong> Unscaled residual checks run inside the shared Rust WASM module (<code>wasm/src/lib.rs</code>) via sparse <code>A·x</code> evaluation without invoking solver routines.</li>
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
BENCH_DATA_DIR=/path/to/bench/data LIBRARY_PATH=/opt/homebrew/lib cargo run --release --manifest-path bench/Cargo.toml</pre>
    </div>
  `;
}

// ---------- Problem Explorer & Custom Mode ----------

function renderProblemSelect() {
  const suiteOrder = benchData.suites.filter((s) => s.id !== 'all');
  els.problemSelect.innerHTML = suiteOrder.map((suite) => {
    const items = benchData.problems.filter((p) => p.suite === suite.id);
    if (!items.length) return '';
    const opts = items.map((p) =>
      `<option value="${escapeHtml(p.id)}">[${escapeHtml(p.kind)}] ${escapeHtml(p.name)} (${p.vars.toLocaleString()}v × ${p.constrs.toLocaleString()}r)</option>`
    ).join('');
    return `<optgroup label="${escapeHtml(suite.name)}">${opts}</optgroup>`;
  }).join('');
}

els.problemSelect.addEventListener('change', () => {
  navigate(`#/p/${encodeURIComponent(els.problemSelect.value)}`);
});

function stepProblem(delta) {
  if (!benchData?.problems?.length) return;
  const idx = benchData.problems.findIndex((p) => p.id === (currentProblem?.id || lastViewedProblemId));
  const nextIdx = (Math.max(0, idx) + delta + benchData.problems.length) % benchData.problems.length;
  navigate(`#/p/${encodeURIComponent(benchData.problems[nextIdx].id)}`);
}
els.prevProblemBtn.addEventListener('click', () => stepProblem(-1));
els.nextProblemBtn.addEventListener('click', () => stepProblem(1));

function updateContextToolButtons() {
  const isCustom = !currentProblem;
  const kind = currentProblem && !modelModified ? currentProblem.kind : null;
  const exp = currentProblem && !modelModified ? currentProblem.expected_status : null;

  // Exact LP: only valid for continuous LP models (or custom/edited models where user may enter LP)
  const canExact = isCustom || modelModified || kind === 'LP';
  els.exactBtn.disabled = !canExact;
  els.exactBtn.title = canExact
    ? 'Solve LP in exact rational arithmetic (feasible WASM)'
    : `Exact LP only supports continuous LPs (this problem is ${kind})`;

  // Explain IIS: useful on infeasible models, LPs, or custom/edited models
  const isInfeas = exp === 'infeasible';
  const canIis = isCustom || modelModified || isInfeas || kind === 'LP';
  els.iisBtn.disabled = !canIis;
  els.iisBtn.title = canIis
    ? 'Compute Irreducible Inconsistent Subsystem (feasible WASM)'
    : `IIS explainer targets infeasible models (this ${kind} is feasible/optimal)`;

  // Promote IIS callout on infeasible edge cases
  els.iisCallout.hidden = !isInfeas;
}

async function openProblem(id) {
  const p = benchData.problems.find((x) => x.id === id);
  if (!p) return;
  stopAllWorkers();
  setActiveTab('explorer');
  currentProblem = p;
  lastViewedProblemId = p.id;
  els.problemSelect.value = p.id;
  els.explorerBar.hidden = false;
  els.nativeCard.hidden = false;
  els.explorerGrid.classList.remove('custom-layout');
  els.liveTimeTh.textContent = 'Browser (vs Native)';

  els.problemBadges.innerHTML = `
    <span class="pill pill-kind">${escapeHtml(p.kind)}</span>
    <span class="pill">${escapeHtml(p.sense)}</span>
    ${p.expected_status && p.expected_status !== 'optimal' ? `<span class="pill pill-warn">expected: ${escapeHtml(p.expected_status)}</span>` : ''}
    ${p.integers > 0 ? `<span class="pill">${p.integers.toLocaleString()} int</span>` : ''}
    ${p.quad_nonzeros > 0 ? `<span class="pill">${p.quad_nonzeros.toLocaleString()} qnnz</span>` : ''}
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

  if (loadedProblemId === p.id && !modelModified) {
    updateContextToolButtons();
    return;
  }

  if (p.model_url) {
    els.editor.value = 'Loading model…';
    els.editorNote.textContent = '';
    els.modifiedPill.hidden = true;
    try {
      const r = await fetch(`./${p.model_url}`);
      if (p.model_format === 'mps_gz' || p.model_url.endsWith('.gz')) {
        const bytes = new Uint8Array(await r.arrayBuffer());
        const { result } = await callRustHelper('decompress_gz', bytes);
        if (!result.ok) throw new Error(result.error);
        loadedProblemId = p.id;
        setEditorModel(result.text, 'auto', { asOriginal: true, modified: false });
      } else {
        loadedProblemId = p.id;
        setEditorModel(await r.text(), 'lp', { asOriginal: true, modified: false });
      }
    } catch (err) {
      loadedProblemId = null;
      showAlert(`Failed to load ${p.model_url}: ${err}`);
      setEditorModel(`\\ Failed to load ${p.model_url}`, 'auto', { asOriginal: true, modified: false });
    }
  }
}

function openCustomMode(overrideText) {
  stopAllWorkers();
  setActiveTab('custom');
  currentProblem = null;
  loadedProblemId = null;
  modelModified = false;
  els.modifiedPill.hidden = true;
  els.explorerBar.hidden = true;
  els.nativeCard.hidden = true;
  els.explorerGrid.classList.add('custom-layout');
  els.liveTimeTh.textContent = 'Browser Time';

  els.problemDescCard.innerHTML = `
    <div>
      <h3>Custom Model Arena</h3>
      <p>Edit or drag-and-drop any CPLEX LP or MPS file (<code>.lp</code>, <code>.mps</code>, <code>.gz</code>) on the left and run up to 5 WebAssembly solvers live on the right.</p>
    </div>
  `;

  if (overrideText !== null && overrideText !== undefined) {
    customModelText = overrideText;
  }
  renderWasmCheckboxes(null);
  resetLiveTable();
  setEditorModel(customModelText, 'auto', { asOriginal: false, modified: false });
  originalModelText = CUSTOM_STARTER_MODEL;
}

// Unified sorted Native Results table with inline labelled log-scale bars
function renderNativeComparison(p) {
  const timeoutMs = benchData.timeout_secs * 1000;
  let bestT = Infinity;
  for (const s of benchData.solvers) {
    const r = p.results[s.id];
    if (isResultVerified(r) && r.time_ms < bestT) bestT = r.time_ms;
  }

  const ordered = benchData.solvers
    .map((s) => ({ s, r: p.results[s.id] }))
    .sort((a, b) => solverSortValue(a.r, timeoutMs) - solverSortValue(b.r, timeoutMs));

  const minLog = Math.log10(0.01);
  const maxLog = Math.log10(timeoutMs);

  els.nativeBody.innerHTML = ordered.map(({ s, r }) => {
    if (!r || r.status === 'unsupported') {
      return `<tr>
        <td>${escapeHtml(s.name)}</td>
        <td class="cell-na">unsupported</td>
        <td class="num cell-na">—</td>
        <td class="cell-na">—</td>
        <td class="num cell-na">—</td>
        <td class="num cell-na">—</td>
        <td class="cell-na">—</td>
      </tr>`;
    }

    const ok = isResultVerified(r);
    const msForBar = ok ? Math.max(0.01, r.time_ms) : timeoutMs;
    const pct = Math.max(3, Math.min(100, ((Math.log10(msForBar) - minLog) / (maxLog - minLog)) * 100));
    let barCls = '';
    if (ok && Math.abs(r.time_ms - bestT) < 1e-6) barCls = 'best';
    else if (r.status === 'timeout') barCls = 'timeout';
    else if (!ok) barCls = 'err';

    let checkBadge;
    if (r.status === 'timeout') checkBadge = '<span class="pill pill-warn">timeout</span>';
    else if (ok) checkBadge = '<span class="pill pill-ok">✓ pass</span>';
    else checkBadge = `<span class="pill pill-err">${r.status === 'error' ? 'solve err' : '✗ fail'}</span>`;

    const maxV = maxViolationOf(r);
    const ratio = ok && bestT >= 0 ? (r.time_ms + 0.05) / (bestT + 0.05) : null;
    const timeDisplay = r.status === 'timeout'
      ? `&gt;${benchData.timeout_secs}s`
      : r.time_ms != null
        ? `${fmtMs(r.time_ms)}${ok && ratio && ratio > 1.05 ? ` <span class="native-sub">${fmtRatio(ratio)}</span>` : ''}`
        : '—';

    return `
      <tr>
        <td><strong>${escapeHtml(s.name)}</strong> ${s.wasm ? '<span class="pill pill-wasm">WASM</span>' : '<span class="pill">Native</span>'}</td>
        <td class="mono">${escapeHtml(r.status)}</td>
        <td class="num">${timeDisplay}</td>
        <td>
          <div class="inline-bar-wrap">
            <div class="inline-bar-track" aria-hidden="true"><div class="inline-bar-fill ${barCls}" style="width:${pct.toFixed(1)}%"></div></div>
          </div>
        </td>
        <td class="num">${fmtObj(r.objective)}</td>
        <td class="num">${fmtViol(maxV)}</td>
        <td>${checkBadge}</td>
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
        ? 'highs-js WASM LP parser does not support QP blocks (native HiGHS supports QP)'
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
  stopElapsedTimer();
  liveResults.clear();
  inspectedResult = null;
  inspectorShowAll = false;
  els.inspectorBox.hidden = true;
  els.liveBody.innerHTML = '<tr><td colspan="7" class="empty-cell">Click <strong>Run Selected in Browser</strong> to run WASM solvers directly on your CPU.</td></tr>';
}

function startElapsedTimer() {
  stopElapsedTimer();
  timerInterval = setInterval(() => {
    let anyRunning = false;
    for (const r of liveResults.values()) {
      if (r.running) { anyRunning = true; break; }
    }
    if (!anyRunning) {
      stopElapsedTimer();
      return;
    }
    renderLiveTable();
  }, 120);
}

function stopElapsedTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function stopAllWorkers() {
  runCancelled = true;
  stopElapsedTimer();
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
  updateContextToolButtons();
}

els.stopRaceBtn.addEventListener('click', () => {
  stopAllWorkers();
  els.wasmStatusPill.textContent = 'cancelled';
});

function isLiveVerified(r) {
  if (!r || !r.ok) return false;
  const checkRef = Boolean(currentProblem && !modelModified);
  const exp = checkRef ? (currentProblem.expected_status || 'optimal') : null;
  if (exp === 'infeasible' || exp === 'unbounded') {
    return r.status === exp;
  }
  if (r.status !== 'optimal' || !r.verification?.pass) return false;
  if (checkRef && currentProblem.reference_obj != null && r.objective != null) {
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

  const showNative = Boolean(currentProblem && !modelModified);
  const now = performance.now();
  const rows = [];

  for (const s of WASM_SOLVERS) {
    const r = liveResults.get(s.id);
    if (!r) continue;
    if (r.queued) {
      rows.push(`<tr><td><strong>${escapeHtml(s.label)}</strong></td><td colspan="6" class="muted">Queued (sequential)…</td></tr>`);
      continue;
    }
    if (r.running) {
      const secs = ((now - (r.startedAt || now)) / 1000).toFixed(1);
      rows.push(`<tr><td><strong>${escapeHtml(s.label)}</strong></td><td colspan="6" class="muted">Running in Web Worker… <span class="mono">${secs}s</span></td></tr>`);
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
    const checkRef = Boolean(currentProblem && !modelModified);
    if (checkRef && (currentProblem.expected_status === 'infeasible' || currentProblem.expected_status === 'unbounded')) {
      verBadge = verified
        ? '<span class="pill pill-ok">✓ status</span>'
        : '<span class="pill pill-err">✗ status</span>';
    } else if (v) {
      verBadge = verified
        ? '<span class="pill pill-ok">✓ pass</span>'
        : '<span class="pill pill-err">✗ fail</span>';
    } else if (r.status === 'infeasible' || r.status === 'unbounded') {
      verBadge = `<span class="pill">${escapeHtml(r.status)}</span>`;
    }

    // Native vs Browser timing comparison when on an unmodified benchmark problem
    let nativeSub = '';
    if (showNative) {
      const nr = currentProblem.results[s.id];
      if (nr && isResultVerified(nr) && nr.time_ms > 0) {
        const ratio = r.elapsed_ms / Math.max(nr.time_ms, 0.01);
        nativeSub = `<span class="native-sub">native ${fmtMs(nr.time_ms)} (${fmtRatio(ratio)})</span>`;
      }
    }

    const isBest = verified && Math.abs(r.elapsed_ms - bestT) < 1e-6;
    rows.push(`
      <tr>
        <td><strong>${escapeHtml(s.label)}</strong></td>
        <td class="mono">${escapeHtml(r.status)}</td>
        <td class="num ${isBest ? 'cell-best' : ''}">${fmtMs(r.elapsed_ms)}${nativeSub}</td>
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
  inspectorShowAll = false;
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

  const limit = inspectorShowAll ? filtered.length : Math.min(filtered.length, INSPECTOR_PAGE);
  const head = isExact
    ? '<tr><th>Variable</th><th class="num">Exact</th><th class="num">Float</th></tr>'
    : '<tr><th>Variable</th><th class="num">Value</th><th>Type</th><th class="num">Reduced Cost</th></tr>';
  const body = filtered.slice(0, limit).map((v) => isExact
    ? `<tr><td class="mono">${escapeHtml(v.name)}</td><td class="num">${escapeHtml(v.value_exact)}</td><td class="num">${fmtObj(v.value)}</td></tr>`
    : `<tr><td class="mono">${escapeHtml(v.name)}</td><td class="num">${fmtObj(v.value)}</td><td><span class="cap-tag">${escapeHtml(v.kind)}</span></td><td class="num">${fmtObj(v.reduced_cost)}</td></tr>`
  ).join('');

  const capBar = filtered.length > limit
    ? `<div class="inspector-cap-bar">
         <span>Showing ${limit.toLocaleString()} of ${filtered.length.toLocaleString()} matching variables</span>
         <button id="inspector-show-all" class="btn btn-ghost btn-sm">Show all (${filtered.length.toLocaleString()})</button>
       </div>`
    : `<div class="inspector-cap-bar"><span>Showing all ${filtered.length.toLocaleString()} matching variables</span></div>`;

  els.inspectorContent.innerHTML = `<table><thead>${head}</thead><tbody>${body}</tbody></table>${capBar}`;
  const allBtn = document.getElementById('inspector-show-all');
  if (allBtn) {
    allBtn.addEventListener('click', () => {
      inspectorShowAll = true;
      renderInspectorBody();
    });
  }
}

els.varFilter.addEventListener('input', renderInspectorBody);
els.showZeros.addEventListener('change', renderInspectorBody);

// ---------- WASM Workers ----------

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

function runHighsSolver(parsed, modelText, format) {
  if (parsed.info?.has_quadratic) {
    return Promise.resolve({ ok: false, error: 'highs-js WASM LP parser does not support QP blocks (native HiGHS supports QP)', elapsed_ms: 0 });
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
  if (id === 'highs') return runHighsSolver(parsed, modelText, format);
  if (id === 'glpk') return runGlpkSolver(parsed, modelText, format);
  return { ok: false, error: `unknown solver ${id}`, elapsed_ms: 0 };
}

async function runRace() {
  hideAlert();
  stopAllWorkers();
  runCancelled = false;
  const modelText = getActiveModelText();
  const format = els.formatSelect.value;
  const selected = [...els.solverChecks.querySelectorAll('input:checked:not(:disabled)')].map((i) => i.value);
  if (selected.length === 0) {
    showAlert('Select at least one WASM solver to run.');
    return;
  }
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
  const now = performance.now();
  for (const id of selected) {
    liveResults.set(id, parallel ? { running: true, startedAt: now } : { queued: true });
  }
  renderLiveTable();
  startElapsedTimer();

  if (parallel) {
    els.wasmStatusPill.textContent = `racing ${selected.length} WASM solvers…`;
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
      liveResults.set(id, { running: true, startedAt: performance.now() });
      renderLiveTable();
      els.wasmStatusPill.textContent = `running ${id} (${i + 1}/${selected.length})…`;
      const r = await runSingleWasm(id, parsed, modelText, format);
      if (runCancelled) break;
      liveResults.set(id, r);
      renderLiveTable();
    }
    if (!runCancelled) els.wasmStatusPill.textContent = 'complete (sequential)';
  }

  stopElapsedTimer();
  els.stopRaceBtn.hidden = true;
  els.raceBtn.disabled = false;
  activeWorkers = [];
  updateContextToolButtons();
}

els.raceBtn.addEventListener('click', runRace);

async function runExact() {
  hideAlert();
  els.wasmStatusPill.textContent = 'exact rational LP…';
  const { result, elapsed_ms } = await callRustHelper('dispatch', { action: 'exact', model: getActiveModelText(), format: els.formatSelect.value });
  els.wasmStatusPill.textContent = result.ok ? `exact (${fmtMs(elapsed_ms)})` : 'exact error';
  if (!result.ok) {
    showAlert(`Exact LP: ${result.error}`);
    return;
  }
  liveResults.set('feasible (exact)', { ...result, elapsed_ms });
  inspectSolver('feasible (exact)');
}

async function runIis() {
  hideAlert();
  els.wasmStatusPill.textContent = 'computing IIS…';
  const { result, elapsed_ms } = await callRustHelper('dispatch', { action: 'iis', model: getActiveModelText(), format: els.formatSelect.value });
  els.wasmStatusPill.textContent = result.ok ? `IIS (${fmtMs(elapsed_ms)})` : 'IIS error';
  if (!result.ok) {
    showAlert(`IIS: ${result.error}`);
    return;
  }
  inspectedResult = { id: 'feasible IIS', status: result.infeasible ? 'infeasible' : 'feasible', iisMembers: result.members };
  els.inspectorBox.hidden = false;
  els.inspectorTitle.textContent = result.infeasible
    ? `IIS: ${result.members.length} conflicting members (${result.minimal ? 'proven minimal' : 'not minimal'})`
    : 'IIS: Model is feasible';
  renderInspectorBody();
}

els.exactBtn.addEventListener('click', runExact);
els.iisBtn.addEventListener('click', runIis);
els.iisCalloutBtn.addEventListener('click', runIis);

// ---------- File Upload, Drag & Drop, Reset, Share ----------

async function loadUploadedFile(file) {
  hideAlert();
  if (!file) return;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const isGz = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
    let text;
    if (isGz) {
      const { result } = await callRustHelper('decompress_gz', bytes);
      if (!result.ok) {
        showAlert(`Gzip error: ${result.error}`);
        return;
      }
      text = result.text;
    } else {
      text = new TextDecoder().decode(bytes);
    }
    if (currentProblem) {
      setEditorModel(text, 'auto', { asOriginal: false, modified: true });
    } else {
      customModelText = text;
      setEditorModel(text, 'auto', { asOriginal: false, modified: false });
    }
  } catch (err) {
    showAlert(`Could not read file: ${err}`);
  }
}

els.fileUpload.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  await loadUploadedFile(file);
  e.target.value = '';
});

// Keyboard Enter/Space on upload label
document.querySelector('label[for="file-upload"]')?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault();
    els.fileUpload.click();
  }
});

// Drag and drop on #editor-drop
els.editorDrop.addEventListener('dragover', (ev) => {
  ev.preventDefault();
  els.editorDrop.classList.add('dragover');
});
els.editorDrop.addEventListener('dragleave', (ev) => {
  if (!els.editorDrop.contains(ev.relatedTarget)) {
    els.editorDrop.classList.remove('dragover');
  }
});
els.editorDrop.addEventListener('drop', async (ev) => {
  ev.preventDefault();
  els.editorDrop.classList.remove('dragover');
  const file = ev.dataTransfer?.files?.[0];
  if (file) await loadUploadedFile(file);
});

els.resetModelBtn.addEventListener('click', () => {
  hideAlert();
  if (currentProblem) {
    setEditorModel(originalModelText, currentProblem.model_format === 'mps_gz' ? 'auto' : 'lp', { asOriginal: true, modified: false });
  } else {
    customModelText = CUSTOM_STARTER_MODEL;
    setEditorModel(CUSTOM_STARTER_MODEL, 'auto', { asOriginal: true, modified: false });
  }
});

els.shareModelBtn.addEventListener('click', async () => {
  hideAlert();
  let url;
  if (currentProblem && !modelModified) {
    // Clean short link for unmodified benchmark problems
    const hash = `#/p/${encodeURIComponent(currentProblem.id)}`;
    url = `${window.location.origin}${window.location.pathname}${hash}`;
    window.history.replaceState(null, '', hash);
  } else {
    const text = getActiveModelText();
    if (text.length > 64_000) {
      showAlert('Model exceeds 64 KB — link sharing is limited to compact models.');
      return;
    }
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const hash = `#/m/${b64}`;
    url = `${window.location.origin}${window.location.pathname}${hash}`;
    window.history.replaceState(null, '', hash);
  }
  try { await navigator.clipboard.writeText(url); } catch (_) {}
  const orig = els.shareModelBtn.textContent;
  els.shareModelBtn.textContent = 'Copied!';
  setTimeout(() => { els.shareModelBtn.textContent = orig; }, 1400);
});

init();
