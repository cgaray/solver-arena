\* Problem: cutting_stock_80 *\

Minimize
 obj: + 29 pat0 + 27 pat1 + 44 pat2 + 15 pat3 + 56 pat4 + 44 pat5
 + 60 pat6 + 39 pat7 + 11 pat8 + 39 pat9 + 40 pat10 + 13 pat11 + 43 pat12
 + 30 pat13 + 28 pat14 + 57 pat15 + 24 pat16 + 59 pat17 + 12 pat18
 + 38 pat19 + 20 pat20 + 24 pat21 + 56 pat22 + 32 pat23 + 10 pat24
 + 20 pat25 + 30 pat26 + 38 pat27 + 44 pat28 + 38 pat29 + 28 pat30
 + 31 pat31 + 44 pat32 + 40 pat33 + 58 pat34 + 57 pat35 + 17 pat36
 + 33 pat37 + 43 pat38 + 23 pat39 + 31 pat40 + 35 pat41 + 41 pat42
 + 52 pat43 + 41 pat44 + 30 pat45 + 41 pat46 + 30 pat47 + 42 pat48
 + 60 pat49 + 48 pat50 + 10 pat51 + 10 pat52 + 48 pat53 + 48 pat54
 + 30 pat55 + 37 pat56 + 52 pat57 + 45 pat58 + 34 pat59 + 29 pat60
 + 49 pat61 + 40 pat62 + 55 pat63 + 32 pat64 + 59 pat65 + 44 pat66
 + 39 pat67 + 18 pat68 + 23 pat69 + 49 pat70 + 42 pat71 + 10 pat72
 + 54 pat73 + 20 pat74 + 33 pat75 + 37 pat76 + 11 pat77 + 51 pat78
 + 20 pat79

Subject To
 r_1: + pat0 + 4 pat2 + 4 pat4 + 3 pat7 + 3 pat12 + 2 pat22 + 2 pat27
 + 3 pat32 + 5 pat36 + 2 pat40 + 3 pat42 + 3 pat47 + 3 pat52 + 4 pat64
 + 5 pat69 + 4 pat73 + 4 pat74 >= 25
 r_2: + 2 pat1 + 2 pat17 + 4 pat35 + 3 pat36 + 4 pat40 + 2 pat44 + pat50
 + 4 pat54 + 5 pat57 + pat58 + pat59 + 2 pat60 + pat62 + 2 pat70 >= 19
 r_3: + 2 pat2 + 3 pat8 + pat17 + 2 pat19 + 4 pat23 + 5 pat26 + 2 pat29
 + 2 pat51 + 4 pat55 + 5 pat56 + 3 pat63 + pat76 + 3 pat77 >= 22
 r_4: + pat3 + 5 pat4 + pat12 + 2 pat13 + 3 pat17 + pat19 + 2 pat23
 + pat28 + 3 pat33 + pat36 + 4 pat46 + pat52 + 4 pat56 + 5 pat58 + pat60
 + 2 pat73 >= 18
 r_5: + pat4 + 5 pat10 + 3 pat20 + pat21 + 5 pat34 + 3 pat35 + pat42
 + 3 pat55 + 2 pat57 + 4 pat62 + 2 pat63 + 4 pat64 + 5 pat66 + 3 pat79
 >= 24
 r_6: + 3 pat1 + 4 pat5 + pat6 + pat7 + pat11 + 3 pat18 + pat29 + 5 pat44
 + pat45 + pat46 + 2 pat56 + 5 pat61 + 5 pat62 + pat67 + 4 pat74
 + 5 pat79 >= 13
 r_7: + 4 pat0 + 5 pat2 + pat4 + 3 pat6 + 4 pat10 + 3 pat14 + pat16
 + 5 pat31 + 2 pat39 + 2 pat46 + 2 pat65 + pat71 + 4 pat73 >= 21
 r_8: + 5 pat5 + 4 pat7 + 2 pat8 + 5 pat10 + 5 pat23 + 4 pat55 + 4 pat59
 + 2 pat78 >= 20
 r_9: + pat5 + 5 pat6 + 2 pat7 + 3 pat8 + 3 pat21 + 4 pat22 + 5 pat28
 + pat29 + 2 pat34 + 4 pat40 + 4 pat46 + 5 pat50 + 2 pat52 + 4 pat53
 + pat55 + pat58 + 4 pat61 + pat62 + 2 pat66 >= 20
 r_10: + 2 pat7 + 3 pat9 + 4 pat14 + 5 pat52 + 3 pat63 + 4 pat69
 + 4 pat70 + 4 pat72 + pat73 + pat75 >= 23
 r_11: + 3 pat2 + pat3 + 3 pat10 + 2 pat18 + 5 pat24 + 3 pat33 + 2 pat42
 + 5 pat45 + 4 pat63 + 4 pat75 + 4 pat77 >= 23
 r_12: + 2 pat3 + 2 pat10 + 4 pat11 + 3 pat19 + 3 pat27 + 3 pat30
 + 5 pat31 + 2 pat32 + pat39 + pat40 + 2 pat43 + 4 pat44 + 5 pat55
 + 3 pat58 + 4 pat66 + 5 pat70 + pat72 + 4 pat74 + 2 pat77 + 5 pat78
 >= 27
 r_13: + 5 pat12 + 2 pat21 + 2 pat24 + 4 pat31 + 5 pat37 + 4 pat59
 + 4 pat66 + pat68 + pat73 >= 21
 r_14: + pat7 + 5 pat13 + pat20 + pat36 + 3 pat39 + 5 pat43 + pat54
 + 3 pat57 + 3 pat59 + 2 pat62 + 4 pat63 + 3 pat68 + 4 pat76 + 3 pat77
 >= 23
 r_15: + 5 pat14 + 5 pat15 + 4 pat16 + 5 pat17 + 5 pat20 + pat29 + pat36
 + 4 pat42 + 2 pat47 + 5 pat53 >= 29
 r_16: + pat7 + 5 pat15 + 2 pat21 + pat48 + 5 pat51 + pat54 + 3 pat55
 + 5 pat58 + pat59 + pat78 >= 12
 r_17: + 5 pat3 + pat16 + 2 pat55 + 4 pat61 + 5 pat63 + 2 pat64 + pat67
 + pat69 + 4 pat73 >= 25
 r_18: + 5 pat0 + 3 pat13 + 2 pat17 + 5 pat33 + 3 pat34 + 5 pat35 + pat41
 + 3 pat42 + 5 pat44 + 5 pat46 + pat47 + 5 pat50 + 2 pat51 + 4 pat54
 + 4 pat57 + 4 pat59 + 3 pat66 + 3 pat67 + 4 pat68 + 4 pat76 + 3 pat77
 + pat79 >= 17
 r_19: + 3 pat0 + 2 pat11 + 5 pat14 + 3 pat18 + 2 pat32 + 2 pat33
 + 5 pat39 + 2 pat42 + 5 pat43 + 5 pat46 + 5 pat48 + 3 pat52 + 3 pat54
 + 4 pat61 + 5 pat65 >= 26
 r_20: + 2 pat3 + pat15 + 5 pat18 + pat19 + 5 pat39 + 3 pat44 + 4 pat51
 + 2 pat61 + 4 pat64 + 3 pat71 >= 26
 r_21: + pat3 + 2 pat7 + 3 pat17 + 5 pat18 + 2 pat20 + 2 pat26 + 3 pat35
 + 2 pat36 + 3 pat37 + 4 pat40 + 2 pat43 + 3 pat50 + 2 pat56 + pat59
 + 2 pat69 + 4 pat73 >= 27
 r_22: + 3 pat13 + pat17 + 3 pat18 + 5 pat21 + 3 pat33 + 5 pat42
 + 5 pat52 + 5 pat54 + 5 pat59 + 3 pat64 >= 13
 r_23: + 5 pat5 + 4 pat6 + 4 pat18 + 2 pat19 + 2 pat22 + 5 pat25
 + 3 pat35 + 5 pat42 + 4 pat49 + pat52 + pat54 + pat56 + 4 pat77
 + 2 pat78 >= 21
 r_24: + 5 pat3 + 4 pat5 + pat8 + 5 pat14 + 3 pat15 + pat23 + 5 pat28
 + 4 pat34 + 3 pat46 + 4 pat51 + 2 pat57 + 4 pat68 + pat70 + 5 pat71
 + 2 pat74 >= 12
 r_25: + 5 pat3 + 5 pat4 + 4 pat9 + 5 pat17 + 4 pat20 + 4 pat24 + pat35
 + pat41 + 4 pat45 + 3 pat50 + 4 pat51 + 2 pat52 + 4 pat64 + 3 pat72
 + pat74 >= 25
 r_26: + 4 pat7 + 2 pat15 + 3 pat18 + 3 pat20 + 4 pat25 + 3 pat29
 + 3 pat38 + pat44 + 2 pat48 + 2 pat56 + 3 pat67 + 5 pat76 + 4 pat77
 >= 16
 r_27: + 3 pat0 + 2 pat3 + 5 pat16 + pat26 + 2 pat31 + 3 pat32 + 4 pat40
 + 4 pat53 + 2 pat63 + 5 pat66 + 2 pat71 + 3 pat75 >= 14
 r_28: + pat6 + 3 pat14 + pat16 + pat18 + 4 pat27 + pat28 + pat33
 + 3 pat40 + 2 pat44 + 5 pat53 + 2 pat54 + 4 pat57 + pat62 + 2 pat63
 + 4 pat69 + 2 pat71 >= 26
 r_29: + 3 pat17 + 2 pat28 + 3 pat30 + 4 pat35 + 4 pat36 + 3 pat38
 + 4 pat51 + 2 pat57 + 3 pat61 + 2 pat65 + pat79 >= 24
 r_30: + pat1 + 5 pat9 + 4 pat11 + pat13 + 4 pat16 + pat20 + 2 pat23
 + 5 pat26 + pat28 + 4 pat29 + 4 pat30 + 5 pat33 + pat40 + pat45
 + 5 pat48 + 3 pat50 + 4 pat59 + 5 pat63 + pat64 + 5 pat69 + 2 pat72
 >= 26

Bounds
 0 <= pat0 <= 20
 0 <= pat1 <= 20
 0 <= pat2 <= 20
 0 <= pat3 <= 20
 0 <= pat4 <= 20
 0 <= pat5 <= 20
 0 <= pat6 <= 20
 0 <= pat7 <= 20
 0 <= pat8 <= 20
 0 <= pat9 <= 20
 0 <= pat10 <= 20
 0 <= pat11 <= 20
 0 <= pat12 <= 20
 0 <= pat13 <= 20
 0 <= pat14 <= 20
 0 <= pat15 <= 20
 0 <= pat16 <= 20
 0 <= pat17 <= 20
 0 <= pat18 <= 20
 0 <= pat19 <= 20
 0 <= pat20 <= 20
 0 <= pat21 <= 20
 0 <= pat22 <= 20
 0 <= pat23 <= 20
 0 <= pat24 <= 20
 0 <= pat25 <= 20
 0 <= pat26 <= 20
 0 <= pat27 <= 20
 0 <= pat28 <= 20
 0 <= pat29 <= 20
 0 <= pat30 <= 20
 0 <= pat31 <= 20
 0 <= pat32 <= 20
 0 <= pat33 <= 20
 0 <= pat34 <= 20
 0 <= pat35 <= 20
 0 <= pat36 <= 20
 0 <= pat37 <= 20
 0 <= pat38 <= 20
 0 <= pat39 <= 20
 0 <= pat40 <= 20
 0 <= pat41 <= 20
 0 <= pat42 <= 20
 0 <= pat43 <= 20
 0 <= pat44 <= 20
 0 <= pat45 <= 20
 0 <= pat46 <= 20
 0 <= pat47 <= 20
 0 <= pat48 <= 20
 0 <= pat49 <= 20
 0 <= pat50 <= 20
 0 <= pat51 <= 20
 0 <= pat52 <= 20
 0 <= pat53 <= 20
 0 <= pat54 <= 20
 0 <= pat55 <= 20
 0 <= pat56 <= 20
 0 <= pat57 <= 20
 0 <= pat58 <= 20
 0 <= pat59 <= 20
 0 <= pat60 <= 20
 0 <= pat61 <= 20
 0 <= pat62 <= 20
 0 <= pat63 <= 20
 0 <= pat64 <= 20
 0 <= pat65 <= 20
 0 <= pat66 <= 20
 0 <= pat67 <= 20
 0 <= pat68 <= 20
 0 <= pat69 <= 20
 0 <= pat70 <= 20
 0 <= pat71 <= 20
 0 <= pat72 <= 20
 0 <= pat73 <= 20
 0 <= pat74 <= 20
 0 <= pat75 <= 20
 0 <= pat76 <= 20
 0 <= pat77 <= 20
 0 <= pat78 <= 20
 0 <= pat79 <= 20

Generals
 pat0 pat1 pat2 pat3 pat4 pat5 pat6 pat7 pat8 pat9 pat10 pat11 pat12
 pat13 pat14 pat15 pat16 pat17 pat18 pat19 pat20 pat21 pat22 pat23 pat24
 pat25 pat26 pat27 pat28 pat29 pat30 pat31 pat32 pat33 pat34 pat35 pat36
 pat37 pat38 pat39 pat40 pat41 pat42 pat43 pat44 pat45 pat46 pat47 pat48
 pat49 pat50 pat51 pat52 pat53 pat54 pat55 pat56 pat57 pat58 pat59 pat60
 pat61 pat62 pat63 pat64 pat65 pat66 pat67 pat68 pat69 pat70 pat71 pat72
 pat73 pat74 pat75 pat76 pat77 pat78 pat79

End
