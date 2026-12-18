use super::Args;

fn parse(args: &[&str]) -> Args {
	let command = std::iter::once("rustc").chain(args.iter().copied());
	Args::parse(command.map(str::to_owned)).unwrap()
}

#[test]
fn is_build_script_requires_an_executable() {
	for (crate_name, crate_type, expected) in [
		("build_script_build", "bin", true),
		("build_script_main", "bin", true),
		("build_script_utils", "lib", false),
		("build_script_utils", "proc-macro", false),
		("main", "bin", false),
	] {
		let args = parse(&["--crate-name", crate_name, "--crate-type", crate_type]);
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
		let args = parse(passthrough);
		assert_eq!(args.emits_dep_info(), expected, "{passthrough:?}");
	}
}

#[test]
fn emits_executable_requires_a_linked_binary_or_test() {
	for (passthrough, expected) in [
		(&["--crate-type", "bin", "--emit=dep-info,link"][..], true),
		(&["--crate-type=bin", "--emit=metadata"][..], false),
		(&["--crate-type=lib", "--test", "--emit=link"][..], true),
		(&["--crate-type=lib", "--emit=link"][..], false),
		(&["--crate-type=proc-macro"][..], false),
		(&["--emit=link=/tmp/app"][..], false),
		(&["src/main.rs"][..], true),
	] {
		let args = parse(passthrough);
		assert_eq!(args.emits_executable(), expected, "{passthrough:?}");
	}
}

#[test]
fn source_skips_probes_and_stdin() {
	for (passthrough, expected) in [
		(&["-vV"][..], false),
		(
			&["-", "--crate-name", "___", "--print=file-names"][..],
			false,
		),
		(&["--crate-name", "main", "src/main.rs"][..], true),
		(&["/workspace/build.rs", "--crate-type", "bin"][..], true),
	] {
		let args = parse(passthrough);
		assert_eq!(args.source().is_some(), expected, "{passthrough:?}");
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
		let args = parse(passthrough);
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
		let args = parse(passthrough);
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
		let args = parse(passthrough);
		assert_eq!(args.has_workspace_wrapper(), expected, "{passthrough:?}");
	}
}

#[test]
fn preserve_the_build_script_name_and_redirect_only_its_output() {
	let args = parse(&[
		"--target=aarch64-apple-darwin",
		"--crate-name=build_script_build",
		"-C",
		"extra-filename=-0123",
		"--out-dir",
		"target/debug",
	]);
	assert_eq!(args.crate_name.as_deref(), Some("build_script_build"));
	assert_eq!(args.extra_filename.as_deref(), Some("-0123"));
	assert_eq!(args.out_dir.as_deref(), Some("target/debug"));
	assert_eq!(
		args.passthrough,
		[
			"--target=aarch64-apple-darwin",
			"--crate-name=build_script_build",
			"-C",
			"extra-filename=-0123",
		]
	);
}

#[test]
fn turn_off_the_self_contained_lld_only_for_x86_64_gnu_linux() {
	let native = cfg!(all(
		target_arch = "x86_64",
		target_os = "linux",
		target_env = "gnu"
	));
	for (args, disable) in [
		(&["--crate-name", "probe"][..], native),
		(&["--target", "x86_64-unknown-linux-gnu"], true),
		(&["--target=x86_64-unknown-linux-gnu"], true),
		(&["--target", "aarch64-unknown-linux-gnu"], false),
		(&["--target=x86_64-unknown-linux-musl"], false),
		(&["--target", "aarch64-apple-darwin"], false),
	] {
		let mut expected = args.to_vec();
		if disable {
			expected.extend(["-C", "linker-features=-lld"]);
		}
		assert_eq!(parse(args).passthrough, expected);
	}
	for chosen in [
		&["-C", "linker-features=+lld"][..],
		&["-Clinker-features=-lld"],
		&["--codegen", "linker_features=-lld"],
		&["--codegen=linker-features=+lld"],
	] {
		let mut args = chosen.to_vec();
		args.extend(["--target", "x86_64-unknown-linux-gnu"]);
		assert_eq!(parse(&args).passthrough, args);
	}
}
