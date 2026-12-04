# solver-arena

Interactive WebAssembly arena and reproducible benchmark leaderboard comparing open-source LP, QP, and MIP optimization solvers on **verified correctness** and **speed**.

## Solvers Compared

| Solver | Runtime | Language | License | Capabilities |
|---|---|---|---|---|
| [feasible](https://github.com/cgaray/feasible) | **WASM + Native** | Rust | MIT / Apache-2.0 | LP, QP, MIP, MIQP, Exact, IIS |
| [HiGHS](https://highs.dev) | **WASM + Native** | C++ | MIT | LP, QP, MIP |
| [SCIP](https://scipopt.org) | Native Only | C / C++ | Apache-2.0 | LP, MIP |
| [Clarabel](https://clarabel.org) | **WASM + Native** | Rust | Apache-2.0 | LP, QP |
| [microlp](https://github.com/Specy/microlp) | **WASM + Native** | Rust | MIT | LP, MIP |
| [GLPK](https://www.gnu.org/software/glpk/) | **WASM + Native** | C | GPL-3.0 | LP, MIP |
| [lp_solve](https://lpsolve.sourceforge.net) | Native Only | C | LGPL-2.1 | LP, MIP |

## Features
- **Pre-computed Native Leaderboard**: Netlib & Kennington LPs, diverse structured MIP families (rostering, lot-sizing, independent set, cutting stock, network design, multi-knapsack), real MIPLIB instances, and Maros–Mészáros convex QPs — ranked by verified solve rate and shifted geometric mean (10 ms shift).
- **Neutral Unscaled Residual Verifier**: Every solver's primal solution (both native and in-browser WASM) is checked against the original unscaled model for constraint, bound, and integrality violations plus objective agreement.
- **Problem Explorer & Live WebAssembly Race**: Click any benchmark problem to inspect native timings/residuals, edit the CPLEX LP / MPS model (or upload `.lp`/`.mps`/`.gz`), and race all 5 WASM solvers live in parallel Web Workers on your own CPU.

## Local Preview

```sh
python3 -m http.server 8080 --directory site
# open http://localhost:8080
```

## Deploy to Cloudflare Pages

The `site/` directory is a zero-build static site (including prebuilt WASM assets and `_headers` for `application/wasm` + caching):

- **Cloudflare Dashboard**: Connect `cgaray/solver-arena`, leave Build Command empty, and set **Build output directory** to `site`.
- **CLI**: `npx wrangler pages deploy site --project-name solver-arena`
- **GitHub Actions**: Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets to `.github/workflows/deploy.yml`.
