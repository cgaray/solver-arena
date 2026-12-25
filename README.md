# solver-arena

Benchmarks for eight open-source LP, QP and MIP solvers. Every result is checked against the original model, and five of the solvers can also be run in the browser.

The author also wrote [feasible](https://github.com/cgaray/feasible), one of the solvers ranked here. All 32 LP, MIP and QP problems are also in feasible's own benchmark list, and 27 of them are in the sets it is tuned on. The benchmark code, C shims, tolerances, model files and checker are all in this repository. Pull requests with harder problems, more solvers or fairer settings are welcome.

## Solvers

| Solver | Version | Runs in | Language | License | Supports |
|---|---|---|---|---|---|
| [feasible](https://github.com/cgaray/feasible) | 0.3.3+ | Browser and native | Rust | MIT / Apache-2.0 | LP, QP, MIP, MIQP, Exact, IIS |
| [HiGHS](https://highs.dev) | 1.16.0 | Browser and native | C++ | MIT | LP, QP, MIP |
| [SCIP](https://scipopt.org) | 10.0 | Native only | C / C++ | Apache-2.0 | LP, MIP |
| [COIN-OR CBC](https://github.com/coin-or/Cbc) | 2.10.13 | Native only | C++ | EPL-2.0 | LP, MIP |
| [GLPK](https://www.gnu.org/software/glpk/) | 5.0 | Browser and native | C | GPL-3.0 | LP, MIP |
| [Clarabel](https://clarabel.org) | 0.11.1 | Browser and native | Rust | Apache-2.0 | LP, QP |
| [microlp](https://github.com/Specy/microlp) | 0.7.0 | Browser and native | Rust | MIT | LP, MIP |
| [lp_solve](https://lpsolve.sourceforge.net) | 5.5 | Native only | C | LGPL-2.1 | LP, MIP |

## Method

- LP (Netlib and Kennington), MIP (MIPLIB 2017) and QP (Maros–Mészáros) are ranked separately, and within a ranking every solver runs the same problems. There is no overall ranking. Edge cases are pass or fail, and a solver only gets the ones it supports.
- Solvers are called in-process with one thread and a 30 s limit. The MIP gap is 1e-4, except that lp_solve and microlp use their own tighter defaults. Building the model is not timed, but the CBC time includes copying the model in and the Clarabel time includes its setup. Solves of 250 ms or less are the median of three runs, and longer ones are run once.
- Native times come from one Apple silicon Mac. HiGHS solves QPs with its default active-set method, not its interior-point solver HiPO. The Methodology page lists the other known differences.
- A solution may not violate the unscaled model by more than 1e-5, and its objective must be within 1e-4 (relative) of the reference. On infeasible and unbounded models the solver has to report the right status.
- All 38 problems load in the browser. Solvers run one at a time unless you choose to run them all at once.

## Login screen

Cloudflare Access serves the login screen, so it is not part of the deployed site. The matching template and the steps to apply it are in [`access/`](access/README.md).

## Local preview

```sh
python3 -m http.server 8080 --directory site
# open http://localhost:8080
```

## Rerun the native benchmarks

```sh
# Install system libraries (macOS Homebrew example):
brew install highs glpk cbc
BENCH_DATA_DIR=/path/to/bench/data LIBRARY_PATH=/opt/homebrew/lib cargo run --release --manifest-path bench/Cargo.toml
```

## Deploy to Cloudflare Pages

```sh
npx wrangler pages deploy site --project-name solver-arena --branch main
```
