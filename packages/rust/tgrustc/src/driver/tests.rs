use super::{dependency_source, is_library_output};
use std::path::Path;

const SOURCE: &str = "dir_018rbr5xc2edneek6cdn0zxqrgkjca22pxseyb2x689w9agjtaa810";

fn args(args: &[&str]) -> Vec<String> {
	args.iter().map(ToString::to_string).collect()
}

#[test]
fn dependency_source_is_the_source_of_a_crate_from_outside_of_the_workspace() {
	let store = Path::new("/opt/tangram/store");
	let lib = format!("/opt/tangram/store/{SOURCE}/src/lib.rs");
	let nested = format!("/opt/tangram/store/{SOURCE}/tracing-0.1.44/src/lib.rs");
	for (args, expected) in [
		(
			args(&["--crate-name", "tracing", &lib, "--cap-lints", "allow"]),
			true,
		),
		(args(&["--cap-lints=warn", &nested]), true),
		(args(&["--crate-name", "app", &lib]), false),
		(args(&["--cap-lints", "allow", "src/lib.rs"]), false),
		(
			args(&["--cap-lints", "allow", "/elsewhere/src/lib.rs"]),
			false,
		),
		(args(&["--cap-lints", "allow", "-"]), false),
	] {
		let source = dependency_source(&args, store).map(|source| source.to_string());
		let expected = expected.then(|| SOURCE.to_owned());
		assert_eq!(source, expected, "{args:?}");
	}
}

#[test]
fn library_outputs_are_metadata_and_libraries() {
	for (name, expected) in [
		("libtracing-0123.rmeta", true),
		("libtracing-0123.rlib", true),
		("tracing-0123.d", false),
		("libmacros-0123.so", false),
		("build_script_build-0123", false),
	] {
		assert_eq!(is_library_output(name), expected, "{name}");
	}
}
