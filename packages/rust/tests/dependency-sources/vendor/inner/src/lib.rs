#[macro_export]
macro_rules! value {
    (answer) => { // The line of the macro in the source of the inner crate.
        42u32
    };
}
