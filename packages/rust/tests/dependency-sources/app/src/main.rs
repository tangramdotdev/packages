fn main() {
    println!(
        "{} {}",
        upstream::value!(answer),
        option_env!("TGRUSTC_DEPENDENCY_SOURCES_0").unwrap_or("unset")
    );
}
