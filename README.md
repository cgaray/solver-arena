# solver-arena

Interactive WebAssembly arena and reproducible single-threaded benchmark leaderboard comparing 8 open-source LP, QP, and MIP optimization solvers on **unscaled 1e-5 correctness** and **solve-only speed**.

> **Disclosure:** Created and maintained by the author of [feasible](https://github.com/cgaray/feasible). Every benchmark runner, C shim, tolerance setting, model file, and verifier is open-source here — pull requests adding harder instances, solvers, or fairer tuning are welcome.

## Solvers Compared

| Solver | Version | Runtime | Language | License | Capabilities |
|---|---|---|---|---|---|
| [feasible](https://github.com/cgaray/feasible) | 0.3.3+ | **WASM + Native** | Rust | MIT / Apache-2.0 | LP, QP, MIP, MIQP, Exact, IIS |
| [HiGHS](https://highs.dev) | 1.16.0 | **WASM + Native** | C++ | MIT | LP, QP, MIP |
| [SCIP](https://scipopt.org) | 10.0 | Native Only | C / C++ | Apache-2.0 | LP, MIP |
| [COIN-OR CBC](https://github.com/coin-or/Cbc) | 2.10.13 | Native Only | C++ | EPL-2.0 | LP, MIP |
| [GLPK](https://www.gnu.org/software/glpk/) | 5.0 | **WASM + Native** | C | GPL-3.0 | LP, MIP |
| [Clarabel](https://clarabel.org) | 0.11.1 | **WASM + Native** | Rust | Apache-2.0 | LP, QP |
| [microlp](https://github.com/Specy/microlp) | 0.7.0 | **WASM + Native** | Rust | MIT | LP, MIP |
| [lp_solve](https://lpsolve.sourceforge.net) | 5.5 | Native Only | C | LGPL-2.1 | LP, MIP |

## Methodology Highlights
- **Apples-to-Apples Per-Class Rankings**: Separate leaderboards for **LP (Netlib & Kennington)**, **MIP (MIPLIB 2017)**, **QP (Maros–Mészáros)**, and **Edge Cases (Infeasible / Unbounded / Ill-Conditioned)** so every ranked solver in a category solves the exact same problem set.
- **In-Process Solve-Only Timing**: Every native solver (`libhighs`, `libglpk`, `libCbc`, `russcip`, `feasible`, `clarabel`, `microlp`, `lpsolve`) is called in-process with model construction excluded from timing (`threads=1`, `mip_rel_gap=1e-4`, `timeout=30s`, median of 3 for solves <= 250 ms).
- **1e-5 Unscaled Verification & Status Checks**: Every returned primal solution is verified against the original unscaled model (`max viol <= 1e-5`, relative objective error `<= 1e-4` vs official `miplib2017-v31.solu` / analytical / consensus reference), and infeasible/unbounded edge cases verify exact status reporting.
- **100% Browser-Ready Live WASM Arena**: All 38 problems (`.lp` and `.mps.gz`) load in the browser with **Sequential (accurate)** and **Parallel (race)** modes across 5 WASM solvers.

## Login Screen

Cloudflare Access serves the login screen, so it is not part of the deployed site. The matching template and the steps to apply it are in [`access/`](access/README.md).

## Local Preview

```sh
python3 -m http.server 8080 --directory site
# open http://localhost:8080
```

## Re-Run Native Benchmarks

```sh
# Install system libraries (macOS Homebrew example):
brew install highs glpk cbc
BENCH_DATA_DIR=/path/to/bench/data LIBRARY_PATH=/opt/homebrew/lib cargo run --release --manifest-path bench/Cargo.toml
```

## Deploy to Cloudflare Pages

```sh
npx wrangler pages deploy site --project-name solver-arena --branch main
```
