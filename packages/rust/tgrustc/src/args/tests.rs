use super::Args;

#[test]
fn is_build_script_requires_an_executable() {
	for (crate_name, crate_type, expected) in [
		("build_script_build", "bin", true),
		("build_script_main", "bin", true),
		("build_script_utils", "lib", false),
		("build_script_utils", "proc-macro", false),
		("main", "bin", false),
	] {
		let args = Args {
			crate_name: Some(crate_name.to_owned()),
			extra_filename: None,
			out_dir: None,
			passthrough: vec!["--crate-type".to_owned(), crate_type.to_owned()],
			rustc: "rustc".to_owned(),
		};
		assert_eq!(
			args.is_build_script(),
			expected,
			"{crate_name} {crate_type}"
		);
	}
}

#[test]
fn emits_dep_info_requires_the_output_directory() {
	for (passthrough, expected) in [
		(&["--emit=dep-info,metadata,link"][..], true),
		(&["--emit", "metadata,dep-info"], true),
		(&["--emit=dep-info=/tmp/crate.d,link"], false),
		(&["--emit=metadata,link"], false),
		(&["-", "--print=file-names"], false),
		(&["--emit"], false),
	] {
		let args = Args {
			crate_name: None,
			extra_filename: None,
			out_dir: None,
			passthrough: passthrough.iter().map(|arg| (*arg).to_owned()).collect(),
			rustc: "rustc".to_owned(),
		};
		assert_eq!(args.emits_dep_info(), expected, "{passthrough:?}");
	}
}

#[test]
fn reads_source_requires_a_source_file() {
	for (passthrough, expected) in [
		(&["-vV"][..], false),
		(
			&["-", "--crate-name", "___", "--print=file-names"][..],
			false,
		),
		(&["--crate-name", "main", "src/main.rs"][..], true),
		(&["/workspace/build.rs", "--crate-type", "bin"][..], true),
	] {
		let args = Args {
			crate_name: None,
			extra_filename: None,
			out_dir: None,
			passthrough: passthrough.iter().map(|arg| (*arg).to_owned()).collect(),
			rustc: "rustc".to_owned(),
		};
		assert_eq!(args.reads_source(), expected, "{passthrough:?}");
	}
}

#[test]
fn emits_metadata_requires_the_output_directory() {
	for (passthrough, expected) in [
		(&["--emit=dep-info,metadata,link"][..], true),
		(&["--emit", "metadata"], true),
		(&["--emit=metadata=/tmp/libcrate.rmeta,link"], false),
		(&["--emit=dep-info,link"], false),
	] {
		let args = Args {
			crate_name: None,
			extra_filename: None,
			out_dir: None,
			passthrough: passthrough.iter().map(|arg| (*arg).to_owned()).collect(),
			rustc: "rustc".to_owned(),
		};
		assert_eq!(args.emits_metadata(), expected, "{passthrough:?}");
	}
}

#[test]
fn links_unless_every_crate_type_is_a_library() {
	for (passthrough, expected) in [
		(&["--crate-type", "lib"][..], false),
		(&["--crate-type=rlib"], false),
		(&["--crate-type", "lib", "--crate-type", "rlib"], false),
		(&["--crate-type", "bin"], true),
		(&["--crate-type", "proc-macro"], true),
		(&["--crate-type", "lib,cdylib"], true),
		(&["--crate-type", "lib", "--test"], true),
		(&["--test"], true),
		(&[], true),
	] {
		let args = Args {
			crate_name: None,
			extra_filename: None,
			out_dir: None,
			passthrough: passthrough.iter().map(|arg| (*arg).to_owned()).collect(),
			rustc: "rustc".to_owned(),
		};
		assert_eq!(args.links(), expected, "{passthrough:?}");
	}
}

#[test]
fn has_workspace_wrapper_requires_rustc_as_the_first_argument() {
	for (passthrough, expected) in [
		(&["rustc", "--crate-name", "app", "src/main.rs"][..], true),
		(&["/toolchain/bin/rustc", "-vV"], true),
		(&["--crate-name", "rustc", "src/lib.rs"], false),
		(&["-vV"], false),
		(&[], false),
	] {
		let args = Args {
			crate_name: None,
			extra_filename: None,
			out_dir: None,
			passthrough: passthrough.iter().map(|arg| (*arg).to_owned()).collect(),
			rustc: "clippy-driver".to_owned(),
		};
		assert_eq!(args.has_workspace_wrapper(), expected, "{passthrough:?}");
	}
}
