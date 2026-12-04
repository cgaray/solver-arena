//! Reproducible native benchmark generator for `solver-arena`.
//!
//! Runs 7 solvers (`feasible`, `highs`, `scip`, `clarabel`, `microlp`, `glpk`,
//! `lpsolve`) across Netlib/Kennington LPs, structured MIP families, MIPLIB,
//! and Maros-Meszaros Convex QPs, grades every returned solution with the same
//! independent unscaled residual verifier, and emits `site/data/benchmarks.json`
//! plus individual model files under `site/data/models/`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use clarabel::algebra::CscMatrix;
use clarabel::solver::SupportedConeT::{NonnegativeConeT, ZeroConeT};
use clarabel::solver::implementations::default::DefaultSettingsBuilder;
use clarabel::solver::{DefaultSolver, IPSolver, SolverStatus};
use feasible::io::{MpsFormat, lp};
use feasible::{Model, Options, Outcome, Sense};
use good_lp::solvers::clarabel::clarabel;
use good_lp::solvers::feasible::feasible;
use good_lp::solvers::highs::highs;
use good_lp::solvers::lpsolve::lp_solve;
use good_lp::solvers::microlp::microlp;
use good_lp::solvers::scip::scip;
use good_lp::variable::UnsolvedProblem;
use good_lp::{Constraint, Expression, ProblemVariables, Solution, SolverModel, Variable, constraint, variable};
use serde_json::{Map, Value, json};

const TIMEOUT_SECS: u64 = 20;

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

struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self { Self(seed) }
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn f64(&mut self) -> f64 { (self.next_u64() >> 11) as f64 / ((1u64 << 53) as f64) }
    fn range_i64(&mut self, lo: i64, hi: i64) -> i64 { lo + (self.next_u64() % ((hi - lo + 1) as u64)) as i64 }
}

struct CaseSpec {
    id: &'static str,
    name: &'static str,
    suite: &'static str,
    description: &'static str,
    mps_path: Option<(&'static str, MpsFormat)>,
    build: fn() -> Model,
}

fn read_bench_mps(rel: &str, fmt: MpsFormat) -> Model {
    let p = bench_data_dir().join(rel);
    Model::read_mps(&p, fmt).unwrap_or_else(|e| panic!("read {p:?}: {e}"))
}

// ---------- Structured Synthetic MIP Builders ----------

fn syn_nurse_rostering() -> Model {
    let mut rng = Rng::new(2001);
    let (nn, nd, ns) = (15, 14, 3);
    let mut m = Model::new(Sense::Minimize);
    m.set_name("nurse_rostering_15x14");
    let mut x = Vec::with_capacity(nn * nd * ns);
    for n in 0..nn {
        for d in 0..nd {
            for s in 0..ns {
                let pref = rng.range_i64(1, 15) as f64 + (s as f64) * 3.0;
                let v = m.add_bin_var(pref);
                m.set_var_name(v, format!("n{n}_d{d}_s{s}"));
                x.push(v);
            }
        }
    }
    let idx = |n: usize, d: usize, s: usize| x[(n * nd + d) * ns + s];
    for n in 0..nn {
        for d in 0..nd {
            let mut e = feasible::LinExpr::new();
            for s in 0..ns { e.add_term(idx(n, d, s), 1.0); }
            m.add_constr(e, ..=1.0);
        }
        for d in 0..nd - 1 {
            m.add_constr(idx(n, d, 2) + idx(n, d + 1, 0), ..=1.0);
        }
        let mut tot = feasible::LinExpr::new();
        for d in 0..nd { for s in 0..ns { tot.add_term(idx(n, d, s), 1.0); } }
        m.add_constr(tot, 5.0..=9.0);
    }
    let req = [4.0, 3.0, 2.0];
    for d in 0..nd {
        for s in 0..ns {
            let mut e = feasible::LinExpr::new();
            for n in 0..nn { e.add_term(idx(n, d, s), 1.0); }
            m.add_constr(e, req[s]..);
        }
    }
    m
}

fn syn_lot_sizing() -> Model {
    let mut rng = Rng::new(2002);
    let (nt, ni) = (20, 8);
    let mut m = Model::new(Sense::Minimize);
    m.set_name("lot_sizing_20x8");
    let mut y = vec![vec![]; ni];
    let mut p = vec![vec![]; ni];
    let mut inv = vec![vec![]; ni];
    let mut demands = vec![vec![0.0; nt]; ni];
    let mut big_m = vec![0.0; ni];
    for i in 0..ni {
        let setup = rng.range_i64(40, 140) as f64;
        let hold = 0.5 + 2.0 * rng.f64();
        let prod = rng.range_i64(2, 10) as f64;
        let mut tot = 0.0;
        for t in 0..nt {
            let d = rng.range_i64(5, 25) as f64;
            demands[i][t] = d;
            tot += d;
            let yi = m.add_bin_var(setup); m.set_var_name(yi, format!("y_{i}_{t}"));
            let pi = m.add_var(0.0.., prod); m.set_var_name(pi, format!("p_{i}_{t}"));
            let ii = m.add_var(0.0.., hold); m.set_var_name(ii, format!("inv_{i}_{t}"));
            y[i].push(yi); p[i].push(pi); inv[i].push(ii);
        }
        big_m[i] = (tot / 3.0).max(50.0);
    }
    for i in 0..ni {
        for t in 0..nt {
            let mut e = feasible::LinExpr::new();
            if t > 0 { e.add_term(inv[i][t - 1], 1.0); }
            e.add_term(p[i][t], 1.0);
            e.add_term(inv[i][t], -1.0);
            m.add_constr(e, demands[i][t]);
            m.add_constr(p[i][t] - big_m[i] * y[i][t], ..=0.0);
        }
    }
    for t in 0..nt {
        let mut e = feasible::LinExpr::new();
        let mut pd = 0.0;
        for i in 0..ni {
            e.add_term(p[i][t], 1.0);
            e.add_term(y[i][t], 6.0);
            pd += demands[i][t];
        }
        m.add_constr(e, ..=(1.35 * pd + 40.0));
    }
    m
}

fn syn_independent_set() -> Model {
    let mut rng = Rng::new(2003);
    let n = 100;
    let mut m = Model::new(Sense::Maximize);
    m.set_name("independent_set_100");
    let xs: Vec<_> = (0..n).map(|i| {
        let v = m.add_bin_var(rng.range_i64(10, 100) as f64);
        m.set_var_name(v, format!("v{i}"));
        v
    }).collect();
    for i in 0..n {
        for j in (i + 1)..n {
            if rng.f64() < 0.14 {
                m.add_constr(xs[i] + xs[j], ..=1.0);
            }
        }
    }
    m
}

fn syn_cutting_stock() -> Model {
    let mut rng = Rng::new(2004);
    let (n, mc) = (80, 30);
    let mut m = Model::new(Sense::Minimize);
    m.set_name("cutting_stock_80");
    let xs: Vec<_> = (0..n).map(|i| {
        let v = m.add_int_var(0.0..=20.0, rng.range_i64(10, 60) as f64);
        m.set_var_name(v, format!("pat{i}"));
        v
    }).collect();
    for i in 0..mc {
        let mut e = feasible::LinExpr::new();
        for (j, &x) in xs.iter().enumerate() {
            if rng.f64() < 0.15 || j == i {
                e.add_term(x, rng.range_i64(1, 5) as f64);
            }
        }
        m.add_constr(e, (rng.range_i64(12, 30) as f64)..);
    }
    m
}

fn syn_network_design() -> Model {
    let mut rng = Rng::new(2005);
    let (nn, nk) = (30, 4);
    let mut arcs = Vec::new();
    for u in 0..nn {
        arcs.push((u, (u + 1) % nn));
        arcs.push(((u + 1) % nn, u));
    }
    while arcs.len() < 110 {
        let u = (rng.next_u64() as usize) % nn;
        let v = (rng.next_u64() as usize) % nn;
        if u != v && !arcs.contains(&(u, v)) { arcs.push((u, v)); }
    }
    let na = arcs.len();
    let mut m = Model::new(Sense::Minimize);
    m.set_name("network_design_30n_110a");
    let mut y = Vec::with_capacity(na);
    let mut cap = Vec::with_capacity(na);
    for a in 0..na {
        let yi = m.add_bin_var(rng.range_i64(30, 120) as f64);
        m.set_var_name(yi, format!("open_{a}"));
        y.push(yi);
        cap.push(rng.range_i64(35, 70) as f64);
    }
    let mut f = vec![vec![]; nk];
    for k in 0..nk {
        for a in 0..na {
            let v = m.add_var(0.0.., rng.range_i64(1, 10) as f64);
            m.set_var_name(v, format!("f{k}_{a}"));
            f[k].push(v);
        }
    }
    for k in 0..nk {
        let src = (k * 7) % nn;
        let dst = (src + 13) % nn;
        let dem = rng.range_i64(10, 20) as f64;
        for u in 0..nn {
            let mut bal = feasible::LinExpr::new();
            for (a, &(i, j)) in arcs.iter().enumerate() {
                if i == u { bal.add_term(f[k][a], 1.0); }
                if j == u { bal.add_term(f[k][a], -1.0); }
            }
            let rhs = if u == src { dem } else if u == dst { -dem } else { 0.0 };
            m.add_constr(bal, rhs);
        }
    }
    for a in 0..na {
        let mut tot = feasible::LinExpr::new();
        for k in 0..nk { tot.add_term(f[k][a], 1.0); }
        tot.add_term(y[a], -cap[a]);
        m.add_constr(tot, ..=0.0);
    }
    m
}

fn syn_mknap_150x10() -> Model {
    let mut rng = Rng::new(1001);
    let (n, mc) = (150, 10);
    let mut m = Model::new(Sense::Maximize);
    m.set_name("mknap_150x10");
    let xs: Vec<_> = (0..n).map(|i| {
        let v = m.add_bin_var(rng.range_i64(10, 100) as f64);
        m.set_var_name(v, format!("x{i}"));
        v
    }).collect();
    for _ in 0..mc {
        let mut e = feasible::LinExpr::new();
        let mut tot = 0.0;
        for &x in &xs {
            let w = rng.range_i64(5, 50) as f64;
            tot += w;
            e.add_term(x, w);
        }
        m.add_constr(e, ..=(0.45 * tot));
    }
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
    let pass = max_bound_viol <= 1e-4 && max_row_viol <= 1e-4 && max_int_viol <= 1e-4 && computed_obj.is_finite();
    Verified { max_row_viol, max_bound_viol, max_int_viol, computed_obj, pass }
}

// ---------- Solver Adapters ----------

fn model_to_good_lp(m: &Model) -> (UnsolvedProblem, Vec<Constraint>, Vec<Variable>) {
    let mut vars = ProblemVariables::new();
    let mut gv = Vec::with_capacity(m.num_vars());
    for v in m.vars() {
        let (lb, ub) = m.bounds(v);
        let mut vd = variable();
        if lb.is_finite() { vd = vd.min(lb); }
        if ub.is_finite() { vd = vd.max(ub); }
        if m.is_integer(v) { vd = vd.integer(); }
        gv.push(vars.add(vd));
    }
    let mut obj = Expression::default();
    for v in m.vars() {
        let c = m.obj(v);
        if c != 0.0 { obj += c * gv[v.index()]; }
    }
    let mut row_exprs: Vec<Expression> = (0..m.num_constrs()).map(|_| Expression::default()).collect();
    for v in m.vars() {
        let g = gv[v.index()];
        for (c, a) in m.column(v) {
            if a != 0.0 { row_exprs[c.index()] += a * g; }
        }
    }
    let mut cons = Vec::with_capacity(m.num_constrs());
    for (c, expr) in m.constrs().zip(row_exprs) {
        let (lb, ub) = m.constr_bounds(c);
        match (lb.is_finite(), ub.is_finite()) {
            (true, true) if (lb - ub).abs() <= 1e-12 => cons.push(constraint!(expr == lb)),
            (true, true) => {
                cons.push(constraint!(expr.clone() >= lb));
                cons.push(constraint!(expr <= ub));
            }
            (false, true) => cons.push(constraint!(expr <= ub)),
            (true, false) => cons.push(constraint!(expr >= lb)),
            (false, false) => {}
        }
    }
    let pb = match m.sense() {
        Sense::Minimize => vars.minimise(obj),
        Sense::Maximize => vars.maximise(obj),
    };
    (pb, cons, gv)
}

fn solve_good_lp<S: good_lp::Solver + Copy>(solver: S, m: &Model) -> Result<(f64, Vec<f64>), String> {
    let run_once = || -> Result<(Duration, Vec<f64>), String> {
        let (pb, cons, gv) = model_to_good_lp(m);
        let t0 = Instant::now();
        let mut modl = pb.using(solver);
        for c in cons { modl = modl.with(c); }
        let sol = modl.solve().map_err(|e| format!("{e}"))?;
        let dt = t0.elapsed();
        let x: Vec<f64> = gv.iter().map(|&v| sol.value(v)).collect();
        Ok((dt, x))
    };
    let (d0, x0) = run_once()?;
    if d0.as_millis() > 350 {
        return Ok((d0.as_secs_f64() * 1000.0, x0));
    }
    let mut ts = vec![d0.as_secs_f64() * 1000.0];
    for _ in 0..2 {
        let (d, _) = run_once()?;
        ts.push(d.as_secs_f64() * 1000.0);
    }
    ts.sort_by(|a, b| a.partial_cmp(b).unwrap());
    Ok((ts[1], x0))
}

fn solve_feasible_direct(m: &Model) -> Result<(f64, Vec<f64>), String> {
    let run_once = || -> Result<(Duration, Vec<f64>), String> {
        let t0 = Instant::now();
        let out = m.solve(&Options::default()).map_err(|e| e.to_string())?;
        let dt = t0.elapsed();
        match out {
            Outcome::Optimal(sol) => Ok((dt, sol.values().to_vec())),
            other => Err(format!("{other:?}")),
        }
    };
    let (d0, x0) = run_once()?;
    if d0.as_millis() > 350 { return Ok((d0.as_secs_f64() * 1000.0, x0)); }
    let mut ts = vec![d0.as_secs_f64() * 1000.0];
    for _ in 0..2 { let (d, _) = run_once()?; ts.push(d.as_secs_f64() * 1000.0); }
    ts.sort_by(|a, b| a.partial_cmp(b).unwrap());
    Ok((ts[1], x0))
}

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

fn solve_clarabel_qp(m: &Model) -> Result<(f64, Vec<f64>), String> {
    if m.has_integers() { return Err("UNSUPPORTED".into()); }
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
    let t0 = Instant::now();
    let settings = DefaultSettingsBuilder::default().verbose(false).tol_feas(1e-8).build().map_err(|e| format!("{e}"))?;
    let mut solver = DefaultSolver::new(&p_mat, &q, &a_mat, &b, &cones, settings).map_err(|e| e.to_string())?;
    solver.solve();
    let dt = t0.elapsed().as_secs_f64() * 1000.0;
    match solver.solution.status {
        SolverStatus::Solved | SolverStatus::AlmostSolved => Ok((dt, solver.solution.x)),
        other => Err(format!("{other:?}")),
    }
}

fn solve_highs_cli_qp(mps_rel: &str, m: &Model) -> Result<(f64, Vec<f64>), String> {
    let p = bench_data_dir().join(mps_rel);
    let sol_path = PathBuf::from(format!("/tmp/highs_qp_{}.sol", std::process::id()));
    let _ = fs::remove_file(&sol_path);
    let t0 = Instant::now();
    let highs_bin = std::env::var("HIGHS_BIN").unwrap_or_else(|_| "highs".to_string());
    let out = Command::new(&highs_bin)
        .args([p.to_str().unwrap(), "--time_limit", &TIMEOUT_SECS.to_string(), "--solution_file", sol_path.to_str().unwrap()])
        .output()
        .map_err(|e| e.to_string())?;
    let wall_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let stdout = String::from_utf8_lossy(&out.stdout);
    if !stdout.contains("Model status        : Optimal") {
        let _ = fs::remove_file(&sol_path);
        return Err(if stdout.contains("Time limit") { "TIMEOUT".into() } else { "ERR".into() });
    }
    // Parse HiGHS run time
    let mut run_ms = wall_ms;
    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix("HiGHS run time      :")
            && let Ok(secs) = rest.trim().parse::<f64>()
        {
            run_ms = (secs * 1000.0).max(0.1);
        }
    }
    let sol_text = fs::read_to_string(&sol_path).unwrap_or_default();
    let _ = fs::remove_file(&sol_path);
    let mut by_name: HashMap<String, f64> = HashMap::new();
    let mut in_cols = false;
    for line in sol_text.lines() {
        let t = line.trim();
        if t == "# Columns" || t.starts_with("# Columns ") { in_cols = true; continue; }
        if t.starts_with("# Rows") { break; }
        if in_cols && !t.is_empty() && !t.starts_with('#') {
            let mut it = t.split_whitespace();
            if let (Some(name), Some(val_s)) = (it.next(), it.next())
                && let Ok(v) = val_s.parse::<f64>()
            {
                by_name.insert(name.to_string(), v);
            }
        }
    }
    let x: Vec<f64> = m.vars().map(|v| {
        let name = m.var_name(v).unwrap_or("");
        *by_name.get(name).unwrap_or(&0.0)
    }).collect();
    Ok((run_ms, x))
}

fn write_glpk_lp(m: &Model, path: &Path) -> Result<(), String> {
    use std::fmt::Write as _;
    let mut out = String::new();
    out.push_str(match m.sense() {
        Sense::Minimize => "Minimize\n obj:",
        Sense::Maximize => "Maximize\n obj:",
    });
    let mut any_obj = false;
    for v in m.vars() {
        let c = m.obj(v);
        if c != 0.0 {
            let _ = write!(out, " {:+.17e} v{}", c, v.index());
            any_obj = true;
        }
    }
    if !any_obj && m.num_vars() > 0 {
        out.push_str(" 0 v0");
    }
    out.push_str("\nSubject To\n");
    let mut rows: Vec<Vec<(usize, f64)>> = vec![Vec::new(); m.num_constrs()];
    for v in m.vars() {
        for (c, a) in m.column(v) {
            if a != 0.0 {
                rows[c.index()].push((v.index(), a));
            }
        }
    }
    let write_row = |out: &mut String, label: &str, terms: &[(usize, f64)], op: &str, rhs: f64| {
        let _ = write!(out, " {label}:");
        if terms.is_empty() {
            out.push_str(" 0 v0");
        } else {
            for &(j, a) in terms {
                let _ = write!(out, " {:+.17e} v{j}", a);
            }
        }
        let _ = writeln!(out, " {op} {:.17e}", rhs);
    };
    for c in m.constrs() {
        let (lb, ub) = m.constr_bounds(c);
        let i = c.index();
        match (lb.is_finite(), ub.is_finite()) {
            (true, true) if (lb - ub).abs() <= 1e-12 => write_row(&mut out, &format!("r{i}"), &rows[i], "=", lb),
            (true, true) => {
                write_row(&mut out, &format!("r{i}_l"), &rows[i], ">=", lb);
                write_row(&mut out, &format!("r{i}_u"), &rows[i], "<=", ub);
            }
            (false, true) => write_row(&mut out, &format!("r{i}"), &rows[i], "<=", ub),
            (true, false) => write_row(&mut out, &format!("r{i}"), &rows[i], ">=", lb),
            (false, false) => {}
        }
    }
    out.push_str("Bounds\n");
    for v in m.vars() {
        let (lb, ub) = m.bounds(v);
        let j = v.index();
        match (lb.is_finite(), ub.is_finite()) {
            (true, true) if (lb - ub).abs() <= 1e-12 => {
                let _ = writeln!(out, " v{j} = {:.17e}", lb);
            }
            (true, true) => {
                let _ = writeln!(out, " {:.17e} <= v{j} <= {:.17e}", lb, ub);
            }
            (true, false) => {
                let _ = writeln!(out, " {:.17e} <= v{j} <= +inf", lb);
            }
            (false, true) => {
                let _ = writeln!(out, " -inf <= v{j} <= {:.17e}", ub);
            }
            (false, false) => {
                let _ = writeln!(out, " v{j} free");
            }
        }
    }
    let ints: Vec<usize> = m.vars().filter(|&v| m.is_integer(v)).map(|v| v.index()).collect();
    if !ints.is_empty() {
        out.push_str("General\n");
        for chunk in ints.chunks(16) {
            out.push(' ');
            for &j in chunk {
                let _ = write!(out, " v{j}");
            }
            out.push('\n');
        }
    }
    out.push_str("End\n");
    fs::write(path, out).map_err(|e| e.to_string())
}

fn solve_glpk_cli(m: &Model) -> Result<(f64, Vec<f64>), String> {
    if m.has_quadratic() { return Err("UNSUPPORTED".into()); }
    let pid = std::process::id();
    let lp_path = PathBuf::from(format!("/tmp/glpk_{pid}.lp"));
    let sol_path = PathBuf::from(format!("/tmp/glpk_{pid}.sol"));
    let out_path = PathBuf::from(format!("/tmp/glpk_{pid}.out"));
    let _ = fs::remove_file(&sol_path);
    let _ = fs::remove_file(&out_path);
    write_glpk_lp(m, &lp_path)?;
    let t0 = Instant::now();
    let glpsol_bin = std::env::var("GLPSOL_BIN").unwrap_or_else(|_| "glpsol".to_string());
    let out = Command::new(&glpsol_bin)
        .args([
            "--cpxlp",
            lp_path.to_str().unwrap(),
            "--tmlim",
            &TIMEOUT_SECS.to_string(),
            "-w",
            sol_path.to_str().unwrap(),
            "-o",
            out_path.to_str().unwrap(),
        ])
        .output()
        .map_err(|e| e.to_string())?;
    let ms = t0.elapsed().as_secs_f64() * 1000.0;
    let _ = fs::remove_file(&lp_path);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let is_opt = stdout.contains("INTEGER OPTIMAL SOLUTION FOUND") || stdout.contains("OPTIMAL LP SOLUTION FOUND") || stdout.contains("OPTIMAL SOLUTION FOUND");
    if !is_opt {
        let _ = fs::remove_file(&sol_path);
        let _ = fs::remove_file(&out_path);
        return Err(if stdout.contains("TIME LIMIT EXCEEDED") { "TIMEOUT".into() } else { "ERR".into() });
    }
    // Map GLPK's 1-based column index -> original variable index using `-o` column table.
    let human_text = fs::read_to_string(&out_path).unwrap_or_default();
    let _ = fs::remove_file(&out_path);
    let mut col1_to_var: HashMap<usize, usize> = HashMap::new();
    let mut in_cols = false;
    for line in human_text.lines() {
        if line.contains("No. Column name") {
            in_cols = true;
            continue;
        }
        if !in_cols {
            continue;
        }
        if line.starts_with("Karush-Kuhn-Tucker") || line.starts_with("Integer feasibility") || line.starts_with("End of output") {
            break;
        }
        let mut it = line.split_whitespace();
        if let (Some(no_s), Some(name)) = (it.next(), it.next())
            && let Ok(col1) = no_s.parse::<usize>()
            && let Some(rest) = name.strip_prefix('v')
            && let Ok(j) = rest.parse::<usize>()
            && j < m.num_vars()
        {
            col1_to_var.insert(col1, j);
        }
    }
    // Read exact full-precision primal values from `-w` file:
    // LP: `j <col1> <stat> <prim> <dual>`, MIP: `j <col1> <val>`.
    let sol_text = fs::read_to_string(&sol_path).unwrap_or_default();
    let _ = fs::remove_file(&sol_path);
    let mut x = vec![0.0; m.num_vars()];
    let is_mip = m.has_integers();
    for line in sol_text.lines() {
        let mut it = line.split_whitespace();
        if it.next() == Some("j")
            && let Some(col_s) = it.next()
            && let Ok(col1) = col_s.parse::<usize>()
            && let Some(&j) = col1_to_var.get(&col1)
        {
            let val_s = if is_mip { it.next() } else { let _ = it.next(); it.next() };
            if let Some(vs) = val_s && let Ok(v) = vs.parse::<f64>() {
                x[j] = v;
            }
        }
    }
    Ok((ms, x))
}

fn cases_list() -> Vec<CaseSpec> {
    vec![
        // Real Netlib & Kennington LPs
        CaseSpec { id: "netlib_afiro", name: "afiro", suite: "lp", description: "Classic small Netlib LP (32 vars, 27 rows) — solver startup baseline.", mps_path: Some(("netlib/afiro.mps", MpsFormat::Fixed)), build: || read_bench_mps("netlib/afiro.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_adlittle", name: "adlittle", suite: "lp", description: "Classic small Netlib LP (97 vars, 56 rows).", mps_path: Some(("netlib/adlittle.mps", MpsFormat::Fixed)), build: || read_bench_mps("netlib/adlittle.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_25fv47", name: "25fv47", suite: "lp", description: "Medium Netlib LP (1,571 vars, 821 rows).", mps_path: Some(("netlib/25fv47.mps", MpsFormat::Fixed)), build: || read_bench_mps("netlib/25fv47.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_bnl2", name: "bnl2", suite: "lp", description: "Brookhaven energy system Netlib LP (3,489 vars, 2,324 rows).", mps_path: Some(("netlib/bnl2.mps", MpsFormat::Fixed)), build: || read_bench_mps("netlib/bnl2.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_80bau3b", name: "80bau3b", suite: "lp", description: "Large sparse Netlib LP (9,799 vars, 2,262 rows).", mps_path: Some(("netlib/80bau3b.mps", MpsFormat::Fixed)), build: || read_bench_mps("netlib/80bau3b.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_pilot87", name: "pilot87", suite: "lp", description: "Notoriously challenging economic planning Netlib LP (4,883 vars, 2,030 rows).", mps_path: Some(("netlib/pilot87.mps", MpsFormat::Fixed)), build: || read_bench_mps("netlib/pilot87.mps", MpsFormat::Fixed) },
        CaseSpec { id: "netlib_maros_r7", name: "maros-r7", suite: "lp", description: "Large structured Netlib LP (9,408 vars, 3,136 rows).", mps_path: Some(("netlib/maros-r7.mps", MpsFormat::Fixed)), build: || read_bench_mps("netlib/maros-r7.mps", MpsFormat::Fixed) },
        CaseSpec { id: "kennington_ken11", name: "ken-11", suite: "lp", description: "Large Kennington multi-commodity network LP (21,349 vars, 14,694 rows).", mps_path: Some(("kennington/ken-11.mps", MpsFormat::Fixed)), build: || read_bench_mps("kennington/ken-11.mps", MpsFormat::Fixed) },
        // Structured MIP Families
        CaseSpec { id: "mip_nurse_rostering", name: "Nurse Rostering (15×14)", suite: "synth_mip", description: "15 nurses × 14 days × 3 shifts with coverage, rest, and shift-count limits (630 binary vars).", mps_path: None, build: syn_nurse_rostering },
        CaseSpec { id: "mip_lot_sizing", name: "Capacitated Lot-Sizing (20×8)", suite: "synth_mip", description: "Multi-item production planning with big-M setup binaries and shared capacity (160 binary + 320 continuous).", mps_path: None, build: syn_lot_sizing },
        CaseSpec { id: "mip_independent_set", name: "Max Independent Set (100n)", suite: "synth_mip", description: "Weighted vertex packing on a 100-node random graph (~700 conflict edges, 100 binary vars).", mps_path: None, build: syn_independent_set },
        CaseSpec { id: "mip_cutting_stock", name: "Cutting Stock (80 gen-int)", suite: "synth_mip", description: "General-integer pattern selection with integer bounds 0..=20 and 30 demand rows.", mps_path: None, build: syn_cutting_stock },
        CaseSpec { id: "mip_network_design", name: "Fixed-Charge Network Design", suite: "synth_mip", description: "30-node, 110-arc multicommodity network design with fixed arc opening costs.", mps_path: None, build: syn_network_design },
        CaseSpec { id: "mip_mknap_150", name: "Multi-Knapsack (150×10)", suite: "synth_mip", description: "Dense 10-dimensional 0-1 knapsack with 150 binary items.", mps_path: None, build: syn_mknap_150x10 },
        // Real MIPLIB MIPs
        CaseSpec { id: "miplib_flugpl", name: "flugpl", suite: "miplib", description: "MIPLIB airline fleet assignment model (small general-integer MIP).", mps_path: Some(("miplib/flugpl.mps.gz", MpsFormat::Free)), build: || read_bench_mps("miplib/flugpl.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_blend2", name: "blend2", suite: "miplib", description: "MIPLIB blending MIP with binary and general integer variables.", mps_path: Some(("miplib/blend2.mps.gz", MpsFormat::Free)), build: || read_bench_mps("miplib/blend2.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_dcmulti", name: "dcmulti", suite: "miplib", description: "MIPLIB multi-commodity network design MIP.", mps_path: Some(("miplib/dcmulti.mps.gz", MpsFormat::Free)), build: || read_bench_mps("miplib/dcmulti.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_p0201", name: "p0201", suite: "miplib", description: "Classic MIPLIB 0-1 MIP (201 binary variables).", mps_path: Some(("miplib/p0201.mps.gz", MpsFormat::Free)), build: || read_bench_mps("miplib/p0201.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_khb05250", name: "khb05250", suite: "miplib", description: "MIPLIB fixed-charge telecommunications network design MIP.", mps_path: Some(("miplib/khb05250.mps.gz", MpsFormat::Free)), build: || read_bench_mps("miplib/khb05250.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_fiber", name: "fiber", suite: "miplib", description: "MIPLIB fiber-optic telecom network capacity planning MIP.", mps_path: Some(("miplib/fiber.mps.gz", MpsFormat::Free)), build: || read_bench_mps("miplib/fiber.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_aflow30a", name: "aflow30a", suite: "miplib", description: "MIPLIB fixed-charge network flow MIP.", mps_path: Some(("miplib/aflow30a.mps.gz", MpsFormat::Free)), build: || read_bench_mps("miplib/aflow30a.mps.gz", MpsFormat::Free) },
        CaseSpec { id: "miplib_eil33_2", name: "eil33-2", suite: "miplib", description: "MIPLIB airline crew scheduling set-partitioning MIP.", mps_path: Some(("miplib/eil33-2.mps.gz", MpsFormat::Free)), build: || read_bench_mps("miplib/eil33-2.mps.gz", MpsFormat::Free) },
        // Real Maros-Meszaros Convex QPs
        CaseSpec { id: "qp_cvxqp1_s", name: "CVXQP1_S", suite: "qp", description: "Maros-Meszaros small convex QP (100 vars, 50 rows).", mps_path: Some(("qp/CVXQP1_S.mps", MpsFormat::Fixed)), build: || read_bench_mps("qp/CVXQP1_S.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_cvxqp1_m", name: "CVXQP1_M", suite: "qp", description: "Maros-Meszaros medium convex QP (1,000 vars, 500 rows).", mps_path: Some(("qp/CVXQP1_M.mps", MpsFormat::Fixed)), build: || read_bench_mps("qp/CVXQP1_M.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_cvxqp2_m", name: "CVXQP2_M", suite: "qp", description: "Maros-Meszaros medium convex QP (1,000 vars, 250 rows).", mps_path: Some(("qp/CVXQP2_M.mps", MpsFormat::Fixed)), build: || read_bench_mps("qp/CVXQP2_M.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_cont_050", name: "CONT-050", suite: "qp", description: "Maros-Meszaros optimal control convex QP (2,597 vars, 2,401 rows).", mps_path: Some(("qp/CONT-050.mps", MpsFormat::Fixed)), build: || read_bench_mps("qp/CONT-050.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_aug3dqp", name: "AUG3DQP", suite: "qp", description: "Maros-Meszaros 3D PDE-constrained convex QP (3,873 vars, 1,000 rows).", mps_path: Some(("qp/AUG3DQP.mps", MpsFormat::Fixed)), build: || read_bench_mps("qp/AUG3DQP.mps", MpsFormat::Fixed) },
        CaseSpec { id: "qp_cvxqp1_l", name: "CVXQP1_L", suite: "qp", description: "Maros-Meszaros large convex QP (10,000 vars, 5,000 rows).", mps_path: Some(("qp-large/CVXQP1_L.mps", MpsFormat::Fixed)), build: || read_bench_mps("qp-large/CVXQP1_L.mps", MpsFormat::Fixed) },
    ]
}

fn run_worker(solver_name: &str, case: &CaseSpec) -> Value {
    let m = (case.build)();
    let is_qp = m.has_quadratic();
    let is_mip = m.has_integers();
    if is_qp && !matches!(solver_name, "feasible" | "highs" | "clarabel") {
        return json!({ "status": "unsupported" });
    }
    if is_mip && solver_name == "clarabel" {
        return json!({ "status": "unsupported" });
    }
    let res = match solver_name {
        "feasible" => if is_qp { solve_feasible_direct(&m) } else { solve_good_lp(feasible, &m) },
        "highs" => if is_qp {
            solve_highs_cli_qp(case.mps_path.unwrap().0, &m)
        } else {
            solve_good_lp(highs, &m)
        },
        "scip" => solve_good_lp(scip, &m),
        "microlp" => solve_good_lp(microlp, &m),
        "clarabel" => if is_qp { solve_clarabel_qp(&m) } else { solve_good_lp(clarabel, &m) },
        "lpsolve" => solve_good_lp(lp_solve, &m),
        "glpk" => solve_glpk_cli(&m),
        _ => Err("unknown".into()),
    };
    match res {
        Ok((ms, x)) => {
            let v = verify(&m, &x);
            json!({
                "status": "optimal",
                "time_ms": (ms * 100.0).round() / 100.0,
                "objective": v.computed_obj,
                "max_row_viol": v.max_row_viol,
                "max_bound_viol": v.max_bound_viol,
                "max_int_viol": v.max_int_viol,
                "residuals_ok": v.pass,
            })
        }
        Err(e) if e == "TIMEOUT" => json!({ "status": "timeout" }),
        Err(e) if e == "UNSUPPORTED" => json!({ "status": "unsupported" }),
        Err(e) => json!({ "status": "error", "error": e }),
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
    let deadline = Instant::now() + Duration::from_secs(TIMEOUT_SECS);
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            if !status.success() {
                return json!({ "status": "error" });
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
        std::thread::sleep(Duration::from_millis(10));
    }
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

    if args.len() == 3 && args[1] == "--update-solver" {
        let target = args[2].as_str();
        let out_path = site_data_dir().join("benchmarks.json");
        let mut payload: Value = serde_json::from_str(&fs::read_to_string(&out_path).unwrap()).unwrap();
        let problems = payload["problems"].as_array_mut().unwrap();
        for (idx, c) in cases.iter().enumerate() {
            let r = run_subproc(target, idx);
            let p = problems.iter_mut().find(|p| p["id"] == c.id).expect("problem id");
            let results = p["results"].as_object_mut().unwrap();
            results.insert(target.to_string(), r);
            // Recompute consensus reference objective and correctness flags
            let mut ref_objs: Vec<f64> = results
                .values()
                .filter_map(|v| {
                    if v["status"] == "optimal" && v["residuals_ok"] == true {
                        v["objective"].as_f64()
                    } else {
                        None
                    }
                })
                .collect();
            ref_objs.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let ref_obj = if ref_objs.is_empty() { None } else { Some(ref_objs[ref_objs.len() / 2]) };
            for v in results.values_mut() {
                if v["status"] == "optimal" {
                    let res_ok = v["residuals_ok"].as_bool().unwrap_or(false);
                    let obj_ok = match (ref_obj, v["objective"].as_f64()) {
                        (Some(ro), Some(o)) => {
                            let rel = (o - ro).abs() / ro.abs().max(1.0);
                            v["obj_rel_err"] = json!(rel);
                            rel <= 1e-3
                        }
                        _ => false,
                    };
                    v["correct"] = json!(res_ok && obj_ok);
                }
            }
            p["reference_obj"] = json!(ref_obj);
            let st = &p["results"][target];
            println!("[{:02}/{}] {:<28} {} = {:?} time={:?} correct={:?} row_viol={:?}",
                idx + 1, cases.len(), c.name, target, st["status"], st["time_ms"], st["correct"], st["max_row_viol"]);
        }
        fs::write(&out_path, serde_json::to_string_pretty(&payload).unwrap()).unwrap();
        println!("Updated {target} in {}", out_path.display());
        return;
    }

    let models_dir = site_data_dir().join("models");
    fs::create_dir_all(&models_dir).unwrap();

    let solvers = ["feasible", "highs", "scip", "clarabel", "microlp", "glpk", "lpsolve"];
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

        // Write explorable CPLEX LP file if compact enough (< 600 KB) for instant browser loading
        let lp_text = lp::to_string(&m);
        let model_file = if lp_text.len() <= 600_000 {
            let rel = format!("data/models/{}.lp", c.id);
            fs::write(models_dir.join(format!("{}.lp", c.id)), &lp_text).unwrap();
            Some(rel)
        } else {
            None
        };

        let mut results = Map::new();
        for &s in &solvers {
            let r = run_subproc(s, idx);
            results.insert(s.to_string(), r);
        }

        // Compute consensus reference objective from verified optimal runs
        let mut ref_objs: Vec<f64> = results
            .values()
            .filter_map(|v| {
                if v["status"] == "optimal" && v["residuals_ok"] == true {
                    v["objective"].as_f64()
                } else {
                    None
                }
            })
            .collect();
        ref_objs.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let ref_obj = if ref_objs.is_empty() { None } else { Some(ref_objs[ref_objs.len() / 2]) };

        // Grade each solver for correctness (residuals_ok && objective within 1e-3 rel tol of consensus)
        for v in results.values_mut() {
            if v["status"] == "optimal" {
                let res_ok = v["residuals_ok"].as_bool().unwrap_or(false);
                let obj_ok = match (ref_obj, v["objective"].as_f64()) {
                    (Some(ro), Some(o)) => {
                        let rel = (o - ro).abs() / ro.abs().max(1.0);
                        v["obj_rel_err"] = json!(rel);
                        rel <= 1e-3
                    }
                    _ => false,
                };
                v["correct"] = json!(res_ok && obj_ok);
            }
        }

        let f_ms = results["feasible"]["time_ms"].as_f64().map(|t| format!("{t:.1}ms")).unwrap_or_else(|| results["feasible"]["status"].as_str().unwrap_or("?").to_string());
        let h_ms = results["highs"]["time_ms"].as_f64().map(|t| format!("{t:.1}ms")).unwrap_or_else(|| results["highs"]["status"].as_str().unwrap_or("?").to_string());
        let s_ms = results["scip"]["time_ms"].as_f64().map(|t| format!("{t:.1}ms")).unwrap_or_else(|| results["scip"]["status"].as_str().unwrap_or("?").to_string());
        let g_ms = results["glpk"]["time_ms"].as_f64().map(|t| format!("{t:.1}ms")).unwrap_or_else(|| results["glpk"]["status"].as_str().unwrap_or("?").to_string());
        println!("[{:02}/{}] {:<28} feas={:<9} highs={:<9} scip={:<9} glpk={:<9} ref={:?}",
            idx + 1, cases.len(), c.name, f_ms, h_ms, s_ms, g_ms, ref_obj.map(|x| format!("{x:.4e}")));

        problems_json.push(json!({
            "id": c.id,
            "name": c.name,
            "suite": c.suite,
            "kind": kind,
            "sense": format!("{:?}", m.sense()).to_lowercase(),
            "description": c.description,
            "vars": m.num_vars(),
            "constrs": m.num_constrs(),
            "nonzeros": m.num_nonzeros(),
            "integers": n_int,
            "quad_nonzeros": qnnz,
            "reference_obj": ref_obj,
            "model_url": model_file,
            "browser_ready": model_file.is_some(),
            "results": Value::Object(results),
        }));
    }

    let payload = json!({
        "generated_at": "2026-12-03",
        "hardware": "Apple Silicon (macOS arm64, release build)",
        "timeout_secs": TIMEOUT_SECS,
        "solvers": [
            { "id": "feasible", "name": "feasible", "version": "0.3.3+", "wasm": true, "lang": "Rust", "license": "MIT / Apache-2.0", "supports": ["LP", "QP", "MIP", "MIQP", "Exact", "IIS"], "url": "https://github.com/cgaray/feasible" },
            { "id": "highs", "name": "HiGHS", "version": "1.x / highs-js", "wasm": true, "lang": "C++", "license": "MIT", "supports": ["LP", "QP", "MIP"], "url": "https://highs.dev" },
            { "id": "scip", "name": "SCIP", "version": "10.0 (russcip)", "wasm": false, "lang": "C / C++", "license": "Apache-2.0", "supports": ["LP", "MIP"], "url": "https://scipopt.org" },
            { "id": "clarabel", "name": "Clarabel", "version": "0.11", "wasm": true, "lang": "Rust", "license": "Apache-2.0", "supports": ["LP", "QP"], "url": "https://clarabel.org" },
            { "id": "microlp", "name": "microlp", "version": "0.7", "wasm": true, "lang": "Rust", "license": "MIT", "supports": ["LP", "MIP"], "url": "https://github.com/Specy/microlp" },
            { "id": "glpk", "name": "GLPK", "version": "5.0 / glpk.js", "wasm": true, "lang": "C", "license": "GPL-3.0", "supports": ["LP", "MIP"], "url": "https://www.gnu.org/software/glpk/" },
            { "id": "lpsolve", "name": "lp_solve", "version": "5.5", "wasm": false, "lang": "C", "license": "LGPL-2.1", "supports": ["LP", "MIP"], "url": "https://lpsolve.sourceforge.net" },
        ],
        "suites": [
            { "id": "all", "name": "All Problems" },
            { "id": "lp", "name": "Netlib & Kennington LP" },
            { "id": "synth_mip", "name": "Structured MIP Families" },
            { "id": "miplib", "name": "MIPLIB" },
            { "id": "qp", "name": "Maros–Mészáros Convex QP" },
        ],
        "problems": problems_json,
    });

    let out_path = Path::new(SITE_DATA_DIR).join("benchmarks.json");
    fs::write(&out_path, serde_json::to_string_pretty(&payload).unwrap()).unwrap();
    println!("Wrote {} ({} problems)", out_path.display(), cases.len());
}
