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
fn externs_keeps_a_path_with_a_comma() {
	let args = Args {
		crate_name: None,
		extra_filename: None,
		out_dir: None,
		passthrough: [
			"--extern",
			"a=/one, two/liba.rmeta",
			"--extern=noprelude,nounused:b=/libb.rlib",
		]
		.map(str::to_owned)
		.to_vec(),
		rustc: "rustc".to_owned(),
	};
	assert_eq!(
		args.externs(),
		["a=/one, two/liba.rmeta", "noprelude,nounused:b=/libb.rlib"]
	);
}

#[test]
fn is_library_requires_a_library_that_a_compilation_can_name() {
	for (passthrough, library, proc_macro) in [
		(&["--crate-type", "lib"][..], true, false),
		(&["--crate-type=rlib,dylib"], true, false),
		(&["--crate-type", "proc-macro"], true, true),
		(&["--crate-type", "bin"], false, false),
		(&["--crate-type", "cdylib"], false, false),
		(&["--crate-type", "lib", "--test"], false, false),
		(&[], false, false),
	] {
		let args = Args {
			crate_name: None,
			extra_filename: None,
			out_dir: None,
			passthrough: passthrough.iter().map(|arg| (*arg).to_owned()).collect(),
			rustc: "rustc".to_owned(),
		};
		assert_eq!(args.is_library(), library, "{passthrough:?}");
		assert_eq!(args.is_proc_macro(), proc_macro, "{passthrough:?}");
	}
}
