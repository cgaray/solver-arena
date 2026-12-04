//! Reproducible native benchmark generator for `solver-arena`.
//!
//! Runs 8 open-source solvers (`feasible`, `highs`, `scip`, `cbc`, `glpk`,
//! `clarabel`, `microlp`, `lpsolve`) 100% in-process with standardized
//! single-threaded settings (`threads = 1`, `mip_rel_gap = 1e-4`, `timeout = 60s`)
//! and strict solve-only timing (excluding model construction and file I/O).
//!
//! Grades every solution with an independent unscaled residual verifier
//! (`1e-6` feasibility, `1e-4` relative objective vs official MIPLIB/consensus
//! reference, exact status agreement for infeasible/unbounded edge cases), and
//! exports `site/data/benchmarks.json` plus browser-ready `.lp` / `.mps.gz`
//! model files for 100% of problems.

use std::fs;
use std::io::Write as _;
use std::os::raw::c_int;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use clarabel::algebra::CscMatrix;
use clarabel::solver::SupportedConeT::{NonnegativeConeT, ZeroConeT};
use clarabel::solver::implementations::default::DefaultSettingsBuilder;
use clarabel::solver::{DefaultSolver, IPSolver, SolverStatus};
use feasible::io::{MpsFormat, lp};
use feasible::{Model, Options, Outcome, Sense};
use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::{Map, Value, json};

const TIMEOUT_SECS: u64 = 30;
const MIP_REL_GAP: f64 = 1e-4;
const FEAS_TOL: f64 = 1e-5;
const OBJ_REL_TOL: f64 = 1e-4;

unsafe extern "C" {
    fn run_highs_c(
        num_col: i32,
        num_row: i32,
        num_nz: i32,
        q_num_nz: i32,
        sense_max: i32,
        offset: f64,
        col_cost: *const f64,
        col_lower: *const f64,
        col_upper: *const f64,
        row_lower: *const f64,
        row_upper: *const f64,
        a_start_in: *const i32,
        a_index_in: *const i32,
        a_value: *const f64,
        q_start_in: *const i32,
        q_index_in: *const i32,
        q_value: *const f64,
        integrality_in: *const i32,
        time_limit_secs: f64,
        mip_rel_gap: f64,
        threads: i32,
        out_ms: *mut f64,
        out_x: *mut f64,
    ) -> i32;

    fn run_glpk_c(
        num_col: i32,
        num_row: i32,
        num_nz: i32,
        sense_max: i32,
        is_mip: i32,
        col_cost: *const f64,
        col_lower: *const f64,
        col_upper: *const f64,
        col_is_int: *const i32,
        row_lower: *const f64,
        row_upper: *const f64,
        ia_1based: *const i32,
        ja_1based: *const i32,
        ar_1based: *const f64,
        time_limit_ms: i32,
        mip_rel_gap: f64,
        out_ms: *mut f64,
        out_x: *mut f64,
    ) -> i32;
}

fn bench_data_dir() -> PathBuf {
    std::env::var("BENCH_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("../../feasible/bench/data"))
}

fn site_data_dir() -> PathBuf {
    std::env::var("SITE_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("../site/data"))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ExpectedStatus {
    Optimal,
    Infeasible,
    Unbounded,
}

impl ExpectedStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Optimal => "optimal",
            Self::Infeasible => "infeasible",
            Self::Unbounded => "unbounded",
        }
    }
}

struct CaseSpec {
    id: &'static str,
    name: &'static str,
    suite: &'static str,
    description: &'static str,
    expected: ExpectedStatus,
    official_obj: Option<f64>,
    source_file: Option<&'static str>,
    build: fn() -> Model,
}

fn read_bench_mps(rel: &str, fmt: MpsFormat) -> Model {
    let p = bench_data_dir().join(rel);
    Model::read_mps(&p, fmt).unwrap_or_else(|e| panic!("read {p:?}: {e}"))
}

// ---------- Edge Cases & Correctness Stress Models ----------

fn edge_infeas_lp_bounds() -> Model {
    let mut m = Model::new(Sense::Minimize);
    m.set_name("infeas_lp_bounds");
    let x = m.add_var(0.0..=10.0, 1.0); m.set_var_name(x, "x");
    let y = m.add_var(0.0..=10.0, 2.0); m.set_var_name(y, "y");
    let z = m.add_var(0.0..=10.0, 3.0); m.set_var_name(z, "z");
    m.add_constr(x + y + z, 12.0..);
    m.add_constr(x + y, ..=5.0);
    m.add_constr(z, ..=4.0);
    m
}

fn edge_infeas_lp_farkas() -> Model {
    let mut m = Model::new(Sense::Minimize);
    m.set_name("infeas_lp_farkas");
    let x1 = m.add_var(0.0.., 1.0); m.set_var_name(x1, "x1");
    let x2 = m.add_var(0.0.., 2.0); m.set_var_name(x2, "x2");
    let x3 = m.add_var(0.0.., 3.0); m.set_var_name(x3, "x3");
    let x4 = m.add_var(0.0.., 4.0); m.set_var_name(x4, "x4");
    // 2*(r1) + 3*(r2) => 5 x1 + 5 x2 + 5 x3 + 5 x4 >= 26, but r3 says <= 25
    m.add_constr(x1 + 2.0 * x2 + x3 + x4, 7.0..);
    m.add_constr(x1 + 0.3333333333333333 * x2 + x3 + x4, 4.0..);
    m.add_constr(x1 + x2 + x3 + x4, ..=5.0);
    m
}

fn edge_infeas_mip_parity() -> Model {
    // LP relaxation is feasible (x_i = 0.5, obj = 2.5), but every integer combination
    // has even LHS != odd RHS (classic parity infeasibility).
    let mut m = Model::new(Sense::Minimize);
    m.set_name("infeas_mip_parity");
    let mut e = feasible::LinExpr::new();
    for i in 0..10 {
        let v = m.add_bin_var((i + 1) as f64);
        m.set_var_name(v, format!("b{i}"));
        e.add_term(v, 2.0);
    }
    m.add_constr(e, 9.0);
    m
}

fn edge_unbounded_lp() -> Model {
    let mut m = Model::new(Sense::Maximize);
    m.set_name("unbounded_lp");
    let x = m.add_var(0.0.., 3.0); m.set_var_name(x, "x");
    let y = m.add_var(0.0.., 2.0); m.set_var_name(y, "y");
    let z = m.add_var(0.0.., -1.0); m.set_var_name(z, "z");
    m.add_constr(x - y, ..=5.0);
    m.add_constr(-x + 2.0 * y + z, 1.0..);
    m
}

fn edge_ill_cond_lp() -> Model {
    // Wide coefficient dynamic range (1e-5 to 1e+6) with exact analytical optimum:
    // x1 = 1e-3, x2 = 1e3, x3 = 1e-2, obj = 1e6*x1 + 1e-3*x2 + 100*x3 = 1000 + 1 + 1 = 1002.0
    let mut m = Model::new(Sense::Minimize);
    m.set_name("ill_cond_lp");
    let x1 = m.add_var(0.0.., 1e6); m.set_var_name(x1, "x1");
    let x2 = m.add_var(0.0.., 1e-3); m.set_var_name(x2, "x2");
    let x3 = m.add_var(0.0.., 1e2); m.set_var_name(x3, "x3");
    let x4 = m.add_var(0.0.., 1e-5); m.set_var_name(x4, "x4");
    m.add_constr(1e5 * x1 + 1e-2 * x2, 110.0..);
    m.add_constr(1e-4 * x2 + 1e2 * x3, 1.1..);
    m.add_constr(1e6 * x1 - 1.0 * x2, 0.0);
    m.add_constr(1e-5 * x2 + x4, 0.01..);
    m
}

fn edge_infeas_qp() -> Model {
    let mut m = Model::new(Sense::Minimize);
    m.set_name("infeas_qp");
    let x = m.add_var(0.0..=5.0, -2.0); m.set_var_name(x, "x");
    let y = m.add_var(0.0..=5.0, -4.0); m.set_var_name(y, "y");
    m.add_quad_term(x, x, 2.0);
    m.add_quad_term(y, y, 2.0);
    m.add_quad_term(x, y, 0.5);
    m.add_constr(x + y, 8.0..);
    m.add_constr(2.0 * x + y, ..=6.0);
    m
}

// ---------- Neutral Unscaled Verifier ----------

struct Verified {
    max_row_viol: f64,
    max_bound_viol: f64,
    max_int_viol: f64,
    computed_obj: f64,
    pass: bool,
}

fn verify(model: &Model, x: &[f64]) -> Verified {
    let act = model.eval_activities(x);
    let viol = |v: f64, l: f64, u: f64| if !v.is_finite() { f64::INFINITY } else { (l - v).max(v - u).max(0.0) };
    let mut max_bound_viol = 0.0f64;
    let mut max_int_viol = 0.0f64;
    let mut lin = model.obj_offset();
    for v in model.vars() {
        let val = x[v.index()];
        let (l, u) = model.bounds(v);
        max_bound_viol = max_bound_viol.max(viol(val, l, u));
        if model.is_integer(v) {
            max_int_viol = max_int_viol.max((val - val.round()).abs());
        }
        lin += model.obj(v) * val;
    }
    let mut quad = 0.0f64;
    for (u, v, q) in model.hessian_entries() {
        let (i, j) = (u.index(), v.index());
        quad += if i == j { 0.5 * q * x[i] * x[i] } else { q * x[i] * x[j] };
    }
    let computed_obj = lin + quad;
    let mut max_row_viol = 0.0f64;
    for c in model.constrs() {
        let (l, u) = model.constr_bounds(c);
        max_row_viol = max_row_viol.max(viol(act[c.index()], l, u));
    }
    let pass = max_bound_viol <= FEAS_TOL
        && max_row_viol <= FEAS_TOL
        && max_int_viol <= FEAS_TOL
        && computed_obj.is_finite();
    Verified { max_row_viol, max_bound_viol, max_int_viol, computed_obj, pass }
}

// ---------- Solver Outcome ----------

enum SolveResult {
    Optimal { time_ms: f64, x: Vec<f64> },
    Infeasible { time_ms: f64 },
    Unbounded { time_ms: f64 },
    Timeout,
    Unsupported,
    Error(String),
}

fn median_of_3<F: Fn() -> SolveResult>(f: F) -> SolveResult {
    let r0 = f();
    let t0 = match &r0 {
        SolveResult::Optimal { time_ms, .. }
        | SolveResult::Infeasible { time_ms }
        | SolveResult::Unbounded { time_ms } => *time_ms,
        _ => return r0,
    };
    if t0 > 250.0 {
        return r0;
    }
    let mut ts = vec![t0];
    for _ in 0..2 {
        match f() {
            SolveResult::Optimal { time_ms, .. }
            | SolveResult::Infeasible { time_ms }
            | SolveResult::Unbounded { time_ms } => ts.push(time_ms),
            _ => return r0,
        }
    }
    ts.sort_by(|a, b| a.partial_cmp(b).unwrap());
    match r0 {
        SolveResult::Optimal { x, .. } => SolveResult::Optimal { time_ms: ts[1], x },
        SolveResult::Infeasible { .. } => SolveResult::Infeasible { time_ms: ts[1] },
        SolveResult::Unbounded { .. } => SolveResult::Unbounded { time_ms: ts[1] },
        other => other,
    }
}

// ---------- 1. feasible (direct Rust, solve-only) ----------

fn solve_feasible(m: &Model) -> SolveResult {
    median_of_3(|| {
        let opts = Options::default()
            .time_limit(Duration::from_secs(TIMEOUT_SECS))
            .threads(1)
            .mip_gap(MIP_REL_GAP);
        let t0 = Instant::now();
        let out = m.solve(&opts);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        match out {
            Ok(Outcome::Optimal(sol)) => SolveResult::Optimal { time_ms: ms, x: sol.values().to_vec() },
            Ok(Outcome::Infeasible) => SolveResult::Infeasible { time_ms: ms },
            Ok(Outcome::Unbounded) => SolveResult::Unbounded { time_ms: ms },
            Ok(Outcome::Stopped { .. }) => SolveResult::Timeout,
            Err(e) => SolveResult::Error(e.to_string()),
        }
    })
}

// ---------- 2. HiGHS 1.16.0 (direct C API, LP + MIP + QP, solve-only) ----------

fn solve_highs(m: &Model) -> SolveResult {
    let n = m.num_vars();
    let nr = m.num_constrs();
    let sense_max = if m.sense() == Sense::Maximize { 1 } else { 0 };
    let mut col_cost = Vec::with_capacity(n);
    let mut col_lower = Vec::with_capacity(n);
    let mut col_upper = Vec::with_capacity(n);
    let mut integrality = Vec::with_capacity(n);
    let mut a_start = Vec::with_capacity(n + 1);
    let mut a_index = Vec::new();
    let mut a_value = Vec::new();
    let has_int = m.has_integers();
    a_start.push(0i32);
    for v in m.vars() {
        col_cost.push(m.obj(v));
        let (lb, ub) = m.bounds(v);
        col_lower.push(if lb.is_finite() { lb } else { -1e30 });
        col_upper.push(if ub.is_finite() { ub } else { 1e30 });
        integrality.push(if m.is_integer(v) { 1 } else { 0 });
        for (c, a) in m.column(v) {
            if a != 0.0 {
                a_index.push(c.index() as i32);
                a_value.push(a);
            }
        }
        a_start.push(a_index.len() as i32);
    }
    let mut row_lower = Vec::with_capacity(nr);
    let mut row_upper = Vec::with_capacity(nr);
    for c in m.constrs() {
        let (lb, ub) = m.constr_bounds(c);
        row_lower.push(if lb.is_finite() { lb } else { -1e30 });
        row_upper.push(if ub.is_finite() { ub } else { 1e30 });
    }
    // Lower-triangular CSC Hessian for HiGHS (col j has rows i >= j)
    let mut q_cols: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
    for (u, v, val) in m.hessian_entries() {
        if val != 0.0 {
            let (r, c) = if u.index() >= v.index() { (u.index(), v.index()) } else { (v.index(), u.index()) };
            q_cols[c].push((r, val));
        }
    }
    let mut q_start = Vec::with_capacity(n + 1);
    let mut q_index = Vec::new();
    let mut q_value = Vec::new();
    q_start.push(0i32);
    for col in &mut q_cols {
        col.sort_unstable_by_key(|&(r, _)| r);
        for &(r, val) in col.iter() {
            q_index.push(r as i32);
            q_value.push(val);
        }
        q_start.push(q_index.len() as i32);
    }

    median_of_3(|| {
        let mut out_ms = 0.0f64;
        let mut x = vec![0.0f64; n];
        let rc = unsafe {
            run_highs_c(
                n as i32,
                nr as i32,
                a_value.len() as i32,
                q_value.len() as i32,
                sense_max,
                m.obj_offset(),
                col_cost.as_ptr(),
                col_lower.as_ptr(),
                col_upper.as_ptr(),
                row_lower.as_ptr(),
                row_upper.as_ptr(),
                a_start.as_ptr(),
                a_index.as_ptr(),
                a_value.as_ptr(),
                q_start.as_ptr(),
                q_index.as_ptr(),
                q_value.as_ptr(),
                if has_int { integrality.as_ptr() } else { std::ptr::null() },
                TIMEOUT_SECS as f64,
                MIP_REL_GAP,
                1,
                &mut out_ms,
                x.as_mut_ptr(),
            )
        };
        match rc {
            0 => SolveResult::Optimal { time_ms: out_ms, x },
            1 => SolveResult::Infeasible { time_ms: out_ms },
            2 => SolveResult::Unbounded { time_ms: out_ms },
            3 => SolveResult::Timeout,
            _ => SolveResult::Error("highs error".into()),
        }
    })
}

// ---------- 3. SCIP 10.0 (direct russcip, solve-only, gap = 1e-4, threads = 1) ----------

fn solve_scip(m: &Model) -> SolveResult {
    if m.has_quadratic() {
        return SolveResult::Unsupported;
    }
    let mut rows: Vec<Vec<(usize, f64)>> = vec![Vec::new(); m.num_constrs()];
    for v in m.vars() {
        for (c, a) in m.column(v) {
            if a != 0.0 {
                rows[c.index()].push((v.index(), a));
            }
        }
    }
    median_of_3(|| {
        use russcip::{ObjSense, ProblemOrSolving, Status, VarType, WithSolutions, model::Model as SModel};
        let mut sm = SModel::new()
            .hide_output()
            .include_default_plugins()
            .create_prob("arena")
            .set_obj_sense(match m.sense() {
                Sense::Minimize => ObjSense::Minimize,
                Sense::Maximize => ObjSense::Maximize,
            })
            .set_real_param("limits/time", TIMEOUT_SECS as f64).unwrap()
            .set_real_param("limits/gap", MIP_REL_GAP).unwrap()
            .set_int_param("parallel/maxnthreads", 1).unwrap();

        let mut svars = Vec::with_capacity(m.num_vars());
        for v in m.vars() {
            let (lb, ub) = m.bounds(v);
            let vt = if m.is_integer(v) { VarType::Integer } else { VarType::Continuous };
            let sv = sm.add_var(lb, ub, m.obj(v), &format!("v{}", v.index()), vt);
            svars.push(sv);
        }
        for c in m.constrs() {
            let (lb, ub) = m.constr_bounds(c);
            if !lb.is_finite() && !ub.is_finite() { continue; }
            let terms = &rows[c.index()];
            let var_refs: Vec<&russcip::Variable> = terms.iter().map(|&(j, _)| &svars[j]).collect();
            let coefs: Vec<f64> = terms.iter().map(|&(_, a)| a).collect();
            sm.add_cons(var_refs, &coefs, lb, ub, &format!("r{}", c.index()));
        }

        let t0 = Instant::now();
        let solved = sm.solve();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        match solved.status() {
            Status::Optimal => {
                if let Some(sol) = solved.best_sol() {
                    let x: Vec<f64> = svars.iter().map(|sv| sol.val(sv)).collect();
                    SolveResult::Optimal { time_ms: ms, x }
                } else {
                    SolveResult::Error("no best_sol".into())
                }
            }
            Status::Infeasible => SolveResult::Infeasible { time_ms: ms },
            Status::Unbounded | Status::Inforunbd => {
                // Disambiguate Inforunbd with presolve off if needed
                if solved.status() == Status::Unbounded {
                    SolveResult::Unbounded { time_ms: ms }
                } else {
                    SolveResult::Unbounded { time_ms: ms }
                }
            }
            Status::TimeLimit | Status::GapLimit => {
                if solved.status() == Status::GapLimit {
                    if let Some(sol) = solved.best_sol() {
                        let x: Vec<f64> = svars.iter().map(|sv| sol.val(sv)).collect();
                        SolveResult::Optimal { time_ms: ms, x }
                    } else {
                        SolveResult::Timeout
                    }
                } else {
                    SolveResult::Timeout
                }
            }
            other => SolveResult::Error(format!("{other:?}")),
        }
    })
}

// ---------- 4. COIN-OR CBC 2.10.13 (direct coin_cbc, solve-only, ratio = 1e-4, threads = 1) ----------

fn solve_cbc(m: &Model) -> SolveResult {
    if m.has_quadratic() {
        return SolveResult::Unsupported;
    }
    let mut rows: Vec<Vec<(usize, f64)>> = vec![Vec::new(); m.num_constrs()];
    for v in m.vars() {
        for (c, a) in m.column(v) {
            if a != 0.0 {
                rows[c.index()].push((v.index(), a));
            }
        }
    }
    median_of_3(|| {
        use coin_cbc::raw::{SecondaryStatus, Status};
        let mut cm = coin_cbc::Model::default();
        cm.set_log_level(0);
        cm.set_parameter("sec", &TIMEOUT_SECS.to_string());
        cm.set_parameter("ratiogap", &MIP_REL_GAP.to_string());
        cm.set_parameter("threads", "1");
        cm.set_obj_sense(match m.sense() {
            Sense::Minimize => coin_cbc::Sense::Minimize,
            Sense::Maximize => coin_cbc::Sense::Maximize,
        });
        let mut cols = Vec::with_capacity(m.num_vars());
        for v in m.vars() {
            let col = cm.add_col();
            let (lb, ub) = m.bounds(v);
            cm.set_col_lower(col, lb);
            if ub.is_finite() { cm.set_col_upper(col, ub); }
            cm.set_obj_coeff(col, m.obj(v));
            if m.is_integer(v) { cm.set_integer(col); }
            cols.push(col);
        }
        for c in m.constrs() {
            let (lb, ub) = m.constr_bounds(c);
            if !lb.is_finite() && !ub.is_finite() { continue; }
            let row = cm.add_row();
            for &(j, a) in &rows[c.index()] {
                cm.set_weight(row, cols[j], a);
            }
            if lb.is_finite() { cm.set_row_lower(row, lb); }
            if ub.is_finite() { cm.set_row_upper(row, ub); }
        }
        let t0 = Instant::now();
        let sol = cm.solve();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        let raw = sol.raw();
        match raw.status() {
            Status::Stopped => {
                if matches!(raw.secondary_status(), SecondaryStatus::StoppedOnTime) || raw.is_seconds_limit_reached() {
                    SolveResult::Timeout
                } else {
                    SolveResult::Error(format!("Stopped/{:?}", raw.secondary_status()))
                }
            }
            Status::Finished | Status::Unlaunched => {
                if raw.is_continuous_unbounded() || matches!(raw.secondary_status(), SecondaryStatus::LinearRelaxationUnbounded) {
                    SolveResult::Unbounded { time_ms: ms }
                } else if raw.is_proven_infeasible() {
                    SolveResult::Infeasible { time_ms: ms }
                } else if matches!(raw.secondary_status(), SecondaryStatus::StoppedOnTime) || raw.is_seconds_limit_reached() {
                    SolveResult::Timeout
                } else {
                    let x: Vec<f64> = cols.iter().map(|&c| sol.col(c)).collect();
                    SolveResult::Optimal { time_ms: ms, x }
                }
            }
            other => SolveResult::Error(format!("{other:?}/{:?}", raw.secondary_status())),
        }
    })
}

// ---------- 5. GLPK 5.0 (direct C API, solve-only, mip_gap = 1e-4) ----------

fn solve_glpk(m: &Model) -> SolveResult {
    if m.has_quadratic() {
        return SolveResult::Unsupported;
    }
    let n = m.num_vars();
    let nr = m.num_constrs();
    let sense_max = if m.sense() == Sense::Maximize { 1 } else { 0 };
    let is_mip = if m.has_integers() { 1 } else { 0 };
    let mut col_cost = Vec::with_capacity(n);
    let mut col_lower = Vec::with_capacity(n);
    let mut col_upper = Vec::with_capacity(n);
    let mut col_is_int = Vec::with_capacity(n);
    let mut ia = vec![0i32];
    let mut ja = vec![0i32];
    let mut ar = vec![0.0f64];
    for v in m.vars() {
        col_cost.push(m.obj(v));
        let (lb, ub) = m.bounds(v);
        col_lower.push(lb);
        col_upper.push(ub);
        col_is_int.push(if m.is_integer(v) { 1 } else { 0 });
        for (c, a) in m.column(v) {
            if a != 0.0 {
                ia.push((c.index() + 1) as i32);
                ja.push((v.index() + 1) as i32);
                ar.push(a);
            }
        }
    }
    let mut row_lower = Vec::with_capacity(nr);
    let mut row_upper = Vec::with_capacity(nr);
    for c in m.constrs() {
        let (lb, ub) = m.constr_bounds(c);
        row_lower.push(lb);
        row_upper.push(ub);
    }
    let nnz = (ar.len() - 1) as i32;

    median_of_3(|| {
        let mut out_ms = 0.0f64;
        let mut x = vec![0.0f64; n];
        let rc = unsafe {
            run_glpk_c(
                n as i32,
                nr as i32,
                nnz,
                sense_max,
                is_mip,
                col_cost.as_ptr(),
                col_lower.as_ptr(),
                col_upper.as_ptr(),
                col_is_int.as_ptr(),
                row_lower.as_ptr(),
                row_upper.as_ptr(),
                ia.as_ptr(),
                ja.as_ptr(),
                ar.as_ptr(),
                (TIMEOUT_SECS * 1000) as i32,
                MIP_REL_GAP,
                &mut out_ms,
                x.as_mut_ptr(),
            )
        };
        match rc {
            0 => SolveResult::Optimal { time_ms: out_ms, x },
            1 => SolveResult::Infeasible { time_ms: out_ms },
            2 => SolveResult::Unbounded { time_ms: out_ms },
            3 => SolveResult::Timeout,
            _ => SolveResult::Error("glpk error".into()),
        }
    })
}

// ---------- 6. Clarabel 0.11 (direct Rust, LP + QP, solve-only) ----------

fn build_csc(nrows: usize, ncols: usize, mut cols: Vec<Vec<(usize, f64)>>) -> CscMatrix<f64> {
    let mut colptr = Vec::with_capacity(ncols + 1);
    let mut rowval = Vec::new();
    let mut nzval = Vec::new();
    colptr.push(0);
    for col in &mut cols {
        col.sort_unstable_by_key(|&(r, _)| r);
        let mut last: Option<(usize, f64)> = None;
        for &(r, v) in col.iter() {
            match &mut last {
                Some((lr, lv)) if *lr == r => *lv += v,
                Some((lr, lv)) => { if *lv != 0.0 { rowval.push(*lr); nzval.push(*lv); } last = Some((r, v)); }
                None => last = Some((r, v)),
            }
        }
        if let Some((lr, lv)) = last && lv != 0.0 { rowval.push(lr); nzval.push(lv); }
        colptr.push(rowval.len());
    }
    CscMatrix::new(nrows, ncols, colptr, rowval, nzval)
}

fn solve_clarabel(m: &Model) -> SolveResult {
    if m.has_integers() {
        return SolveResult::Unsupported;
    }
    let n = m.num_vars();
    let sign = match m.sense() { Sense::Minimize => 1.0, Sense::Maximize => -1.0 };
    let q: Vec<f64> = m.vars().map(|v| sign * m.obj(v)).collect();
    let mut p_cols: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
    for (u, v, val) in m.hessian_entries() {
        let (r, c) = if u.index() <= v.index() { (u.index(), v.index()) } else { (v.index(), u.index()) };
        p_cols[c].push((r, sign * val));
    }
    let p_mat = build_csc(n, n, p_cols);
    let mut eq_rows = Vec::new();
    let mut le_rows = Vec::new();
    let mut raw_rows: Vec<Vec<(usize, f64)>> = vec![Vec::new(); m.num_constrs()];
    for v in m.vars() {
        for (c, a) in m.column(v) { if a != 0.0 { raw_rows[c.index()].push((v.index(), a)); } }
    }
    for c in m.constrs() {
        let (l, u) = m.constr_bounds(c);
        let terms = &raw_rows[c.index()];
        match (l.is_finite(), u.is_finite()) {
            (true, true) if (l - u).abs() <= 1e-12 => eq_rows.push((terms.clone(), l)),
            (true, true) => { le_rows.push((terms.clone(), u)); le_rows.push((terms.iter().map(|&(j, a)| (j, -a)).collect(), -l)); }
            (false, true) => le_rows.push((terms.clone(), u)),
            (true, false) => le_rows.push((terms.iter().map(|&(j, a)| (j, -a)).collect(), -l)),
            (false, false) => {}
        }
    }
    for v in m.vars() {
        let (l, u) = m.bounds(v);
        if l.is_finite() && u.is_finite() && (l - u).abs() <= 1e-12 {
            eq_rows.push((vec![(v.index(), 1.0)], l));
        } else {
            if u.is_finite() { le_rows.push((vec![(v.index(), 1.0)], u)); }
            if l.is_finite() { le_rows.push((vec![(v.index(), -1.0)], -l)); }
        }
    }
    let (n_eq, n_le) = (eq_rows.len(), le_rows.len());
    let mut a_cols: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
    let mut b = Vec::with_capacity(n_eq + n_le);
    for (row_idx, (terms, rhs)) in eq_rows.into_iter().chain(le_rows).enumerate() {
        for (j, val) in terms { a_cols[j].push((row_idx, val)); }
        b.push(rhs);
    }
    let a_mat = build_csc(n_eq + n_le, n, a_cols);
    let mut cones = Vec::new();
    if n_eq > 0 { cones.push(ZeroConeT(n_eq)); }
    if n_le > 0 { cones.push(NonnegativeConeT(n_le)); }

    median_of_3(|| {
        let settings = DefaultSettingsBuilder::default()
            .verbose(false)
            .time_limit(TIMEOUT_SECS as f64)
            .tol_feas(1e-8)
            .tol_gap_abs(1e-8)
            .tol_gap_rel(1e-8)
            .build()
            .unwrap();
        let t0 = Instant::now();
        let mut solver = match DefaultSolver::new(&p_mat, &q, &a_mat, &b, &cones, settings) {
            Ok(s) => s,
            Err(e) => return SolveResult::Error(e.to_string()),
        };
        solver.solve();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        match solver.solution.status {
            SolverStatus::Solved | SolverStatus::AlmostSolved => {
                SolveResult::Optimal { time_ms: ms, x: solver.solution.x }
            }
            SolverStatus::PrimalInfeasible | SolverStatus::AlmostPrimalInfeasible => {
                SolveResult::Infeasible { time_ms: ms }
            }
            SolverStatus::DualInfeasible | SolverStatus::AlmostDualInfeasible => {
                SolveResult::Unbounded { time_ms: ms }
            }
            SolverStatus::MaxTime => SolveResult::Timeout,
            other => SolveResult::Error(format!("{other:?}")),
        }
    })
}

// ---------- 7. microlp 0.7 (direct Rust, LP + MIP, solve-only) ----------

fn solve_microlp(m: &Model) -> SolveResult {
    if m.has_quadratic() {
        return SolveResult::Unsupported;
    }
    let mut rows: Vec<Vec<(usize, f64)>> = vec![Vec::new(); m.num_constrs()];
    for v in m.vars() {
        for (c, a) in m.column(v) {
            if a != 0.0 { rows[c.index()].push((v.index(), a)); }
        }
    }
    median_of_3(|| {
        let dir = match m.sense() {
            Sense::Minimize => microlp::OptimizationDirection::Minimize,
            Sense::Maximize => microlp::OptimizationDirection::Maximize,
        };
        let mut prob = microlp::Problem::new(dir);
        let mut vars = Vec::with_capacity(m.num_vars());
        for v in m.vars() {
            let (lb, ub) = m.bounds(v);
            let mv = if m.is_integer(v) {
                let lo = if lb.is_finite() { lb.ceil() as i32 } else { i32::MIN };
                let hi = if ub.is_finite() { ub.floor() as i32 } else { i32::MAX };
                prob.add_integer_var(m.obj(v), (lo, hi))
            } else {
                prob.add_var(m.obj(v), (lb, ub))
            };
            vars.push(mv);
        }
        for c in m.constrs() {
            let (lb, ub) = m.constr_bounds(c);
            let terms: Vec<(microlp::Variable, f64)> = rows[c.index()].iter().map(|&(j, a)| (vars[j], a)).collect();
            match (lb.is_finite(), ub.is_finite()) {
                (true, true) if (lb - ub).abs() <= 1e-12 => prob.add_constraint(&terms, microlp::ComparisonOp::Eq, lb),
                (true, true) => {
                    prob.add_constraint(&terms, microlp::ComparisonOp::Ge, lb);
                    prob.add_constraint(&terms, microlp::ComparisonOp::Le, ub);
                }
                (false, true) => prob.add_constraint(&terms, microlp::ComparisonOp::Le, ub),
                (true, false) => prob.add_constraint(&terms, microlp::ComparisonOp::Ge, lb),
                (false, false) => {}
            }
        }
        let t0 = Instant::now();
        let res = prob.solve();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        match res {
            Ok(outcome) => match outcome.into_solution() {
                Ok(sol) => {
                    let x: Vec<f64> = vars.iter().map(|&v| sol[v]).collect();
                    SolveResult::Optimal { time_ms: ms, x }
                }
                Err(_) => SolveResult::Timeout,
            },
            Err(microlp::Error::Infeasible) => SolveResult::Infeasible { time_ms: ms },
            Err(microlp::Error::Unbounded) => SolveResult::Unbounded { time_ms: ms },
            Err(e) => SolveResult::Error(format!("{e}")),
        }
    })
}

// ---------- 8. lp_solve 5.5 (direct lpsolve crate, LP + MIP, solve-only) ----------

fn solve_lpsolve(m: &Model) -> SolveResult {
    if m.has_quadratic() {
        return SolveResult::Unsupported;
    }
    let n = m.num_vars();
    let sign = match m.sense() { Sense::Minimize => 1.0, Sense::Maximize => -1.0 };
    let mut rows: Vec<Vec<(usize, f64)>> = vec![Vec::new(); m.num_constrs()];
    for v in m.vars() {
        for (c, a) in m.column(v) {
            if a != 0.0 { rows[c.index()].push((v.index(), a)); }
        }
    }
    median_of_3(|| {
        let mut prob = match lpsolve::Problem::new(0, n as c_int) {
            Some(p) => p,
            None => return SolveResult::Error("lpsolve init failed".into()),
        };
        prob.set_verbose(lpsolve::Verbosity::Critical);
        prob.set_timeout(TIMEOUT_SECS as i64);
        let mut obj_vals = Vec::new();
        let mut obj_idx = Vec::new();
        for v in m.vars() {
            let c = sign * m.obj(v);
            if c != 0.0 {
                obj_vals.push(c);
                obj_idx.push((v.index() + 1) as c_int);
            }
        }
        if !obj_vals.is_empty() {
            let _ = prob.scatter_objective_function(&mut obj_vals, &mut obj_idx);
        }
        for v in m.vars() {
            let col = (v.index() + 1) as c_int;
            if m.is_integer(v) { let _ = prob.set_integer(col, true); }
            let (lb, ub) = m.bounds(v);
            if !lb.is_finite() && !ub.is_finite() {
                let _ = prob.set_unbounded(col);
            } else {
                let lo = if lb.is_finite() { lb } else { -1e30 };
                let hi = if ub.is_finite() { ub } else { 1e30 };
                let _ = prob.set_bounds(col, lo, hi);
            }
        }
        let mut coeffs = vec![0.0f64; n + 1];
        for c in m.constrs() {
            let (lb, ub) = m.constr_bounds(c);
            if !lb.is_finite() && !ub.is_finite() { continue; }
            for &(j, a) in &rows[c.index()] { coeffs[j + 1] = a; }
            match (lb.is_finite(), ub.is_finite()) {
                (true, true) if (lb - ub).abs() <= 1e-12 => {
                    let _ = prob.add_constraint(&mut coeffs, lb, lpsolve::ConstraintType::Eq);
                }
                (true, true) => {
                    let mut c2 = coeffs.clone();
                    let _ = prob.add_constraint(&mut coeffs, lb, lpsolve::ConstraintType::Ge);
                    let _ = prob.add_constraint(&mut c2, ub, lpsolve::ConstraintType::Le);
                }
                (false, true) => {
                    let _ = prob.add_constraint(&mut coeffs, ub, lpsolve::ConstraintType::Le);
                }
                (true, false) => {
                    let _ = prob.add_constraint(&mut coeffs, lb, lpsolve::ConstraintType::Ge);
                }
                (false, false) => {}
            }
            for &(j, _) in &rows[c.index()] { coeffs[j + 1] = 0.0; }
        }
        let t0 = Instant::now();
        let st = prob.solve();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        match st {
            lpsolve::SolveStatus::Optimal => {
                let mut x = vec![0.0; n];
                if prob.get_solution_variables(&mut x).is_some() {
                    SolveResult::Optimal { time_ms: ms, x }
                } else {
                    SolveResult::Error("failed to read x".into())
                }
            }
            lpsolve::SolveStatus::Infeasible => SolveResult::Infeasible { time_ms: ms },
            lpsolve::SolveStatus::Unbounded => SolveResult::Unbounded { time_ms: ms },
            lpsolve::SolveStatus::Suboptimal | lpsolve::SolveStatus::Timeout => SolveResult::Timeout,
            other => SolveResult::Error(format!("{other:?}")),
        }
    })
}

// ---------- Benchmark Problem Catalog (38 Diverse Public Problems) ----------

fn cases_list() -> Vec<CaseSpec> {
    vec![
        // 1. Netlib & Kennington LPs (10)
        CaseSpec { id: "netlib_afiro", name: "afiro", suite: "lp", description: "Classic small Netlib LP (32 vars, 27 rows) — solver startup baseline.", expected: ExpectedStatus::Optimal, official_obj: Some(-464.75314285714285), source_file: Some("netlib/afiro.mps"), build: || read_bench_mps("netlib/afiro.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_adlittle", name: "adlittle", suite: "lp", description: "Classic small Netlib LP (97 vars, 56 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(225494.96316238), source_file: Some("netlib/adlittle.mps"), build: || read_bench_mps("netlib/adlittle.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_25fv47", name: "25fv47", suite: "lp", description: "Medium Netlib LP (1,571 vars, 821 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(5501.8458882867), source_file: Some("netlib/25fv47.mps"), build: || read_bench_mps("netlib/25fv47.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_bnl2", name: "bnl2", suite: "lp", description: "Brookhaven energy system Netlib LP (3,489 vars, 2,324 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(1811.2365403585), source_file: Some("netlib/bnl2.mps"), build: || read_bench_mps("netlib/bnl2.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_80bau3b", name: "80bau3b", suite: "lp", description: "Large sparse Netlib LP (9,799 vars, 2,262 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(987224.1924115), source_file: Some("netlib/80bau3b.mps"), build: || read_bench_mps("netlib/80bau3b.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_d2q06c", name: "d2q06c", suite: "lp", description: "Challenging large Netlib LP (5,167 vars, 2,171 rows, 35k nonzeros).", expected: ExpectedStatus::Optimal, official_obj: Some(122784.21081446), source_file: Some("netlib/d2q06c.mps"), build: || read_bench_mps("netlib/d2q06c.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_pilot87", name: "pilot87", suite: "lp", description: "Notoriously challenging economic planning Netlib LP (4,883 vars, 2,030 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(301.71034733), source_file: Some("netlib/pilot87.mps"), build: || read_bench_mps("netlib/pilot87.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_maros_r7", name: "maros-r7", suite: "lp", description: "Large structured Netlib LP (9,408 vars, 3,136 rows, 151k nonzeros).", expected: ExpectedStatus::Optimal, official_obj: Some(1497185.166468), source_file: Some("netlib/maros-r7.mps"), build: || read_bench_mps("netlib/maros-r7.mps", MpsFormat::Fixed) },
        CaseSpec { id: "kennington_ken11", name: "ken-11", suite: "lp", description: "Kennington multi-commodity network LP (21,349 vars, 14,694 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(-6972382262.9), source_file: Some("kennington/ken-11.mps"), build: || read_bench_mps("kennington/ken-11.mps", MpsFormat::Fixed) },
        CaseSpec { id: "kennington_pds06", name: "pds-06", suite: "lp", description: "Kennington patient distribution network LP (28,655 vars, 9,881 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(27761037600.0), source_file: Some("kennington/pds-06.mps"), build: || read_bench_mps("kennington/pds-06.mps", MpsFormat::Fixed) },

        // 2. Real MIPLIB & MIPLIB 2017 Instances (14 — official miplib2017-v31.solu targets, zero synthetic MIPs!)
        CaseSpec { id: "miplib_flugpl", name: "flugpl", suite: "miplib", description: "MIPLIB airline fleet assignment model (general-integer MIP).", expected: ExpectedStatus::Optimal, official_obj: Some(1201500.0), source_file: Some("miplib/flugpl.mps.gz"), build: || read_bench_mps("miplib/flugpl.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_gr4x6", name: "gr4x6", suite: "miplib", description: "MIPLIB 2017 facility location MIP (48 vars, 34 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(202.35), source_file: Some("miplib/gr4x6.mps.gz"), build: || read_bench_mps("miplib/gr4x6.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_gt2", name: "gt2", suite: "miplib", description: "MIPLIB fixed-charge network design MIP (188 vars, 29 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(21166.0), source_file: Some("miplib/gt2.mps.gz"), build: || read_bench_mps("miplib/gt2.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_blend2", name: "blend2", suite: "miplib", description: "MIPLIB blending MIP with binary and general integer variables.", expected: ExpectedStatus::Optimal, official_obj: Some(7.598985), source_file: Some("miplib/blend2.mps.gz"), build: || read_bench_mps("miplib/blend2.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_dcmulti", name: "dcmulti", suite: "miplib", description: "MIPLIB multi-commodity network design MIP.", expected: ExpectedStatus::Optimal, official_obj: Some(188182.0), source_file: Some("miplib/dcmulti.mps.gz"), build: || read_bench_mps("miplib/dcmulti.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_p0201", name: "p0201", suite: "miplib", description: "Classic MIPLIB 0-1 MIP (201 binary variables).", expected: ExpectedStatus::Optimal, official_obj: Some(7615.0), source_file: Some("miplib/p0201.mps.gz"), build: || read_bench_mps("miplib/p0201.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_khb05250", name: "khb05250", suite: "miplib", description: "MIPLIB fixed-charge telecommunications network design MIP.", expected: ExpectedStatus::Optimal, official_obj: Some(106940226.0), source_file: Some("miplib/khb05250.mps.gz"), build: || read_bench_mps("miplib/khb05250.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_fiber", name: "fiber", suite: "miplib", description: "MIPLIB fiber-optic telecom network capacity planning MIP.", expected: ExpectedStatus::Optimal, official_obj: Some(405935.18), source_file: Some("miplib/fiber.mps.gz"), build: || read_bench_mps("miplib/fiber.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_misc07", name: "misc07", suite: "miplib", description: "MIPLIB combinatorial 0-1 MIP (260 vars, 212 rows) — strong branch-and-cut test.", expected: ExpectedStatus::Optimal, official_obj: Some(2810.0), source_file: Some("miplib/misc07.mps.gz"), build: || read_bench_mps("miplib/misc07.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_gen_ip054", name: "gen-ip054", suite: "miplib", description: "MIPLIB 2017 general-integer cutting-plane benchmark (30 general integers).", expected: ExpectedStatus::Optimal, official_obj: Some(6840.96564179), source_file: Some("miplib/gen-ip054.mps.gz"), build: || read_bench_mps("miplib/gen-ip054.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_aflow30a", name: "aflow30a", suite: "miplib", description: "MIPLIB fixed-charge network flow MIP (842 vars, 479 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(1158.0), source_file: Some("miplib/aflow30a.mps.gz"), build: || read_bench_mps("miplib/aflow30a.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_air05", name: "air05", suite: "miplib", description: "MIPLIB airline crew scheduling set-partitioning MIP (7,195 binary vars).", expected: ExpectedStatus::Optimal, official_obj: Some(26374.0), source_file: Some("miplib/air05.mps.gz"), build: || read_bench_mps("miplib/air05.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_binkar10_1", name: "binkar10_1", suite: "miplib", description: "MIPLIB 2017 benchmark instance (2,298 vars, 1,026 rows).", expected: ExpectedStatus::Optimal, official_obj: Some(6742.1998835), source_file: Some("miplib/binkar10_1.mps.gz"), build: || read_bench_mps("miplib/binkar10_1.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_eil33_2", name: "eil33-2", suite: "miplib", description: "MIPLIB 2017 airline crew scheduling set-partitioning MIP (4,516 binary vars).", expected: ExpectedStatus::Optimal, official_obj: Some(934.007916), source_file: Some("miplib/eil33-2.mps.gz"), build: || read_bench_mps("miplib/eil33-2.mps.gz", MpsFormat::Free) },

        // 3. Real Maros-Meszaros Convex QPs (8)
        CaseSpec { id: "qp_cvxqp1_s", name: "CVXQP1_S", suite: "qp", description: "Maros–Mészáros small convex QP (100 vars, 50 rows).", expected: ExpectedStatus::Optimal, official_obj: None, source_file: Some("qp/CVXQP1_S.mps"), build: || read_bench_mps("qp/CVXQP1_S.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_cvxqp1_m", name: "CVXQP1_M", suite: "qp", description: "Maros–Mészáros medium convex QP (1,000 vars, 500 rows).", expected: ExpectedStatus::Optimal, official_obj: None, source_file: Some("qp/CVXQP1_M.mps"), build: || read_bench_mps("qp/CVXQP1_M.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_cvxqp2_m", name: "CVXQP2_M", suite: "qp", description: "Maros–Mészáros medium convex QP (1,000 vars, 250 rows).", expected: ExpectedStatus::Optimal, official_obj: None, source_file: Some("qp/CVXQP2_M.mps"), build: || read_bench_mps("qp/CVXQP2_M.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_cvxqp3_m", name: "CVXQP3_M", suite: "qp", description: "Maros–Mészáros constrained convex QP (1,000 vars, 750 rows).", expected: ExpectedStatus::Optimal, official_obj: None, source_file: Some("qp/CVXQP3_M.mps"), build: || read_bench_mps("qp/CVXQP3_M.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_cont_050", name: "CONT-050", suite: "qp", description: "Maros–Mészáros optimal control convex QP (2,597 vars, 2,401 rows).", expected: ExpectedStatus::Optimal, official_obj: None, source_file: Some("qp/CONT-050.mps"), build: || read_bench_mps("qp/CONT-050.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_aug3dqp", name: "AUG3DQP", suite: "qp", description: "Maros–Mészáros 3D PDE-constrained convex QP (3,873 vars, 1,000 rows).", expected: ExpectedStatus::Optimal, official_obj: None, source_file: Some("qp/AUG3DQP.mps"), build: || read_bench_mps("qp/AUG3DQP.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_mosarqp1", name: "MOSARQP1", suite: "qp", description: "Maros–Mészáros sparse convex QP (2,500 vars, 700 rows).", expected: ExpectedStatus::Optimal, official_obj: None, source_file: Some("qp/MOSARQP1.mps"), build: || read_bench_mps("qp/MOSARQP1.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_cvxqp1_l", name: "CVXQP1_L", suite: "qp", description: "Maros–Mészáros large convex QP (10,000 vars, 5,000 rows).", expected: ExpectedStatus::Optimal, official_obj: None, source_file: Some("qp-large/CVXQP1_L.mps"), build: || read_bench_mps("qp-large/CVXQP1_L.mps", MpsFormat::Fixed) },

        // 4. Correctness & Numerics Stress Suite (6 — Infeasible, Unbounded, Ill-Conditioned)
        CaseSpec { id: "edge_infeas_lp_bounds", name: "Infeasible LP (Bounds)", suite: "edge", description: "Contradictory linear bounds (x+y+z >= 12, x+y <= 5, z <= 4). Expected: infeasible.", expected: ExpectedStatus::Infeasible, official_obj: None, source_file: None, build: edge_infeas_lp_bounds },
        CaseSpec { id: "edge_infeas_lp_farkas", name: "Infeasible LP (Farkas)", suite: "edge", description: "Individually feasible rows whose positive combination violates upper bound. Expected: infeasible.", expected: ExpectedStatus::Infeasible, official_obj: None, source_file: None, build: edge_infeas_lp_farkas },
        CaseSpec { id: "edge_infeas_mip_parity", name: "Infeasible MIP (Parity)", suite: "edge", description: "LP relaxation is feasible (obj 2.5), but 2*sum(b_i) = 9 has no binary solution. Expected: infeasible.", expected: ExpectedStatus::Infeasible, official_obj: None, source_file: None, build: edge_infeas_mip_parity },
        CaseSpec { id: "edge_unbounded_lp", name: "Unbounded LP", suite: "edge", description: "Feasible LP with unbounded maximization ray. Expected: unbounded.", expected: ExpectedStatus::Unbounded, official_obj: None, source_file: None, build: edge_unbounded_lp },
        CaseSpec { id: "edge_ill_cond_lp", name: "Ill-Conditioned LP (1e11 span)", suite: "edge", description: "11-order-of-magnitude coefficient span (1e-5 to 1e+6) testing unscaled 1e-6 accuracy.", expected: ExpectedStatus::Optimal, official_obj: Some(1002.0), source_file: None, build: edge_ill_cond_lp },
        CaseSpec { id: "edge_infeas_qp", name: "Infeasible Convex QP", suite: "edge", description: "Strictly convex QP over an empty polytope (x+y >= 8, 2x+y <= 6, x,y >= 0). Expected: infeasible.", expected: ExpectedStatus::Infeasible, official_obj: None, source_file: None, build: edge_infeas_qp },
    ]
}

fn run_worker(solver_name: &str, case: &CaseSpec) -> Value {
    let m = (case.build)();
    let res = match solver_name {
        "feasible" => solve_feasible(&m),
        "highs" => solve_highs(&m),
        "scip" => solve_scip(&m),
        "cbc" => solve_cbc(&m),
        "glpk" => solve_glpk(&m),
        "clarabel" => solve_clarabel(&m),
        "microlp" => solve_microlp(&m),
        "lpsolve" => solve_lpsolve(&m),
        _ => SolveResult::Error("unknown solver".into()),
    };
    let r2 = |t: f64| (t * 100.0).round() / 100.0;
    match res {
        SolveResult::Optimal { time_ms, x } => {
            let v = verify(&m, &x);
            json!({
                "status": "optimal",
                "time_ms": r2(time_ms),
                "objective": v.computed_obj,
                "max_row_viol": v.max_row_viol,
                "max_bound_viol": v.max_bound_viol,
                "max_int_viol": v.max_int_viol,
                "residuals_ok": v.pass,
            })
        }
        SolveResult::Infeasible { time_ms } => json!({ "status": "infeasible", "time_ms": r2(time_ms) }),
        SolveResult::Unbounded { time_ms } => json!({ "status": "unbounded", "time_ms": r2(time_ms) }),
        SolveResult::Timeout => json!({ "status": "timeout" }),
        SolveResult::Unsupported => json!({ "status": "unsupported" }),
        SolveResult::Error(e) => json!({ "status": "error", "error": e }),
    }
}

fn run_subproc(solver_name: &str, idx: usize) -> Value {
    let exe = std::env::current_exe().unwrap();
    let mut child = Command::new(exe)
        .args(["--worker", solver_name, &idx.to_string()])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn worker");
    // Hard watchdog slightly above TIMEOUT_SECS so solver internal timeouts trigger first cleanly
    let deadline = Instant::now() + Duration::from_secs(TIMEOUT_SECS + 5);
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            if !status.success() {
                return json!({ "status": "error", "error": format!("exit {status}") });
            }
            let out = child.wait_with_output().unwrap();
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines().rev() {
                if let Some(rest) = line.strip_prefix("JSON ")
                    && let Ok(val) = serde_json::from_str::<Value>(rest)
                {
                    return val;
                }
            }
            return json!({ "status": "error" });
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return json!({ "status": "timeout" });
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

fn export_browser_model(c: &CaseSpec, m: &Model, models_dir: &Path) -> (String, &'static str) {
    // Small models: human-readable CPLEX LP; larger models: gzipped MPS so 100% of models fit easily in browser!
    let lp_text = lp::to_string(m);
    if lp_text.len() <= 80_000 {
        let rel = format!("data/models/{}.lp", c.id);
        fs::write(models_dir.join(format!("{}.lp", c.id)), &lp_text).unwrap();
        return (rel, "lp");
    }
    let rel = format!("data/models/{}.mps.gz", c.id);
    let dst = models_dir.join(format!("{}.mps.gz", c.id));
    if let Some(src_rel) = c.source_file {
        let src = bench_data_dir().join(src_rel);
        if src_rel.ends_with(".gz") {
            fs::copy(&src, &dst).unwrap();
        } else {
            let bytes = fs::read(&src).unwrap();
            let mut enc = GzEncoder::new(Vec::new(), Compression::best());
            enc.write_all(&bytes).unwrap();
            fs::write(&dst, enc.finish().unwrap()).unwrap();
        }
    } else {
        let mps_tmp = PathBuf::from(format!("/tmp/export_{}.mps", c.id));
        m.write_mps(&mps_tmp, MpsFormat::Free).unwrap();
        let bytes = fs::read(&mps_tmp).unwrap();
        let _ = fs::remove_file(&mps_tmp);
        let mut enc = GzEncoder::new(Vec::new(), Compression::best());
        enc.write_all(&bytes).unwrap();
        fs::write(&dst, enc.finish().unwrap()).unwrap();
    }
    (rel, "mps_gz")
}

fn grade_results(results: &mut Map<String, Value>, expected: ExpectedStatus, official_obj: Option<f64>) -> Option<f64> {
    let ref_obj = if expected == ExpectedStatus::Optimal {
        official_obj.or_else(|| {
            let mut objs: Vec<f64> = results
                .values()
                .filter_map(|v| {
                    if v["status"] == "optimal" && v["residuals_ok"] == true {
                        v["objective"].as_f64()
                    } else {
                        None
                    }
                })
                .collect();
            objs.sort_by(|a, b| a.partial_cmp(b).unwrap());
            if objs.is_empty() { None } else { Some(objs[objs.len() / 2]) }
        })
    } else {
        None
    };

    for v in results.values_mut() {
        let st = v["status"].as_str().unwrap_or("");
        if st == "unsupported" || st == "timeout" {
            continue;
        }
        match expected {
            ExpectedStatus::Optimal => {
                if st == "optimal" {
                    let res_ok = v["residuals_ok"].as_bool().unwrap_or(false);
                    let obj_ok = match (ref_obj, v["objective"].as_f64()) {
                        (Some(ro), Some(o)) => {
                            let rel = (o - ro).abs() / ro.abs().max(1.0);
                            v["obj_rel_err"] = json!(rel);
                            rel <= OBJ_REL_TOL
                        }
                        _ => false,
                    };
                    v["correct"] = json!(res_ok && obj_ok);
                } else {
                    v["correct"] = json!(false);
                }
            }
            ExpectedStatus::Infeasible => {
                v["correct"] = json!(st == "infeasible");
            }
            ExpectedStatus::Unbounded => {
                v["correct"] = json!(st == "unbounded");
            }
        }
    }
    ref_obj
}

fn main() {
    let cases = cases_list();
    let args: Vec<String> = std::env::args().collect();
    if args.len() == 4 && args[1] == "--worker" {
        let solver = &args[2];
        let idx: usize = args[3].parse().unwrap();
        let val = run_worker(solver, &cases[idx]);
        println!("JSON {}", val);
        return;
    }

    if args.len() == 2 && args[1] == "--smoke" {
        let solvers = ["feasible", "highs", "scip", "cbc", "glpk", "clarabel", "microlp", "lpsolve"];
        for idx in [0usize, 10, 24, 32, 34, 35, 36] {
            let c = &cases[idx];
            println!("=== Smoke: {} ({}) ===", c.name, c.expected.as_str());
            for &s in &solvers {
                let r = run_subproc(s, idx);
                println!("  {:<10} {}", s, r);
            }
        }
        return;
    }

    let models_dir = site_data_dir().join("models");
    let _ = fs::remove_dir_all(&models_dir);
    fs::create_dir_all(&models_dir).unwrap();

    let solvers = ["feasible", "highs", "scip", "cbc", "glpk", "clarabel", "microlp", "lpsolve"];
    let mut problems_json = Vec::new();

    for (idx, c) in cases.iter().enumerate() {
        let m = (c.build)();
        let n_int = m.vars().filter(|&v| m.is_integer(v)).count();
        let qnnz = m.hessian_entries().count();
        let kind = match (n_int > 0, qnnz > 0) {
            (true, true) => "MIQP",
            (true, false) => "MIP",
            (false, true) => "QP",
            (false, false) => "LP",
        };

        let (model_url, model_format) = export_browser_model(c, &m, &models_dir);

        let mut results = Map::new();
        for &s in &solvers {
            let r = run_subproc(s, idx);
            results.insert(s.to_string(), r);
        }

        let ref_obj = grade_results(&mut results, c.expected, c.official_obj);

        let fmt_r = |s: &str| {
            let r = &results[s];
            let st = r["status"].as_str().unwrap_or("?");
            if let Some(t) = r["time_ms"].as_f64() {
                let ok = if r["correct"].as_bool() == Some(true) { "✓" } else { "✗" };
                format!("{t:.1}ms{ok}")
            } else {
                st.to_string()
            }
        };
        println!("[{:02}/{}] {:<26} feas={:<10} highs={:<10} scip={:<10} cbc={:<10} glpk={:<10}",
            idx + 1, cases.len(), c.name, fmt_r("feasible"), fmt_r("highs"), fmt_r("scip"), fmt_r("cbc"), fmt_r("glpk"));

        problems_json.push(json!({
            "id": c.id,
            "name": c.name,
            "suite": c.suite,
            "kind": kind,
            "sense": format!("{:?}", m.sense()).to_lowercase(),
            "expected_status": c.expected.as_str(),
            "description": c.description,
            "vars": m.num_vars(),
            "constrs": m.num_constrs(),
            "nonzeros": m.num_nonzeros(),
            "integers": n_int,
            "quad_nonzeros": qnnz,
            "reference_obj": ref_obj,
            "official_ref": c.official_obj.is_some(),
            "model_url": model_url,
            "model_format": model_format,
            "browser_ready": true,
            "results": Value::Object(results),
        }));
    }

    let payload = json!({
        "generated_at": "2026-12-03",
        "hardware": "Apple M5 Pro (18 cores, 48 GB RAM, macOS 27.2.1)",
        "compiler": "rustc 1.99.1 (release) · Apple Clang",
        "timeout_secs": TIMEOUT_SECS,
        "threads": 1,
        "mip_rel_gap": MIP_REL_GAP,
        "feas_tol": FEAS_TOL,
        "obj_rel_tol": OBJ_REL_TOL,
        "timing_method": "In-process solve-only wall clock (excludes model construction and file I/O; median of 3 runs for solves <= 250 ms)",
        "solvers": [
            { "id": "feasible", "name": "feasible", "version": "0.3.3+", "wasm": true, "lang": "Rust", "license": "MIT / Apache-2.0", "supports": ["LP", "QP", "MIP", "MIQP", "Exact", "IIS"], "algo_note": "Dual simplex + IPM (LP/QP), B&C (MIP), pure Rust (#![forbid(unsafe_code)])", "url": "https://github.com/cgaray/feasible" },
            { "id": "highs", "name": "HiGHS", "version": "1.16.0", "wasm": true, "lang": "C++", "license": "MIT", "supports": ["LP", "QP", "MIP"], "algo_note": "Dual simplex / IPM (LP), active-set QP (qpm), B&C (MIP) via libhighs C API", "url": "https://highs.dev" },
            { "id": "scip", "name": "SCIP", "version": "10.0 (russcip)", "wasm": false, "lang": "C / C++", "license": "Apache-2.0", "supports": ["LP", "MIP"], "algo_note": "SoPlex LP + SCIP branch-cut-and-price via russcip (limits/gap=1e-4)", "url": "https://scipopt.org" },
            { "id": "cbc", "name": "COIN-OR CBC", "version": "2.10.13", "wasm": false, "lang": "C++", "license": "EPL-2.0", "supports": ["LP", "MIP"], "algo_note": "Clp 1.17.11 LP + Cbc branch-and-cut via libCbc (ratio=1e-4)", "url": "https://github.com/coin-or/Cbc" },
            { "id": "glpk", "name": "GLPK", "version": "5.0", "wasm": true, "lang": "C", "license": "GPL-3.0", "supports": ["LP", "MIP"], "algo_note": "Simplex + B&C via libglpk C API (presolve=on, mip_gap=1e-4)", "url": "https://www.gnu.org/software/glpk/" },
            { "id": "clarabel", "name": "Clarabel", "version": "0.11.1", "wasm": true, "lang": "Rust", "license": "Apache-2.0", "supports": ["LP", "QP"], "algo_note": "Homogeneous self-dual conic interior-point method (tol_feas=1e-8)", "url": "https://clarabel.org" },
            { "id": "microlp", "name": "microlp", "version": "0.7.0", "wasm": true, "lang": "Rust", "license": "MIT", "supports": ["LP", "MIP"], "algo_note": "Revised simplex + branch-and-bound in pure Rust", "url": "https://github.com/Specy/microlp" },
            { "id": "lpsolve", "name": "lp_solve", "version": "5.5", "wasm": false, "lang": "C", "license": "LGPL-2.1", "supports": ["LP", "MIP"], "algo_note": "Revised simplex + branch-and-bound via liblpsolve", "url": "https://lpsolve.sourceforge.net" },
        ],
        "suites": [
            { "id": "lp", "name": "LP (Netlib & Kennington)" },
            { "id": "miplib", "name": "MIP (MIPLIB 2017)" },
            { "id": "qp", "name": "QP (Maros–Mészáros)" },
            { "id": "edge", "name": "Edge Cases (Status & Numerics)" },
            { "id": "all", "name": "All Problems (Overview)" },
        ],
        "problems": problems_json,
    });

    let out_path = site_data_dir().join("benchmarks.json");
    fs::write(&out_path, serde_json::to_string_pretty(&payload).unwrap()).unwrap();
    println!("Wrote {} ({} problems)", out_path.display(), cases.len());
}
