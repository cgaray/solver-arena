//! Unified pure-Rust WebAssembly engine for `solver-arena`.
//!
//! Bundles three pure-Rust solvers (`feasible`, `microlp`, `clarabel`), a
//! unified CPLEX LP / MPS (free & fixed) / gzip parser, export adapters for
//! `HiGHS` (CPLEX LP) and `GLPK` (`glpk.js` JSON), and a neutral unscaled
//! primal/bound/integrality residual verifier shared across all solvers.

use std::collections::HashMap;

use clarabel::algebra::CscMatrix;
use clarabel::solver::SupportedConeT::{NonnegativeConeT, ZeroConeT};
use clarabel::solver::implementations::default::DefaultSettingsBuilder;
use clarabel::solver::{DefaultSolver, IPSolver, SolverStatus};
use feasible::io::{MpsFormat, lp, mps};
use feasible::{ExactOutcome, IisMember, Limit, Model, Options, Outcome, Sense};
use serde_json::{Map, Value, json};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn decompress_gz(bytes: &[u8]) -> String {
    let out = match feasible::io::decompress_gzip(bytes) {
        Ok(raw) => match String::from_utf8(raw) {
            Ok(text) => json!({ "ok": true, "text": text }),
            Err(e) => json!({ "ok": false, "error": format!("not UTF-8 text: {e}") }),
        },
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    };
    out.to_string()
}

#[wasm_bindgen]
pub fn dispatch(request: &str) -> String {
    match handle_request(request) {
        Ok(mut payload) => {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("ok".into(), Value::Bool(true));
            }
            payload.to_string()
        }
        Err(msg) => json!({ "ok": false, "error": msg }).to_string(),
    }
}

fn handle_request(raw: &str) -> Result<Value, String> {
    let req: Value = serde_json::from_str(raw).map_err(|e| format!("invalid JSON: {e}"))?;
    let obj = req.as_object().ok_or("expected JSON object")?;
    let action = obj.get("action").and_then(Value::as_str).ok_or("missing 'action'")?;
    match action {
        "version" => Ok(json!({
            "feasible": "0.3.3+",
            "microlp": "0.7.0",
            "clarabel": "0.11.1"
        })),
        "parse_info" => parse_info_action(obj),
        "solve" => solve_action(obj),
        "verify" => verify_action(obj),
        "exact" => exact_action(obj),
        "iis" => iis_action(obj),
        other => Err(format!("unknown action '{other}'")),
    }
}

fn looks_like_mps(text: &str) -> bool {
    for line in text.lines() {
        if line.starts_with('*') {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('\\') {
            continue;
        }
        if line.starts_with(char::is_whitespace) {
            return false;
        }
        let first = trimmed.split_whitespace().next().unwrap_or("");
        return first.eq_ignore_ascii_case("NAME")
            || first.eq_ignore_ascii_case("OBJSENSE")
            || first.eq_ignore_ascii_case("ROWS");
    }
    false
}

fn parse_model(obj: &Map<String, Value>) -> Result<(Model, &'static str), String> {
    let text = obj.get("model").and_then(Value::as_str).ok_or("missing 'model'")?;
    let fmt = obj.get("format").and_then(Value::as_str).unwrap_or("auto");
    match fmt {
        "auto" => {
            if looks_like_mps(text) {
                mps::parse(text, MpsFormat::Free)
                    .or_else(|_| mps::parse(text, MpsFormat::Fixed))
                    .map(|m| (m, "mps"))
                    .map_err(|e| e.to_string())
            } else {
                lp::parse(text).map(|m| (m, "lp")).map_err(|e| e.to_string())
            }
        }
        "lp" => lp::parse(text).map(|m| (m, "lp")).map_err(|e| e.to_string()),
        "mps" => mps::parse(text, MpsFormat::Free).map(|m| (m, "mps")).map_err(|e| e.to_string()),
        "fixed_mps" => mps::parse(text, MpsFormat::Fixed).map(|m| (m, "fixed_mps")).map_err(|e| e.to_string()),
        other => Err(format!("unknown format '{other}'")),
    }
}

fn json_num(v: f64) -> Value {
    if v.is_finite() { json!(v) } else { Value::Null }
}

fn var_name(model: &Model, v: feasible::Var) -> String {
    model.var_name(v).map(str::to_string).unwrap_or_else(|| format!("x{}", v.index()))
}

fn constr_name(model: &Model, c: feasible::Constr) -> String {
    model.constr_name(c).map(str::to_string).unwrap_or_else(|| format!("c{}", c.index()))
}

fn inspect_model(model: &Model) -> Value {
    let mut n_int = 0usize;
    let mut n_bin = 0usize;
    for v in model.vars() {
        if model.is_integer(v) {
            n_int += 1;
            let (l, u) = model.bounds(v);
            if l >= 0.0 && u <= 1.0 {
                n_bin += 1;
            }
        }
    }
    let qnnz = model.hessian_entries().count();
    let kind = match (n_int > 0, qnnz > 0) {
        (true, true) => "MIQP",
        (true, false) => "MIP",
        (false, true) => "QP",
        (false, false) => "LP",
    };
    json!({
        "name": model.name().unwrap_or("model"),
        "kind": kind,
        "sense": format!("{:?}", model.sense()).to_lowercase(),
        "num_vars": model.num_vars(),
        "num_constrs": model.num_constrs(),
        "num_nonzeros": model.num_nonzeros(),
        "num_integer": n_int,
        "num_binary": n_bin,
        "has_quadratic": qnnz > 0,
        "num_quad_nonzeros": qnnz,
        "obj_offset": model.obj_offset(),
    })
}

/// Neutral unscaled residual checker applied uniformly to every solver's primal solution.
fn verify_primal(model: &Model, x: &[f64]) -> Value {
    let act = model.eval_activities(x);
    let viol = |v: f64, l: f64, u: f64| {
        if !v.is_finite() {
            f64::INFINITY
        } else {
            (l - v).max(v - u).max(0.0)
        }
    };
    let mut max_bound_viol = 0.0f64;
    let mut max_int_viol = 0.0f64;
    let mut lin_obj = model.obj_offset();
    for v in model.vars() {
        let j = v.index();
        let val = x[j];
        let (l, u) = model.bounds(v);
        max_bound_viol = max_bound_viol.max(viol(val, l, u));
        if model.is_integer(v) {
            max_int_viol = max_int_viol.max((val - val.round()).abs());
        }
        lin_obj += model.obj(v) * val;
    }
    let mut quad_obj = 0.0f64;
    for (u, v, q) in model.hessian_entries() {
        let i = u.index();
        let j = v.index();
        if i == j {
            quad_obj += 0.5 * q * x[i] * x[i];
        } else {
            quad_obj += q * x[i] * x[j];
        }
    }
    let computed_obj = lin_obj + quad_obj;

    let mut max_row_viol = 0.0f64;
    for c in model.constrs() {
        let (l, u) = model.constr_bounds(c);
        max_row_viol = max_row_viol.max(viol(act[c.index()], l, u));
    }

    let pass = max_bound_viol <= 1e-6 && max_row_viol <= 1e-6 && max_int_viol <= 1e-6 && computed_obj.is_finite();
    json!({
        "max_row_viol": json_num(max_row_viol),
        "max_bound_viol": json_num(max_bound_viol),
        "max_int_viol": json_num(max_int_viol),
        "computed_obj": json_num(computed_obj),
        "pass": pass,
    })
}

fn format_vars(model: &Model, x: &[f64], reduced_costs: Option<&[Option<f64>]>) -> Value {
    let mut vars = Vec::with_capacity(model.num_vars());
    for v in model.vars() {
        let j = v.index();
        let (lb, ub) = model.bounds(v);
        let kind = if model.is_integer(v) {
            if lb >= 0.0 && ub <= 1.0 { "binary" } else { "integer" }
        } else {
            "continuous"
        };
        let rc = reduced_costs.and_then(|rcs| rcs.get(j).copied().flatten()).map(json_num).unwrap_or(Value::Null);
        vars.push(json!({
            "name": var_name(model, v),
            "value": json_num(x[j]),
            "kind": kind,
            "lb": json_num(lb),
            "ub": json_num(ub),
            "reduced_cost": rc,
        }));
    }
    Value::Array(vars)
}

/// Build the `glpk.js` JSON problem object for LP/MIP models.
fn to_glpk_json(model: &Model) -> Option<Value> {
    if model.has_quadratic() {
        return None;
    }
    let n = model.num_vars();
    let m = model.num_constrs();
    let names: Vec<String> = model.vars().map(|v| var_name(model, v)).collect();

    let mut obj_vars = Vec::new();
    for v in model.vars() {
        let c = model.obj(v);
        if c != 0.0 {
            obj_vars.push(json!({ "name": names[v.index()], "coef": c }));
        }
    }
    if obj_vars.is_empty() && n > 0 {
        obj_vars.push(json!({ "name": names[0], "coef": 0.0 }));
    }

    // Build rows from columns
    let mut rows: Vec<Vec<(usize, f64)>> = vec![Vec::new(); m];
    for v in model.vars() {
        let j = v.index();
        for (c, a) in model.column(v) {
            if a != 0.0 {
                rows[c.index()].push((j, a));
            }
        }
    }

    // glpk.js bound types: GLP_FR=1, GLP_LO=2, GLP_UP=3, GLP_DB=4, GLP_FX=5
    let glpk_bnds = |l: f64, u: f64| -> Value {
        match (l.is_finite(), u.is_finite()) {
            (false, false) => json!({ "type": 1, "lb": 0.0, "ub": 0.0 }),
            (true, false) => json!({ "type": 2, "lb": l, "ub": 0.0 }),
            (false, true) => json!({ "type": 3, "lb": 0.0, "ub": u }),
            (true, true) if (l - u).abs() <= 1e-12 => json!({ "type": 5, "lb": l, "ub": u }),
            (true, true) => json!({ "type": 4, "lb": l, "ub": u }),
        }
    };

    let mut subject_to = Vec::with_capacity(m);
    for c in model.constrs() {
        let (l, u) = model.constr_bounds(c);
        if !l.is_finite() && !u.is_finite() {
            continue;
        }
        let vars_arr: Vec<Value> = rows[c.index()].iter().map(|&(j, a)| json!({ "name": names[j], "coef": a })).collect();
        subject_to.push(json!({
            "name": constr_name(model, c),
            "vars": vars_arr,
            "bnds": glpk_bnds(l, u),
        }));
    }

    let mut bounds = Vec::with_capacity(n);
    let mut generals = Vec::new();
    let mut binaries = Vec::new();
    for v in model.vars() {
        let j = v.index();
        let (l, u) = model.bounds(v);
        bounds.push(json!({ "name": names[j], "type": glpk_bnds(l, u)["type"], "lb": glpk_bnds(l, u)["lb"], "ub": glpk_bnds(l, u)["ub"] }));
        if model.is_integer(v) {
            if l >= 0.0 && u <= 1.0 {
                binaries.push(names[j].clone());
            } else {
                generals.push(names[j].clone());
            }
        }
    }

    // GLP_MIN = 1, GLP_MAX = 2
    let direction = match model.sense() {
        Sense::Minimize => 1,
        Sense::Maximize => 2,
    };

    Some(json!({
        "name": model.name().unwrap_or("model"),
        "objective": {
            "direction": direction,
            "name": "obj",
            "vars": obj_vars,
        },
        "subjectTo": subject_to,
        "bounds": bounds,
        "generals": generals,
        "binaries": binaries,
    }))
}

fn parse_info_action(obj: &Map<String, Value>) -> Result<Value, String> {
    let (model, detected) = parse_model(obj)?;
    let info = inspect_model(&model);
    let want_exports = obj.get("exports").and_then(Value::as_bool).unwrap_or(true);
    let mut out = Map::new();
    out.insert("detected_format".into(), json!(detected));
    out.insert("info".into(), info);
    if want_exports {
        out.insert("cplex_lp".into(), json!(lp::to_string(&model)));
        if let Some(glpk) = to_glpk_json(&model) {
            out.insert("glpk_json".into(), glpk);
        }
    }
    Ok(Value::Object(out))
}

fn solve_action(obj: &Map<String, Value>) -> Result<Value, String> {
    let solver = obj.get("solver").and_then(Value::as_str).ok_or("missing 'solver'")?;
    let (model, detected) = parse_model(obj)?;
    let info = inspect_model(&model);
    let mut res = match solver {
        "feasible" => solve_with_feasible(&model)?,
        "microlp" => solve_with_microlp(&model)?,
        "clarabel" => solve_with_clarabel(&model)?,
        other => return Err(format!("unsupported rust wasm solver '{other}'")),
    };
    if let Some(m) = res.as_object_mut() {
        m.insert("solver".into(), json!(solver));
        m.insert("detected_format".into(), json!(detected));
        m.insert("info".into(), info);
    }
    Ok(res)
}

fn solve_with_feasible(model: &Model) -> Result<Value, String> {
    let opts = Options::default().threads(1);
    let outcome = model.solve(&opts).map_err(|e| e.to_string())?;
    let status = match &outcome {
        Outcome::Optimal(_) => "optimal",
        Outcome::Infeasible => "infeasible",
        Outcome::Unbounded => "unbounded",
        Outcome::Stopped { limit: Limit::Time, .. } => "time_limit",
        Outcome::Stopped { limit: Limit::Nodes, .. } => "node_limit",
        Outcome::Stopped { .. } => "stopped",
    };
    let mut out = Map::new();
    out.insert("status".into(), json!(status));
    if let Some(sol) = outcome.solution() {
        let x: Vec<f64> = sol.values().to_vec();
        let rcs: Vec<Option<f64>> = model.vars().map(|v| sol.reduced_cost(v)).collect();
        let st = sol.stats();
        out.insert("objective".into(), json_num(sol.objective()));
        out.insert("bound".into(), json_num(st.best_bound));
        out.insert("iterations".into(), json!(st.iterations));
        out.insert("nodes".into(), json!(st.nodes));
        out.insert("verification".into(), verify_primal(model, &x));
        out.insert("variables".into(), format_vars(model, &x, Some(&rcs)));
        if !model.has_integers() {
            let duals: Vec<Value> = model
                .constrs()
                .filter_map(|c| sol.dual(c).map(|d| json!({ "name": constr_name(model, c), "dual": json_num(d) })))
                .collect();
            if !duals.is_empty() {
                out.insert("duals".into(), Value::Array(duals));
            }
        }
    }
    Ok(Value::Object(out))
}

fn solve_with_microlp(model: &Model) -> Result<Value, String> {
    if model.has_quadratic() {
        return Err("microlp does not support quadratic objectives (LP/MIP only)".into());
    }
    let dir = match model.sense() {
        Sense::Minimize => microlp::OptimizationDirection::Minimize,
        Sense::Maximize => microlp::OptimizationDirection::Maximize,
    };
    let mut prob = microlp::Problem::new(dir);
    let mut mvars = Vec::with_capacity(model.num_vars());
    for v in model.vars() {
        let (lb, ub) = model.bounds(v);
        let c = model.obj(v);
        let mv = if model.is_integer(v) {
            let il = if lb.is_finite() { lb.ceil().clamp(i32::MIN as f64, i32::MAX as f64) as i32 } else { i32::MIN };
            let iu = if ub.is_finite() { ub.floor().clamp(i32::MIN as f64, i32::MAX as f64) as i32 } else { i32::MAX };
            if il > iu {
                return Ok(json!({ "status": "infeasible" }));
            }
            prob.add_integer_var(c, (il, iu))
        } else {
            prob.add_var(c, (lb, ub))
        };
        mvars.push(mv);
    }
    let mut rows: Vec<Vec<(microlp::Variable, f64)>> = vec![Vec::new(); model.num_constrs()];
    for v in model.vars() {
        let mv = mvars[v.index()];
        for (c, a) in model.column(v) {
            if a != 0.0 {
                rows[c.index()].push((mv, a));
            }
        }
    }
    for c in model.constrs() {
        let (l, u) = model.constr_bounds(c);
        let terms = &rows[c.index()];
        match (l.is_finite(), u.is_finite()) {
            (true, true) if (l - u).abs() <= 1e-12 => prob.add_constraint(terms.iter().copied(), microlp::ComparisonOp::Eq, l),
            (true, true) => {
                prob.add_constraint(terms.iter().copied(), microlp::ComparisonOp::Ge, l);
                prob.add_constraint(terms.iter().copied(), microlp::ComparisonOp::Le, u);
            }
            (false, true) => prob.add_constraint(terms.iter().copied(), microlp::ComparisonOp::Le, u),
            (true, false) => prob.add_constraint(terms.iter().copied(), microlp::ComparisonOp::Ge, l),
            (false, false) => {}
        }
    }
    match prob.solve() {
        Ok(outcome) => {
            let Ok(sol) = outcome.into_solution() else {
                return Ok(json!({ "status": "stopped" }));
            };
            let x: Vec<f64> = mvars.iter().map(|&mv| sol[mv]).collect();
            let obj = sol.objective() + model.obj_offset();
            Ok(json!({
                "status": "optimal",
                "objective": json_num(obj),
                "verification": verify_primal(model, &x),
                "variables": format_vars(model, &x, None),
            }))
        }
        Err(microlp::Error::Infeasible) => Ok(json!({ "status": "infeasible" })),
        Err(microlp::Error::Unbounded) => Ok(json!({ "status": "unbounded" })),
        Err(e) => Err(format!("microlp error: {e}")),
    }
}

fn solve_with_clarabel(model: &Model) -> Result<Value, String> {
    if model.has_integers() {
        return Err("Clarabel does not support integer variables (continuous LP/QP only)".into());
    }
    let n = model.num_vars();
    let sign = match model.sense() {
        Sense::Minimize => 1.0,
        Sense::Maximize => -1.0,
    };
    let q: Vec<f64> = model.vars().map(|v| sign * model.obj(v)).collect();

    // Build upper-triangular CSC P (Hessian) for Clarabel: 0.5 x^T P x + q^T x
    let mut p_cols: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
    for (u, v, val) in model.hessian_entries() {
        let (r, c) = if u.index() <= v.index() { (u.index(), v.index()) } else { (v.index(), u.index()) };
        p_cols[c].push((r, sign * val));
    }
    let p_mat = build_csc(n, n, p_cols);

    // Build rows in Clarabel form: A x + s = b, s in ZeroCone (eq) or NonnegativeCone (<=)
    // Group equalities first, then inequalities so we only need at most 2 cones.
    let mut eq_rows: Vec<(Vec<(usize, f64)>, f64)> = Vec::new();
    let mut le_rows: Vec<(Vec<(usize, f64)>, f64)> = Vec::new();

    let mut raw_rows: Vec<Vec<(usize, f64)>> = vec![Vec::new(); model.num_constrs()];
    for v in model.vars() {
        let j = v.index();
        for (c, a) in model.column(v) {
            if a != 0.0 {
                raw_rows[c.index()].push((j, a));
            }
        }
    }
    for c in model.constrs() {
        let (l, u) = model.constr_bounds(c);
        let terms = &raw_rows[c.index()];
        match (l.is_finite(), u.is_finite()) {
            (true, true) if (l - u).abs() <= 1e-12 => eq_rows.push((terms.clone(), l)),
            (true, true) => {
                le_rows.push((terms.clone(), u));
                le_rows.push((terms.iter().map(|&(j, a)| (j, -a)).collect(), -l));
            }
            (false, true) => le_rows.push((terms.clone(), u)),
            (true, false) => le_rows.push((terms.iter().map(|&(j, a)| (j, -a)).collect(), -l)),
            (false, false) => {}
        }
    }
    // Variable bounds
    for v in model.vars() {
        let j = v.index();
        let (l, u) = model.bounds(v);
        if l.is_finite() && u.is_finite() && (l - u).abs() <= 1e-12 {
            eq_rows.push((vec![(j, 1.0)], l));
        } else {
            if u.is_finite() {
                le_rows.push((vec![(j, 1.0)], u));
            }
            if l.is_finite() {
                le_rows.push((vec![(j, -1.0)], -l));
            }
        }
    }

    let n_eq = eq_rows.len();
    let n_le = le_rows.len();
    let m_total = n_eq + n_le;
    let mut a_cols: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
    let mut b = Vec::with_capacity(m_total);
    for (row_idx, (terms, rhs)) in eq_rows.into_iter().chain(le_rows).enumerate() {
        for (j, val) in terms {
            a_cols[j].push((row_idx, val));
        }
        b.push(rhs);
    }
    let a_mat = build_csc(m_total, n, a_cols);

    let mut cones = Vec::new();
    if n_eq > 0 {
        cones.push(ZeroConeT(n_eq));
    }
    if n_le > 0 {
        cones.push(NonnegativeConeT(n_le));
    }

    let settings = DefaultSettingsBuilder::default()
        .verbose(false)
        .tol_feas(1e-8)
        .tol_gap_abs(1e-8)
        .tol_gap_rel(1e-8)
        .build()
        .map_err(|e| format!("clarabel settings error: {e}"))?;

    let mut solver = DefaultSolver::new(&p_mat, &q, &a_mat, &b, &cones, settings).map_err(|e| e.to_string())?;
    solver.solve();
    let sol = &solver.solution;
    match sol.status {
        SolverStatus::Solved | SolverStatus::AlmostSolved => {
            let x = &sol.x;
            let obj = sign * sol.obj_val + model.obj_offset();
            Ok(json!({
                "status": if sol.status == SolverStatus::Solved { "optimal" } else { "almost_optimal" },
                "objective": json_num(obj),
                "iterations": sol.iterations,
                "verification": verify_primal(model, x),
                "variables": format_vars(model, x, None),
            }))
        }
        SolverStatus::PrimalInfeasible | SolverStatus::AlmostPrimalInfeasible => Ok(json!({ "status": "infeasible", "iterations": sol.iterations })),
        SolverStatus::DualInfeasible | SolverStatus::AlmostDualInfeasible => Ok(json!({ "status": "unbounded", "iterations": sol.iterations })),
        other => Err(format!("clarabel status: {other:?}")),
    }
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
                Some((lr, lv)) => {
                    if *lv != 0.0 {
                        rowval.push(*lr);
                        nzval.push(*lv);
                    }
                    last = Some((r, v));
                }
                None => last = Some((r, v)),
            }
        }
        if let Some((lr, lv)) = last
            && lv != 0.0
        {
            rowval.push(lr);
            nzval.push(lv);
        }
        colptr.push(rowval.len());
    }
    CscMatrix::new(nrows, ncols, colptr, rowval, nzval)
}

/// Neutral verification endpoint called for external JS/WASM solvers (`HiGHS`, `GLPK`).
fn verify_action(obj: &Map<String, Value>) -> Result<Value, String> {
    let (model, _) = parse_model(obj)?;
    let vals_obj = obj.get("values").and_then(Value::as_object).ok_or("missing 'values' object")?;
    let mut name_map: HashMap<String, f64> = HashMap::with_capacity(vals_obj.len());
    for (k, v) in vals_obj {
        if let Some(f) = v.as_f64() {
            name_map.insert(k.clone(), f);
        }
    }
    let mut x = vec![0.0; model.num_vars()];
    for v in model.vars() {
        let name = var_name(&model, v);
        if let Some(&val) = name_map.get(&name) {
            x[v.index()] = val;
        }
    }
    Ok(json!({
        "verification": verify_primal(&model, &x),
        "variables": format_vars(&model, &x, None),
    }))
}

fn exact_action(obj: &Map<String, Value>) -> Result<Value, String> {
    let (model, _) = parse_model(obj)?;
    let opts = Options::default().threads(1);
    match model.solve_exact(&opts).map_err(|e| e.to_string())? {
        ExactOutcome::Optimal(sol) => {
            let x: Vec<f64> = model.vars().map(|v| sol.value_f64(v)).collect();
            let vars: Vec<Value> = model
                .vars()
                .map(|v| {
                    let (lb, ub) = model.bounds(v);
                    json!({
                        "name": var_name(&model, v),
                        "value": json_num(sol.value_f64(v)),
                        "value_exact": sol.value(v).to_string(),
                        "kind": "continuous",
                        "lb": json_num(lb),
                        "ub": json_num(ub),
                    })
                })
                .collect();
            Ok(json!({
                "status": "optimal",
                "objective": json_num(sol.objective_f64()),
                "objective_exact": sol.objective().to_string(),
                "verification": verify_primal(&model, &x),
                "variables": vars,
            }))
        }
        ExactOutcome::Infeasible(_) => Ok(json!({ "status": "infeasible", "note": "Exact Farkas certificate verified" })),
        ExactOutcome::Unbounded(_) => Ok(json!({ "status": "unbounded", "note": "Exact point and ray verified" })),
        ExactOutcome::Stopped(l) => Ok(json!({ "status": format!("stopped ({l:?})") })),
    }
}

fn iis_action(obj: &Map<String, Value>) -> Result<Value, String> {
    let (model, _) = parse_model(obj)?;
    let opts = Options::default().threads(1);
    let Some(iis) = model.compute_iis(&opts).map_err(|e| e.to_string())? else {
        return Ok(json!({ "infeasible": false, "minimal": true, "members": [] }));
    };
    let mut members = Vec::with_capacity(iis.members.len());
    for m in &iis.members {
        match *m {
            IisMember::Constr(c) => {
                let mut terms = String::new();
                let row: Vec<(feasible::Var, f64)> = model.vars().filter_map(|v| {
                    let a = model.coef(c, v);
                    (a != 0.0).then_some((v, a))
                }).collect();
                for (k, (v, a)) in row.iter().enumerate() {
                    let sign = if *a < 0.0 { "- " } else if k > 0 { "+ " } else { "" };
                    let coef = if a.abs() == 1.0 { String::new() } else { format!("{} ", a.abs()) };
                    terms.push_str(&format!("{sign}{coef}{} ", var_name(&model, *v)));
                }
                let (l, u) = model.constr_bounds(c);
                let rel = match (l.is_finite(), u.is_finite()) {
                    (true, true) if l == u => format!("= {l}"),
                    (true, true) => format!("in [{l}, {u}]"),
                    (false, true) => format!("<= {u}"),
                    _ => format!(">= {l}"),
                };
                members.push(json!({ "kind": "constraint", "name": constr_name(&model, c), "expr": format!("{terms}{rel}") }));
            }
            IisMember::Lower(v) => members.push(json!({ "kind": "lower_bound", "name": var_name(&model, v), "expr": format!("{} >= {}", var_name(&model, v), model.bounds(v).0) })),
            IisMember::Upper(v) => members.push(json!({ "kind": "upper_bound", "name": var_name(&model, v), "expr": format!("{} <= {}", var_name(&model, v), model.bounds(v).1) })),
        }
    }
    Ok(json!({ "infeasible": true, "minimal": iis.minimal, "members": members }))
}
