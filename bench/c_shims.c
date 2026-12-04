#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <math.h>
#include <time.h>

#include <highs/interfaces/highs_c_api.h>
#include <glpk.h>

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

/* Status codes returned to Rust:
 *  0 = optimal
 *  1 = infeasible
 *  2 = unbounded
 *  3 = timeout
 *  4 = error / other
 */

int run_highs_c(
    int32_t num_col,
    int32_t num_row,
    int32_t num_nz,
    int32_t q_num_nz,
    int32_t sense_max,
    double offset,
    const double* col_cost,
    const double* col_lower,
    const double* col_upper,
    const double* row_lower,
    const double* row_upper,
    const int32_t* a_start_in,
    const int32_t* a_index_in,
    const double* a_value,
    const int32_t* q_start_in,
    const int32_t* q_index_in,
    const double* q_value,
    const int32_t* integrality_in,
    double time_limit_secs,
    double mip_rel_gap,
    int32_t threads,
    double* out_ms,
    double* out_x
) {
    void* h = Highs_create();
    if (!h) return 4;

    Highs_setBoolOptionValue(h, "output_flag", 0);
    Highs_setIntOptionValue(h, "threads", (HighsInt)threads);
    Highs_setDoubleOptionValue(h, "time_limit", time_limit_secs);
    Highs_setDoubleOptionValue(h, "mip_rel_gap", mip_rel_gap);
    Highs_setDoubleOptionValue(h, "mip_abs_gap", 1e-6);

    HighsInt* a_start = (HighsInt*)malloc((size_t)(num_col + 1) * sizeof(HighsInt));
    HighsInt* a_index = num_nz > 0 ? (HighsInt*)malloc((size_t)num_nz * sizeof(HighsInt)) : NULL;
    HighsInt* integrality = integrality_in ? (HighsInt*)malloc((size_t)num_col * sizeof(HighsInt)) : NULL;
    for (int32_t j = 0; j <= num_col; j++) a_start[j] = (HighsInt)a_start_in[j];
    for (int32_t k = 0; k < num_nz; k++) a_index[k] = (HighsInt)a_index_in[k];
    if (integrality) {
        for (int32_t j = 0; j < num_col; j++) integrality[j] = (HighsInt)integrality_in[j];
    }

    HighsInt* q_start = NULL;
    HighsInt* q_index = NULL;
    if (q_num_nz > 0) {
        q_start = (HighsInt*)malloc((size_t)(num_col + 1) * sizeof(HighsInt));
        q_index = (HighsInt*)malloc((size_t)q_num_nz * sizeof(HighsInt));
        for (int32_t j = 0; j <= num_col; j++) q_start[j] = (HighsInt)q_start_in[j];
        for (int32_t k = 0; k < q_num_nz; k++) q_index[k] = (HighsInt)q_index_in[k];
    }

    HighsInt pass_rc = Highs_passModel(
        h,
        (HighsInt)num_col,
        (HighsInt)num_row,
        (HighsInt)num_nz,
        (HighsInt)q_num_nz,
        kHighsMatrixFormatColwise,
        q_num_nz > 0 ? kHighsHessianFormatTriangular : kHighsHessianFormatTriangular,
        sense_max ? kHighsObjSenseMaximize : kHighsObjSenseMinimize,
        offset,
        col_cost,
        col_lower,
        col_upper,
        row_lower,
        row_upper,
        a_start,
        a_index,
        a_value,
        q_start,
        q_index,
        q_num_nz > 0 ? q_value : NULL,
        integrality
    );

    free(a_start);
    free(a_index);
    free(integrality);
    free(q_start);
    free(q_index);

    if (pass_rc < 0) {
        Highs_destroy(h);
        return 4;
    }

    double t0 = now_ms();
    Highs_run(h);
    *out_ms = now_ms() - t0;

    HighsInt st = Highs_getModelStatus(h);
    int ret = 4;
    if (st == kHighsModelStatusOptimal) {
        Highs_getSolution(h, out_x, NULL, NULL, NULL);
        ret = 0;
    } else if (st == kHighsModelStatusInfeasible) {
        ret = 1;
    } else if (st == kHighsModelStatusUnbounded || st == kHighsModelStatusUnboundedOrInfeasible) {
        /* Disambiguate UnboundedOrInfeasible by re-checking with presolve off if needed */
        if (st == kHighsModelStatusUnbounded) {
            ret = 2;
        } else {
            Highs_setStringOptionValue(h, "presolve", "off");
            Highs_run(h);
            HighsInt st2 = Highs_getModelStatus(h);
            if (st2 == kHighsModelStatusInfeasible) ret = 1;
            else if (st2 == kHighsModelStatusUnbounded) ret = 2;
            else ret = 2;
        }
    } else if (st == kHighsModelStatusTimeLimit) {
        ret = 3;
    }

    Highs_destroy(h);
    return ret;
}

int run_glpk_c(
    int32_t num_col,
    int32_t num_row,
    int32_t num_nz,
    int32_t sense_max,
    int32_t is_mip,
    const double* col_cost,
    const double* col_lower,
    const double* col_upper,
    const int32_t* col_is_int,
    const double* row_lower,
    const double* row_upper,
    const int32_t* ia_1based,
    const int32_t* ja_1based,
    const double* ar_1based,
    int32_t time_limit_ms,
    double mip_rel_gap,
    double* out_ms,
    double* out_x
) {
    glp_term_out(GLP_OFF);
    glp_prob* lp = glp_create_prob();
    if (!lp) return 4;

    glp_set_obj_dir(lp, sense_max ? GLP_MAX : GLP_MIN);
    if (num_row > 0) glp_add_rows(lp, num_row);
    if (num_col > 0) glp_add_cols(lp, num_col);

    for (int32_t i = 0; i < num_row; i++) {
        double lb = row_lower[i];
        double ub = row_upper[i];
        int lf = isfinite(lb), uf = isfinite(ub);
        if (lf && uf) {
            if (fabs(lb - ub) <= 1e-12) glp_set_row_bnds(lp, i + 1, GLP_FX, lb, ub);
            else glp_set_row_bnds(lp, i + 1, GLP_DB, lb, ub);
        } else if (lf) {
            glp_set_row_bnds(lp, i + 1, GLP_LO, lb, 0.0);
        } else if (uf) {
            glp_set_row_bnds(lp, i + 1, GLP_UP, 0.0, ub);
        } else {
            glp_set_row_bnds(lp, i + 1, GLP_FR, 0.0, 0.0);
        }
    }

    for (int32_t j = 0; j < num_col; j++) {
        double lb = col_lower[j];
        double ub = col_upper[j];
        int lf = isfinite(lb), uf = isfinite(ub);
        if (lf && uf) {
            if (fabs(lb - ub) <= 1e-12) glp_set_col_bnds(lp, j + 1, GLP_FX, lb, ub);
            else glp_set_col_bnds(lp, j + 1, GLP_DB, lb, ub);
        } else if (lf) {
            glp_set_col_bnds(lp, j + 1, GLP_LO, lb, 0.0);
        } else if (uf) {
            glp_set_col_bnds(lp, j + 1, GLP_UP, 0.0, ub);
        } else {
            glp_set_col_bnds(lp, j + 1, GLP_FR, 0.0, 0.0);
        }
        glp_set_obj_coef(lp, j + 1, col_cost[j]);
        if (is_mip && col_is_int && col_is_int[j]) {
            glp_set_col_kind(lp, j + 1, GLP_IV);
        }
    }

    if (num_nz > 0) {
        glp_load_matrix(lp, num_nz, ia_1based, ja_1based, ar_1based);
    }

    int ret = 4;
    if (!is_mip) {
        glp_smcp parm;
        glp_init_smcp(&parm);
        parm.msg_lev = GLP_MSG_OFF;
        parm.tm_lim = time_limit_ms;
        parm.presolve = GLP_ON;
        double t0 = now_ms();
        int rc = glp_simplex(lp, &parm);
        *out_ms = now_ms() - t0;
        if (rc == GLP_ETMLIM) {
            ret = 3;
        } else if (rc == GLP_ENOPFS) {
            ret = 1;
        } else if (rc == GLP_ENODFS) {
            /* Dual infeasible in presolve: re-run without presolve to separate unbounded vs infeasible */
            parm.presolve = GLP_OFF;
            glp_simplex(lp, &parm);
            int st2 = glp_get_status(lp);
            if (st2 == GLP_NOFEAS || st2 == GLP_INFEAS) ret = 1;
            else if (st2 == GLP_UNBND) ret = 2;
            else ret = 2;
        } else if (rc == 0) {
            int st = glp_get_status(lp);
            if (st == GLP_OPT) {
                for (int32_t j = 0; j < num_col; j++) out_x[j] = glp_get_col_prim(lp, j + 1);
                ret = 0;
            } else if (st == GLP_NOFEAS || st == GLP_INFEAS) {
                ret = 1;
            } else if (st == GLP_UNBND) {
                ret = 2;
            }
        }
    } else {
        glp_iocp iocp;
        glp_init_iocp(&iocp);
        iocp.msg_lev = GLP_MSG_OFF;
        iocp.tm_lim = time_limit_ms;
        iocp.presolve = GLP_ON;
        iocp.mip_gap = mip_rel_gap;
        double t0 = now_ms();
        int rc = glp_intopt(lp, &iocp);
        *out_ms = now_ms() - t0;
        if (rc == GLP_ETMLIM) {
            ret = 3;
        } else if (rc == GLP_ENOPFS) {
            ret = 1;
        } else if (rc == GLP_ENODFS) {
            ret = 2;
        } else if (rc == 0 || rc == GLP_EMIPGAP) {
            int st = glp_mip_status(lp);
            if (st == GLP_OPT || (rc == GLP_EMIPGAP && st == GLP_FEAS)) {
                for (int32_t j = 0; j < num_col; j++) out_x[j] = glp_mip_col_val(lp, j + 1);
                ret = 0;
            } else if (st == GLP_NOFEAS) {
                ret = 1;
            }
        }
    }

    glp_delete_prob(lp);
    return ret;
}
