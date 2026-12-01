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
