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

const CUSTOM_STARTER_MODEL = `\\ Replace this with your own CPLEX LP or MPS model.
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
  navTabs: document.querySelectorAll('.nav-tab'),
  views: document.querySelectorAll('.view'),
  themeToggle: document.getElementById('theme-toggle'),
  configStrip: document.getElementById('config-strip'),
  suitePills: document.getElementById('suite-pills'),
  runtimePills: document.querySelectorAll('[data-runtime]'),
  rtWasm: document.getElementById('rt-wasm'),
  rtNative: document.getElementById('rt-native'),
  lbTable: document.getElementById('leaderboard-table'),
  laneKey: document.getElementById('lane-key'),
  tallyTable: document.getElementById('tally-table'),
  tallyHead: document.getElementById('tally-head'),
  tallyBody: document.getElementById('tally-body'),
  matrixSpeedKey: document.getElementById('matrix-speed-key'),
  lbTitle: document.getElementById('lb-title'),
  lbSubtitle: document.getElementById('lb-subtitle'),
  lbBody: document.getElementById('leaderboard-body'),
  laneAxis: document.getElementById('lane-axis'),
  laneTip: document.getElementById('lane-tip'),
  keyOut: document.getElementById('key-out'),
  keyFail: document.getElementById('key-fail'),
  matrixStatusKey: document.getElementById('matrix-status-key'),
  matrixHead: document.getElementById('matrix-head'),
  matrixBody: document.getElementById('matrix-body'),
  explorerBar: document.getElementById('explorer-bar'),
  prevProblemBtn: document.getElementById('prev-problem-btn'),
  nextProblemBtn: document.getElementById('next-problem-btn'),
  problemSelect: document.getElementById('problem-select'),
  inlineAlert: document.getElementById('inline-alert'),
  inlineAlertText: document.getElementById('inline-alert-text'),
  inlineAlertClose: document.getElementById('inline-alert-close'),
  problemDescCard: document.getElementById('problem-desc-card'),
  explorerGrid: document.getElementById('explorer-grid'),
  nativeCard: document.getElementById('native-card'),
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
  inspectorTools: document.getElementById('inspector-tools'),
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

// 0.0001 -> "1e-4"
function fmtTol(v, fallback) {
  return Number.isFinite(v) ? v.toExponential() : fallback;
}

function fmtDate(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

function fmtSize(chars) {
  return chars >= 1024 * 1024 ? `${(chars / 1024 / 1024).toFixed(1)} MB` : `${Math.round(chars / 1024)} KB`;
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
      + `\n\\ Only the first 250 KB is shown. The solvers get the whole ${fmtSize(text.length)} model.`;
    els.editorNote.textContent = `First 250 KB of ${fmtSize(text.length)}`;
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
  const before = activeView;
  applyRoute();
  if (activeView !== before) window.scrollTo(0, 0);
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
      showAlert('This link does not contain a readable model.');
    }
    return;
  }
  if (raw.startsWith('#/p/') || raw.startsWith('#p=')) {
    const id = decodeURIComponent(raw.startsWith('#/p/') ? raw.slice(4) : raw.slice(3));
    if (benchData.problems.some((p) => p.id === id)) {
      await openProblem(id);
      return;
    }
    await openProblem(benchData.problems[0].id);
    showAlert(`There is no problem called "${id}". Showing ${benchData.problems[0].name}.`);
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

  els.rtWasm.textContent = `Browser (${wasmCount})`;
  els.rtNative.textContent = `Native only (${nativeOnlyCount})`;
  els.nativeScaleTh.textContent = `0.01 ms to ${benchData.timeout_secs} s`;

  els.configStrip.innerHTML = `
    <span>Measured ${escapeHtml(fmtDate(benchData.generated_at))} on ${escapeHtml(benchData.hardware)}. ${benchData.threads || 1} thread, ${benchData.timeout_secs} s limit, MIP gap ${fmtTol(benchData.mip_rel_gap, '1e-4')}, feasibility tolerance ${fmtTol(benchData.feas_tol, '1e-5')}.</span>
    <a href="#/methodology">Methodology</a>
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

// "LP (Netlib & Kennington)" -> { short: "LP", source: "Netlib & Kennington" }
function splitSuiteName(suite) {
  const m = /^(.*?)\s*\((.*)\)$/.exec(suite.name);
  if (suite.id === 'all' || suite.id === 'edge') return { short: suite.id === 'all' ? 'All problems' : 'Edge cases', source: '' };
  return m ? { short: m[1], source: m[2] } : { short: suite.name, source: '' };
}

function renderSuitePills() {
  els.suitePills.innerHTML = '';
  for (const s of benchData.suites) {
    const count = s.id === 'all'
      ? benchData.problems.length
      : benchData.problems.filter((p) => p.suite === s.id).length;
    const { short, source } = splitSuiteName(s);
    const btn = document.createElement('button');
    btn.className = `suite-tab${s.id === activeSuite ? ' active' : ''}`;
    btn.setAttribute('aria-pressed', s.id === activeSuite ? 'true' : 'false');
    btn.innerHTML = `<strong>${escapeHtml(short)}</strong><span>${count} problems${source ? `, ${escapeHtml(source)}` : ''}</span>`;
    btn.addEventListener('click', () => {
      matrixSort = { key: null, dir: 'asc' };
      navigate(suiteHash(s.id, activeRuntime));
    });
    els.suitePills.appendChild(btn);
  }
  // Keep the chosen suite in view where the tabs scroll sideways
  const current = els.suitePills.querySelector('.active');
  if (current) els.suitePills.scrollLeft = current.offsetLeft - els.suitePills.offsetLeft - 12;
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

// Every solver that shares the lowest verified time on a problem
function fastestSolvers(p, solvers) {
  const ok = solvers.filter((s) => isResultVerified(p.results[s.id]));
  const best = Math.min(...ok.map((s) => p.results[s.id].time_ms));
  return new Set(ok.filter((s) => p.results[s.id].time_ms === best).map((s) => s.id));
}

function rankSolvers(problems, solvers, winners = new Map()) {
  const timeoutMs = benchData.timeout_secs * 1000;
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
        if (winners.get(p.id)?.has(s.id)) wins++;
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
  return rows;
}

function countVerified(problems, solver) {
  const tried = problems.filter((p) => p.results[solver.id] && p.results[solver.id].status !== 'unsupported');
  return { tried, missed: tried.filter((p) => !isResultVerified(p.results[solver.id])) };
}

// All problems and edge cases are counted, not ranked. Solvers are listed by name.
function renderTally(problems, solvers) {
  const sorted = [...solvers].sort((a, b) => a.name.localeCompare(b.name));
  const nameCell = (s) => `
    <td class="l-name">
      <a class="solver-link" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.name)}</a>
      <span class="lane-sub">${escapeHtml(s.version)}, ${escapeHtml(s.lang)}${s.wasm ? '' : ', native only'}</span>
    </td>`;

  if (activeSuite === 'edge') {
    els.lbTitle.textContent = 'Edge cases';
    els.lbSubtitle.textContent = 'Each solver passes or fails. They are not ranked, because almost every case takes only a few milliseconds or less.';
    els.tallyHead.innerHTML = '<tr><th class="l-name">Solver</th><th class="num">Passed</th><th class="t-missed">Failed</th></tr>';
    els.tallyBody.innerHTML = sorted.map((s) => {
      const { tried, missed } = countVerified(problems, s);
      return `<tr>${nameCell(s)}<td class="num"><strong>${tried.length - missed.length}</strong>/${tried.length}</td><td class="t-missed">${missed.map((p) => escapeHtml(p.name)).join(', ')}</td></tr>`;
    }).join('');
    return;
  }

  const suites = benchData.suites.filter((s) => s.id !== 'all');
  els.lbTitle.textContent = 'Verified results by problem type';
  els.lbSubtitle.textContent = 'There is no overall ranking, because some solvers do not support MIP or QP. A dash means the solver was not run on that type.';
  els.tallyHead.innerHTML = `<tr><th class="l-name">Solver</th>${suites.map((s) => `<th class="num">${escapeHtml(splitSuiteName(s).short)}</th>`).join('')}</tr>`;
  els.tallyBody.innerHTML = sorted.map((s) => `<tr>${nameCell(s)}${suites.map((suite) => {
    const { tried, missed } = countVerified(problems.filter((p) => p.suite === suite.id), s);
    return `<td class="num">${tried.length ? `<strong>${tried.length - missed.length}</strong>/${tried.length}` : '—'}</td>`;
  }).join('')}</tr>`).join('');
}

function renderLeaderboard() {
  const problems = filteredProblems();
  const solvers = filteredSolvers(problems);
  const timeoutMs = benchData.timeout_secs * 1000;
  const ranked = activeSuite !== 'all' && activeSuite !== 'edge';

  els.lbTable.hidden = !ranked;
  els.laneKey.hidden = !ranked;
  els.tallyTable.hidden = ranked;
  if (!ranked) {
    els.lbBody.innerHTML = '';
    renderTally(problems, solvers);
    return;
  }

  const winners = new Map(problems.map((p) => [p.id, fastestSolvers(p, solvers)]));
  const rows = rankSolvers(problems, solvers, winners);

  const bestSgm = rows.reduce((m, r) => (r.sgm != null && r.sgm < m ? r.sgm : m), Infinity);

  renderHeadline(rows, problems, solvers);
  els.keyOut.hidden = !rows.some((r) => r.timeouts);
  els.keyFail.hidden = !rows.some((r) => r.failed);
  els.laneAxis.innerHTML = LANE_TICKS
    .map(([ms, label]) => `<span style="left:${lanePos(ms).toFixed(2)}%">${label}</span>`)
    .join('');

  const grid = LANE_TICKS.map(([ms]) => `<i class="tick" style="left:${lanePos(ms).toFixed(2)}%"></i>`).join('');

  els.lbBody.innerHTML = rows.map((r, idx) => {
    const s = r.solver;
    const dots = problems.map((p) => {
      const res = p.results[s.id];
      if (!res || res.status === 'unsupported') return '';
      const ok = isResultVerified(res);
      const timedOut = res.status === 'timeout';
      const cls = ok ? (winners.get(p.id)?.has(s.id) ? 'dot-best' : '') : timedOut ? 'dot-out' : 'dot-fail';
      const label = ok ? fmtMs(res.time_ms) : timedOut ? `over ${benchData.timeout_secs} s` : 'error or wrong result';
      return `<a class="dot ${cls}" href="#/p/${encodeURIComponent(p.id)}" tabindex="-1" data-pid="${escapeHtml(p.id)}" data-tip="${escapeHtml(`${p.name}: ${label}`)}" style="left:${lanePos(ok ? res.time_ms : timeoutMs).toFixed(2)}%"></a>`;
    }).join('');

    const breakdown = [
      `${r.verified} verified`,
      r.timeouts ? `${r.timeouts} timed out` : null,
      r.failed ? `${r.failed} failed` : null,
    ].filter(Boolean).join(', ');
    const missed = [
      r.timeouts ? `${r.timeouts} timed out` : null,
      r.failed ? `${r.failed} failed` : null,
    ].filter(Boolean).join(', ');

    const isFastest = r.sgm != null && Math.abs(r.sgm - bestSgm) < 1e-6;
    const ratio = r.sgm != null && Number.isFinite(bestSgm) ? (r.sgm + 10) / (bestSgm + 10) : null;

    return `
      <tr class="${idx === 0 ? 'lead' : ''}">
        <td class="l-rank">${idx + 1}</td>
        <td class="l-name">
          <a class="solver-link" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.name)}</a>
          <span class="lane-sub">${escapeHtml(s.version)}, ${escapeHtml(s.lang)}${s.wasm ? '' : ', native only'}</span>
        </td>
        <td class="l-solved num" aria-label="${escapeHtml(breakdown)}"><strong>${r.verified}</strong>/${r.applicable}${missed ? `<span class="lane-sub">${missed}</span>` : ''}</td>
        <td class="l-plot"><div class="lane" aria-hidden="true">${grid}${r.sgm != null ? `<i class="mean" style="left:${lanePos(r.sgm).toFixed(2)}%"></i>` : ''}${dots}</div></td>
        <td class="l-sgm num"><strong>${fmtMs(r.sgm)}</strong><span class="lane-sub">${ratio != null && !isFastest ? fmtRatio(ratio) : ''}</span></td>
        <td class="l-wins num">${r.wins}</td>
      </tr>
    `;
  }).join('');
}

// Lanes share one log time axis. The right edge is the time limit.
const LANE_TICKS = [[0.01, '0.01 ms'], [0.1, '0.1'], [1, '1 ms'], [10, '10'], [100, '100 ms'], [1000, '1 s'], [10000, '10 s']];

function lanePos(ms) {
  const min = Math.log10(0.01);
  const max = Math.log10(benchData.timeout_secs * 1000);
  const t = (Math.log10(Math.max(0.01, ms || 0)) - min) / (max - min);
  return Math.max(0, Math.min(1, t)) * 100;
}

// Problems whose removal would put a different solver first
function decidingProblems(problems, solvers, leadId) {
  if (problems.length < 2) return [];
  return problems
    .map((p) => ({ problem: p, leader: rankSolvers(problems.filter((q) => q !== p), solvers)[0].solver }))
    .filter((d) => d.leader.id !== leadId);
}

function renderHeadline(rows, problems, solvers) {
  const lead = rows[0];
  if (!lead) {
    els.lbTitle.textContent = 'No solvers to show';
    els.lbSubtitle.textContent = 'No solver in this group was run on these problems.';
    return;
  }
  const suite = benchData.suites.find((s) => s.id === activeSuite);
  const names = { lp: 'linear programs', miplib: 'mixed-integer programs', qp: 'quadratic programs' };
  const pool = activeRuntime === 'wasm' ? ' among browser solvers' : activeRuntime === 'native' ? ' among native-only solvers' : '';
  const deciding = decidingProblems(problems, solvers, lead.solver.id);
  els.lbTitle.textContent = `${lead.solver.name} ${deciding.length ? 'narrowly leads' : 'leads'} on ${names[activeSuite] || splitSuiteName(suite).short}${pool}`;

  const second = rows[1];
  const text = [`${lead.verified} of ${lead.applicable} problems solved and verified, with a mean time of ${fmtMs(lead.sgm)}.`];
  if (second) text.push(`${second.solver.name} is next with ${second.verified} of ${second.applicable} in ${fmtMs(second.sgm)}.`);
  if (deciding.length === 1) {
    text.push(`Without ${deciding[0].problem.name}, ${deciding[0].leader.name} would be first.`);
  } else if (deciding.length) {
    text.push(`Removing any one of ${deciding.length} problems would change who is first.`);
  }
  text.push(`Ties go to the lower mean, which counts a miss as ${benchData.timeout_secs} s.`);
  els.lbSubtitle.textContent = text.join(' ');
}

// Pointing at a dot names the problem and marks it in every lane
function clearLaneFocus() {
  els.laneTip.hidden = true;
  els.lbBody.classList.remove('focusing');
  els.lbBody.querySelectorAll('.dot.same').forEach((d) => d.classList.remove('same'));
}
els.lbBody.addEventListener('pointerover', (ev) => {
  const dot = ev.target.closest?.('.dot');
  clearLaneFocus();
  if (!dot) return;
  els.lbBody.classList.add('focusing');
  els.lbBody.querySelectorAll('.dot').forEach((d) => d.classList.toggle('same', d.dataset.pid === dot.dataset.pid));
  els.laneTip.textContent = dot.dataset.tip;
  els.laneTip.hidden = false;
  const box = dot.getBoundingClientRect();
  const half = els.laneTip.offsetWidth / 2;
  const x = Math.max(half + 8, Math.min(document.documentElement.clientWidth - half - 8, box.left + box.width / 2));
  els.laneTip.style.left = `${x}px`;
  els.laneTip.style.top = `${box.top - 8}px`;
});
els.lbBody.addEventListener('pointerleave', clearLaneFocus);
window.addEventListener('scroll', clearLaneFocus, { passive: true });
els.lbBody.addEventListener('click', (ev) => {
  const dot = ev.target.closest?.('.dot');
  if (!dot || ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
  ev.preventDefault();
  clearLaneFocus();
  navigate(dot.getAttribute('href'));
});

function solverSortValue(r, timeoutMs, suite) {
  if (!r || r.status === 'unsupported') return timeoutMs * 4;
  if (isResultVerified(r)) return suite === 'edge' ? 0 : r.time_ms;
  if (r.status === 'timeout') return timeoutMs * 2;
  return timeoutMs * 3;
}

function renderMatrix() {
  const baseProblems = filteredProblems();
  els.matrixStatusKey.hidden = activeSuite !== 'all';
  els.matrixSpeedKey.hidden = activeSuite === 'edge';
  const solvers = filteredSolvers(baseProblems);
  const timeoutMs = benchData.timeout_secs * 1000;

  // Apply column sort if active
  const problems = [...baseProblems];
  if (matrixSort.key) {
    const dir = matrixSort.dir === 'asc' ? 1 : -1;
    problems.sort((a, b) => {
      if (matrixSort.key === 'name') return dir * a.name.localeCompare(b.name);
      if (matrixSort.key === 'size') return dir * (a.nonzeros - b.nonzeros);
      const va = solverSortValue(a.results[matrixSort.key], timeoutMs, a.suite);
      const vb = solverSortValue(b.results[matrixSort.key], timeoutMs, b.suite);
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
      ${sortTh('size', 'Vars × rows', true)}
      ${solvers.map((s) => sortTh(s.id, `${escapeHtml(s.name)}`, true)).join('')}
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
        return `<td class="num cell-err" aria-label="${msg}">error</td>`;
      }
      if (!r.correct) {
        const exp = p.expected_status || 'optimal';
        const reason = r.status !== exp ? `got ${r.status}` : 'wrong result';
        return `<td class="num cell-err" aria-label="Failed verification (${escapeHtml(reason)})">${escapeHtml(reason)}</td>`;
      }
      if (p.suite === 'edge') return '<td class="num">pass</td>';
      const ratio = (r.time_ms + 0.5) / (bestT + 0.5);
      let cls = '';
      if (Math.abs(r.time_ms - bestT) < 1e-6) cls = 'cell-best';
      else if (ratio <= 1.5) cls = 'cell-h2';
      else if (ratio <= 3.0) cls = 'cell-h3';
      else cls = 'cell-h4';
      return `<td class="num ${cls}">${fmtMs(r.time_ms)}</td>`;
    }).join('');

    const expTag = p.expected_status && p.expected_status !== 'optimal'
      ? ` <span class="tag">${escapeHtml(p.expected_status)}</span>`
      : '';

    return `
      <tr class="clickable" tabindex="0" data-pid="${escapeHtml(p.id)}">
        <td><strong>${escapeHtml(p.name)}</strong>${expTag}</td>
        <td>${escapeHtml(p.kind)}</td>
        <td class="num muted">${p.vars.toLocaleString()} × ${p.constrs.toLocaleString()}</td>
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
      <td>${s.wasm ? 'Browser and native' : 'Native only'}</td>
      <td>${s.supports.map(escapeHtml).join(', ')}</td>
      <td style="white-space:normal">${escapeHtml(s.algo_note || '')}</td>
    </tr>
  `).join('');

  const facts = [
    ['Machine', escapeHtml(d.hardware)],
    ['Compiler', escapeHtml((d.compiler || 'rustc release').replace(' · ', ', '))],
    ['Threads', `${d.threads || 1} per solver, one solver at a time`],
    ['Time limit', `${d.timeout_secs} s per solve, enforced by the solver and by a watchdog process`],
    ['MIP gap', `${fmtTol(d.mip_rel_gap, '1e-4')} relative, for feasible, HiGHS, SCIP, CBC and GLPK`],
    ['Timing', 'Wall clock around the solve call. Building the model and reading the file are not counted, except that the CBC time includes copying the model in and the Clarabel time includes its setup. Solves of 250 ms or less are the median of three runs. Longer solves are run once, with one random seed.'],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');

  els.methodologyContent.innerHTML = `
    <section>
      <h2>Disclosure</h2>
      <div class="prose">
        <p>solver-arena is written and maintained by the author of <a href="https://github.com/cgaray/feasible" target="_blank" rel="noopener">feasible</a>, which is ranked here. The benchmark code, model files and checker are in <a href="https://github.com/cgaray/solver-arena" target="_blank" rel="noopener">the repository</a>.</p>
        <p>All 32 LP, MIP and QP problems are also in feasible's own benchmark list. 27 of them, including 12 of the 14 MIPs, are in the sets that feasible is tuned on.</p>
        <p>The LP, MIP and QP problems come from Netlib, Kennington, MIPLIB 2017 and Maros–Mészáros. The edge cases are small models that test infeasible, unbounded and badly scaled input.</p>
      </div>
    </section>

    <section>
      <h2>Native runs</h2>
      <dl class="facts">${facts}</dl>
    </section>

    <section>
      <h2>Checking a result</h2>
      <div class="prose">
        <p>The solution is put back into the original, unscaled model. No row, bound or integrality condition may be violated by more than ${fmtTol(d.feas_tol, '1e-5')}.</p>
        <p>The objective must be within ${fmtTol(d.obj_rel_tol, '1e-4')} (relative) of the reference. References are the MIPLIB 2017 values in <code>miplib2017-v31.solu</code>, an analytical answer, or the median of the verified results.</p>
        <p>For an infeasible or unbounded model, the solver has to report that status.</p>
      </div>
    </section>

    <section>
      <h2>Ranking</h2>
      <div class="prose">
        <p>Solvers are ordered by the number of verified results, then by shifted geometric mean time: <code>exp(mean(ln(t + 10 ms))) - 10 ms</code>. A timeout, error or wrong result counts as ${d.timeout_secs} s.</p>
        <p>LP, MIP and QP are ranked separately and there is no overall ranking. Edge cases are pass or fail. When solvers share the lowest recorded time on a problem, each is counted as fastest.</p>
      </div>
    </section>

    <section>
      <h2>Known differences</h2>
      <div class="prose">
        <p>All native times come from one Apple silicon Mac, and other machines can give a different order. In a test on an x86 machine, a standard build of feasible was slower than Clarabel on seven of the eight QPs. A build that used newer processor instructions was faster on all eight.</p>
        <p>On QPs, HiGHS uses its default active-set solver. Clarabel and feasible use interior-point methods. HiGHS also has an interior-point QP solver, HiPO, which is not included here. In a test on five of these QPs on that x86 machine, HiPO was 3 to 146 times faster than the default on four and slower on one. It was slower than the faster build of feasible on all five.</p>
        <p>HiGHS 1.16.0 stops with an error on MOSARQP1. Version 1.16.1 solves it.</p>
        <p>lp_solve and microlp are not given the 1e-4 MIP gap and use their own, tighter defaults. Setting it did not change which MIPs they solved in a test.</p>
        <p>CBC fails the unbounded LP because the C interface used here reports it as infeasible. In a test with CBC 2.10.11, the solver's own log identified the model as unbounded.</p>
        <p>HiGHS runs QPs natively but not in the browser, because the LP reader in <code>highs-js</code> does not accept quadratic terms.</p>
        <p>In the browser, feasible, microlp and Clarabel read the model in Rust. <code>highs-js</code> is given LP text and <code>glpk.js</code> is given JSON. The checker is the same Rust code for all five and does not call a solver. The solvers keep their default MIP gaps in the browser, which are 1e-6 for feasible and 1e-4 for HiGHS.</p>
      </div>
    </section>

    <section class="wide">
      <h2>Solvers</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Solver</th><th>Version</th><th>Language</th><th>License</th><th>Runs in</th><th>Supports</th><th>Method</th></tr>
          </thead>
          <tbody>${solverRows}</tbody>
        </table>
      </div>
    </section>

    <section>
      <h2>Running the benchmark</h2>
      <pre>git clone https://github.com/cgaray/solver-arena
cd solver-arena
# needs libhighs, libglpk and libCbc, for example: brew install highs glpk cbc
BENCH_DATA_DIR=/path/to/bench/data LIBRARY_PATH=/opt/homebrew/lib \\
  cargo run --release --manifest-path bench/Cargo.toml</pre>
    </section>
  `;
}

// ---------- Problem Explorer & Custom Mode ----------

function renderProblemSelect() {
  const suiteOrder = benchData.suites.filter((s) => s.id !== 'all');
  els.problemSelect.innerHTML = suiteOrder.map((suite) => {
    const items = benchData.problems.filter((p) => p.suite === suite.id);
    if (!items.length) return '';
    const opts = items.map((p) =>
      `<option value="${escapeHtml(p.id)}">[${escapeHtml(p.kind)}] ${escapeHtml(p.name)} (${p.vars.toLocaleString()} × ${p.constrs.toLocaleString()})</option>`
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
    ? 'Solve in rational arithmetic, with no rounding'
    : `Only works on LPs. This is a ${kind}.`;

  // Explain IIS: useful on infeasible models, LPs, or custom/edited models
  const isInfeas = exp === 'infeasible';
  const canIis = isCustom || modelModified || isInfeas || kind === 'LP';
  els.iisBtn.disabled = !canIis;
  els.iisBtn.title = canIis
    ? 'Find an irreducible infeasible subsystem (IIS)'
    : 'Only works on infeasible models';

  // Promote IIS callout on infeasible edge cases
  els.iisCallout.hidden = !isInfeas;
  els.iisBtn.hidden = isInfeas;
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
  els.liveTimeTh.textContent = 'Browser time';

  const count = (n, one) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;
  const size = [
    p.integers > 0 ? `${count(p.vars, 'variable')} (${p.integers === p.vars ? 'all' : p.integers.toLocaleString()} integer)` : count(p.vars, 'variable'),
    count(p.constrs, 'constraint'),
    count(p.nonzeros, 'nonzero'),
    p.quad_nonzeros > 0 ? count(p.quad_nonzeros, 'quadratic nonzero') : null,
  ].filter(Boolean).join(', ');
  const answer = p.expected_status && p.expected_status !== 'optimal'
    ? `The correct answer is ${escapeHtml(p.expected_status)}.`
    : `${p.official_ref ? 'Official' : 'Reference'} objective ${fmtObj(p.reference_obj)}.`;

  els.problemDescCard.innerHTML = `
    <h1>${escapeHtml(p.name)}</h1>
    <p class="lede">${escapeHtml(p.description)}</p>
    <p class="lede">${p.sense === 'maximize' ? 'Maximize' : 'Minimize'}. ${size}. ${answer}</p>
  `;

  renderNativeComparison(p);
  renderWasmCheckboxes(p.kind);
  resetLiveTable();

  if (loadedProblemId === p.id && !modelModified) {
    updateContextToolButtons();
    return;
  }

  if (p.model_url) {
    els.editor.value = 'Loading';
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
  els.liveTimeTh.textContent = 'Browser time';

  els.problemDescCard.innerHTML = `
    <h1>Custom model</h1>
    <p class="lede">Edit the model, or open an .lp, .mps or .gz file. It is solved in this tab and never uploaded.</p>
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
        <td class="cell-na" colspan="5">Does not support ${escapeHtml(p.kind)}</td>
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
    if (r.status === 'timeout') checkBadge = '<span class="res res-warn">Timed out</span>';
    else if (ok) checkBadge = `<span class="res">${escapeHtml(r.status)}</span>`;
    else checkBadge = `<span class="res res-err">${r.status === 'error' ? 'error' : `${escapeHtml(r.status)}, wrong`}</span>`;

    const maxV = maxViolationOf(r);
    const ratio = ok && bestT >= 0 ? (r.time_ms + 0.05) / (bestT + 0.05) : null;
    const timeDisplay = r.status === 'timeout'
      ? `&gt;${benchData.timeout_secs}s`
      : r.time_ms != null
        ? `${fmtMs(r.time_ms)}${ok && ratio && ratio > 1.05 ? ` <span class="native-sub">${fmtRatio(ratio)}</span>` : ''}`
        : '—';

    return `
      <tr>
        <td><strong>${escapeHtml(s.name)}</strong></td>
        <td class="num">${timeDisplay}</td>
        <td>
          <div class="inline-bar-wrap">
            <div class="inline-bar-track" aria-hidden="true"><div class="inline-bar-fill ${barCls}" style="width:${pct.toFixed(1)}%"></div></div>
          </div>
        </td>
        <td>${checkBadge}</td>
        <td class="num">${fmtObj(r.objective)}</td>
        <td class="num">${fmtViol(maxV)}</td>
      </tr>
    `;
  }).join('');
}

function renderWasmCheckboxes(kind) {
  els.solverChecks.innerHTML = WASM_SOLVERS.map((s) => {
    const supported = !kind || s.supports.includes(kind);
    const title = supported
      ? ''
      : s.id === 'highs' && kind === 'QP'
        ? 'The browser build of HiGHS cannot read QPs'
        : `${s.label} does not support ${kind}`;
    return `
      <label class="solver-check ${supported ? '' : 'disabled'}" title="${escapeHtml(title)}">
        <input type="checkbox" value="${s.id}" ${supported ? 'checked' : 'disabled'} />
        <span>${escapeHtml(s.label)}</span>
      </label>
    `;
  }).join('');
}

function resetLiveTable() {
  els.wasmStatusPill.textContent = '';
  stopElapsedTimer();
  liveResults.clear();
  inspectedResult = null;
  inspectorShowAll = false;
  els.inspectorBox.hidden = true;
  els.liveBody.innerHTML = '<tr><td colspan="6" class="empty-cell">No runs yet.</td></tr>';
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
  els.wasmStatusPill.textContent = 'Stopped';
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
      rows.push(`<tr><td><strong>${escapeHtml(s.label)}</strong></td><td colspan="5" class="muted">Waiting its turn</td></tr>`);
      continue;
    }
    if (r.running) {
      const secs = ((now - (r.startedAt || now)) / 1000).toFixed(1);
      rows.push(`<tr><td><strong>${escapeHtml(s.label)}</strong></td><td colspan="5" class="running">Running, ${secs} s</td></tr>`);
      continue;
    }
    if (!r.ok) {
      rows.push(`<tr><td><strong>${escapeHtml(s.label)}</strong></td><td colspan="5" class="res-err" style="white-space:normal">${escapeHtml(r.error || 'failed')}</td></tr>`);
      continue;
    }
    const v = r.verification;
    const maxV = v ? Math.max(v.max_row_viol ?? 0, v.max_bound_viol ?? 0, v.max_int_viol ?? 0) : null;
    const verified = isLiveVerified(r);

    // Unreferenced infeasible/unbounded results have nothing to check against
    const st = escapeHtml(r.status);
    const hasReference = Boolean(currentProblem && !modelModified);
    const expectsStatus = hasReference && ['infeasible', 'unbounded'].includes(currentProblem.expected_status);
    let verBadge = `<span class="res">${st}, not checked</span>`;
    if (expectsStatus || v) {
      verBadge = verified
        ? `<span class="res">${st}</span>`
        : `<span class="res res-err">${st}, wrong</span>`;
    }

    // Native vs Browser timing comparison when on an unmodified benchmark problem
    let nativeSub = '';
    if (showNative) {
      const nr = currentProblem.results[s.id];
      if (nr && isResultVerified(nr) && nr.time_ms > 0) {
        const ratio = r.elapsed_ms / Math.max(nr.time_ms, 0.01);
        nativeSub = `<span class="native-sub">${fmtRatio(ratio)} native</span>`;
      }
    }

    const isBest = verified && Math.abs(r.elapsed_ms - bestT) < 1e-6;
    rows.push(`
      <tr>
        <td><strong>${escapeHtml(s.label)}</strong></td>
        <td class="num ${isBest ? 'cell-best' : ''}">${fmtMs(r.elapsed_ms)}${nativeSub}</td>
        <td>${verBadge}</td>
        <td class="num">${fmtObj(r.objective)}</td>
        <td class="num">${fmtViol(maxV)}</td>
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
  els.inspectorTitle.textContent = `${solverId}: ${r.status}${r.objective_exact ? ` (${r.objective_exact})` : r.objective != null ? ` (${fmtObj(r.objective)})` : ''}`;
  renderInspectorBody();
}

function renderInspectorBody() {
  const r = inspectedResult;
  if (!r) return;
  els.inspectorTools.hidden = Boolean(r.iisMembers);
  if (r.iisMembers) {
    els.inspectorContent.innerHTML = r.iisMembers.length === 0
      ? '<div class="empty-cell">The model is feasible, so nothing conflicts.</div>'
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
    els.inspectorContent.innerHTML = '<div class="empty-cell">No variables to show. Zero values are hidden unless you turn on "Show zeros".</div>';
    return;
  }

  const limit = inspectorShowAll ? filtered.length : Math.min(filtered.length, INSPECTOR_PAGE);
  const head = isExact
    ? '<tr><th>Variable</th><th class="num">Exact</th><th class="num">Float</th></tr>'
    : '<tr><th>Variable</th><th class="num">Value</th><th>Type</th><th class="num">Reduced cost</th></tr>';
  const body = filtered.slice(0, limit).map((v) => isExact
    ? `<tr><td class="mono">${escapeHtml(v.name)}</td><td class="num">${escapeHtml(v.value_exact)}</td><td class="num">${fmtObj(v.value)}</td></tr>`
    : `<tr><td class="mono">${escapeHtml(v.name)}</td><td class="num">${fmtObj(v.value)}</td><td><span class="cap-tag">${escapeHtml(v.kind)}</span></td><td class="num">${fmtObj(v.reduced_cost)}</td></tr>`
  ).join('');

  const capBar = filtered.length > limit
    ? `<div class="inspector-cap-bar">
         <span>Showing ${limit.toLocaleString()} of ${filtered.length.toLocaleString()} variables</span>
         <button id="inspector-show-all" class="btn btn-ghost btn-sm">Show all (${filtered.length.toLocaleString()})</button>
       </div>`
    : `<div class="inspector-cap-bar"><span>${filtered.length.toLocaleString()} shown</span></div>`;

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
    return Promise.resolve({ ok: false, error: 'The browser build of HiGHS cannot read QPs', elapsed_ms: 0 });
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
    return { ok: false, error: 'GLPK does not support QP', elapsed_ms: 0 };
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
    showAlert('Choose at least one solver.');
    return;
  }
  const parallel = els.parallelMode.checked;

  els.raceBtn.disabled = true;
  els.exactBtn.disabled = true;
  els.iisBtn.disabled = true;
  els.stopRaceBtn.hidden = false;
  els.wasmStatusPill.textContent = 'Reading the model';

  const needExports = selected.includes('highs') || selected.includes('glpk');
  const parsedMsg = await callRustHelper('dispatch', { action: 'parse_info', model: modelText, format, exports: needExports });
  if (!parsedMsg.result.ok) {
    stopAllWorkers();
    els.wasmStatusPill.textContent = 'The model could not be read';
    els.liveBody.innerHTML = `<tr><td colspan="6" class="cell-err">${escapeHtml(parsedMsg.result.error)}</td></tr>`;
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
    els.wasmStatusPill.textContent = `0 of ${selected.length} finished`;
    let doneCount = 0;
    await Promise.all(selected.map(async (id) => {
      const r = await runSingleWasm(id, parsed, modelText, format);
      if (runCancelled) return;
      liveResults.set(id, r);
      doneCount++;
      renderLiveTable();
      els.wasmStatusPill.textContent = doneCount < selected.length ? `${doneCount} of ${selected.length} finished` : 'Done';
    }));
  } else {
    for (let i = 0; i < selected.length; i++) {
      if (runCancelled) break;
      const id = selected[i];
      liveResults.set(id, { running: true, startedAt: performance.now() });
      renderLiveTable();
      els.wasmStatusPill.textContent = `Running ${i + 1} of ${selected.length}`;
      const r = await runSingleWasm(id, parsed, modelText, format);
      if (runCancelled) break;
      liveResults.set(id, r);
      renderLiveTable();
    }
    if (!runCancelled) els.wasmStatusPill.textContent = 'Done';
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
  els.wasmStatusPill.textContent = 'Solving';
  const { result, elapsed_ms } = await callRustHelper('dispatch', { action: 'exact', model: getActiveModelText(), format: els.formatSelect.value });
  els.wasmStatusPill.textContent = result.ok ? `Solved in ${fmtMs(elapsed_ms)}` : 'Failed';
  if (!result.ok) {
    showAlert(result.error);
    return;
  }
  liveResults.set('feasible (exact)', { ...result, elapsed_ms });
  inspectSolver('feasible (exact)');
}

async function runIis() {
  hideAlert();
  els.wasmStatusPill.textContent = 'Searching';
  const { result, elapsed_ms } = await callRustHelper('dispatch', { action: 'iis', model: getActiveModelText(), format: els.formatSelect.value });
  els.wasmStatusPill.textContent = result.ok ? `Finished in ${fmtMs(elapsed_ms)}` : 'Failed';
  if (!result.ok) {
    showAlert(result.error);
    return;
  }
  inspectedResult = { id: 'feasible IIS', status: result.infeasible ? 'infeasible' : 'feasible', iisMembers: result.members };
  els.inspectorBox.hidden = false;
  els.inspectorTitle.textContent = result.infeasible
    ? `${result.members.length} constraints and bounds conflict${result.minimal ? '' : ' (there may be a smaller set)'}`
    : 'No conflict';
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
      showAlert('This model is too long for a link. The limit is 64 KB.');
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
  els.shareModelBtn.textContent = 'Copied';
  setTimeout(() => { els.shareModelBtn.textContent = orig; }, 1400);
});

init();
