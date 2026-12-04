fn main() {
    println!("cargo:rerun-if-changed=c_shims.c");
    // Support Homebrew on Apple Silicon (/opt/homebrew) and Intel/Linux (/usr/local, /usr)
    let prefixes = ["/opt/homebrew", "/usr/local", "/usr"];
    let mut build = cc::Build::new();
    build.file("c_shims.c").opt_level(3);
    for p in prefixes {
        let inc = format!("{p}/include");
        if std::path::Path::new(&inc).exists() {
            build.include(&inc);
            let highs_inc = format!("{p}/include/highs");
            if std::path::Path::new(&highs_inc).exists() {
                build.include(&highs_inc);
            }
        }
        let lib = format!("{p}/lib");
        if std::path::Path::new(&lib).exists() {
            println!("cargo:rustc-link-search=native={lib}");
        }
    }
    build.compile("solver_arena_c_shims");
    println!("cargo:rustc-link-lib=dylib=highs");
    println!("cargo:rustc-link-lib=dylib=glpk");
    println!("cargo:rustc-link-lib=dylib=Cbc");
    println!("cargo:rustc-link-lib=dylib=CbcSolver");
}
