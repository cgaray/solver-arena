\* Problem: ill_cond_lp *\

Minimize
 obj: + 1000000 x1 + 0.001 x2 + 100 x3 + 1e-5 x4

Subject To
 r_1: + 100000 x1 + 0.01 x2 >= 110
 r_2: + 0.0001 x2 + 100 x3 >= 1.1
 r_3: + 1000000 x1 - x2 = 0
 r_4: + 1e-5 x2 + x4 >= 0.01

End
