use smallvec::SmallVec;

fn main() {
    // Expand a macro of a dependency, which reads the macro's source.
    tracing::info!("compiled with a macro from a dependency");

    let mut vector: SmallVec<[u8; 4]> = SmallVec::new();
    vector.push(1);
    println!("dependency macro source: {}", vector.len());
}
