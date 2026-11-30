use {
	super::{
		DepfilePaths, SANDBOX_STORE_DIR, remove_linker_selection, rewrite_depfile_contents,
		rewrite_depfile_paths, rewrite_dir_references, sandbox_has_linker, sandbox_path,
	},
	std::{
		collections::BTreeMap,
		ffi::OsStr,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
};

#[test]
fn out_dir_references_respect_path_boundaries() {
	let out_dir = "/tmp/build/out";
	for (raw, expected) in [
		(out_dir, "/checked-in-out"),
		("/tmp/build/out/generated.rs", "/checked-in-out/generated.rs"),
		(
			"/tmp/build/out:/tmp/build/out/generated.rs",
			"/checked-in-out:/checked-in-out/generated.rs",
		),
		(
			"prefix=\"/tmp/build/out/generated.rs\"",
			"prefix=\"/checked-in-out/generated.rs\"",
		),
		(
			"/backup/tmp/build/out/generated.rs",
			"/backup/tmp/build/out/generated.rs",
		),
		("/tmp/build/out-other/file.rs", "/tmp/build/out-other/file.rs"),
		(
			"/tmp/build/out/tmp/build/out/file.rs",
			"/checked-in-out/tmp/build/out/file.rs",
		),
		(
			"/backup/tmp/build/out/file.rs:/tmp/build/out/file.rs",
			"/backup/tmp/build/out/file.rs:/checked-in-out/file.rs",
		),
	] {
		let artifact = tg::Directory::with_entries(BTreeMap::new()).into();
		let template = tg::Template::with_components([tg::template::Component::Artifact(artifact)]);
		let mut env = tg::value::Map::from([
			("GENERATED_PATH".to_owned(), raw.to_owned().into()),
			("OUT_DIR".to_owned(), template.into()),
		]);
		rewrite_dir_references(&mut env, "OUT_DIR", out_dir);
		assert_eq!(render(&env["GENERATED_PATH"]), expected, "{raw}");
	}
}

#[test]
fn depfile_paths_use_host_dirs() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let sandbox_dir = format!("{SANDBOX_STORE_DIR}/{id}");
	let contents = format!(
		"/build/lib.rmeta: {sandbox_dir}/private.rs\n\n{sandbox_dir}/private.rs:\n\n# env-dep:OUT_DIR={sandbox_dir}\n"
	);
	let host_dirs = DepfilePaths {
		directories: vec![(id.to_string(), PathBuf::from("/target/build/out"))],
		relative_out_dir: None,
	};
	assert_eq!(
		rewrite_depfile_contents(&contents, &host_dirs, Path::new(SANDBOX_STORE_DIR)),
		"/build/lib.rmeta: /target/build/out/private.rs\n\n/target/build/out/private.rs:\n\n# env-dep:OUT_DIR=/target/build/out\n",
	);
}

#[test]
fn depfile_paths_escape_host_dirs() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let sandbox_dir = format!("{SANDBOX_STORE_DIR}/{id}");
	let contents =
		format!("/build/lib.rmeta: {sandbox_dir}/private.rs\n\n# env-dep:OUT_DIR={sandbox_dir}\n");
	let host_dirs = DepfilePaths {
		directories: vec![(id.to_string(), PathBuf::from("/target dir/out"))],
		relative_out_dir: None,
	};
	assert_eq!(
		rewrite_depfile_contents(&contents, &host_dirs, Path::new(SANDBOX_STORE_DIR)),
		"/build/lib.rmeta: /target\\ dir/out/private.rs\n\n# env-dep:OUT_DIR=/target dir/out\n",
	);
}

#[test]
fn depfile_paths_restore_grafted_outputs_and_relative_environment() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let root = format!("{SANDBOX_STORE_DIR}/{id}");
	let contents = format!(
		"/build/lib.rmeta: {root}/.tgrustc-out-dir/generated.rs {root}/app/../.tgrustc-out-dir/generated.rs {root}/app/src/lib.rs\n# env-dep:GENERATED_PATH=../.tgrustc-out-dir/generated.rs\n# env-dep:OTHER=../.tgrustc-out-dir-other/file\n"
	);
	let host_dirs = DepfilePaths {
		directories: vec![
			(
				format!("{id}/app/../.tgrustc-out-dir"),
				PathBuf::from("/target dir/out"),
			),
			(
				format!("{id}/.tgrustc-out-dir"),
				PathBuf::from("/target dir/out"),
			),
			(id.to_string(), PathBuf::from("/project")),
		],
		relative_out_dir: Some((
			"../../target dir/out".to_owned(),
			"../.tgrustc-out-dir".to_owned(),
		)),
	};
	assert_eq!(
		rewrite_depfile_contents(&contents, &host_dirs, Path::new(SANDBOX_STORE_DIR)),
		"/build/lib.rmeta: /target\\ dir/out/generated.rs /target\\ dir/out/generated.rs /project/app/src/lib.rs\n# env-dep:GENERATED_PATH=../../target dir/out/generated.rs\n# env-dep:OTHER=../.tgrustc-out-dir-other/file\n",
	);
}

#[test]
fn depfile_paths_use_the_host_store() {
	let host_dirs = DepfilePaths {
		directories: Vec::new(),
		relative_out_dir: None,
	};
	let contents = format!(
		"/build/lib.rmeta: {SANDBOX_STORE_DIR}/fil_0\n\n# env-dep:FILE={SANDBOX_STORE_DIR}/fil_0\n"
	);
	assert_eq!(
		rewrite_depfile_contents(&contents, &host_dirs, Path::new("/host data/store")),
		"/build/lib.rmeta: /host\\ data/store/fil_0\n\n# env-dep:FILE=/host data/store/fil_0\n",
	);
}

#[test]
fn depfile_rewrite_skips_other_compilations() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let contents = format!("/build/lib.rmeta: {SANDBOX_STORE_DIR}/{id}/private.rs\n");
	let out_dir = tempfile::tempdir().unwrap();
	std::fs::write(out_dir.path().join("this.d"), &contents).unwrap();
	std::fs::write(out_dir.path().join("other.d"), &contents).unwrap();
	let depfiles = vec!["this.d".to_owned()];
	let host_dirs = DepfilePaths {
		directories: vec![(id.to_string(), PathBuf::from("/target/build/out"))],
		relative_out_dir: None,
	};
	crate::runtime()
		.unwrap()
		.block_on(rewrite_depfile_paths(
			out_dir.path(),
			&depfiles,
			&host_dirs,
			Path::new(SANDBOX_STORE_DIR),
		))
		.unwrap();
	assert_eq!(
		std::fs::read_to_string(out_dir.path().join("this.d")).unwrap(),
		"/build/lib.rmeta: /target/build/out/private.rs\n",
	);
	assert_eq!(
		std::fs::read_to_string(out_dir.path().join("other.d")).unwrap(),
		contents,
	);
}

#[test]
fn manifest_dir_references_use_the_source_artifact() {
	let artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let template = tg::Template::with_components([tg::template::Component::Artifact(artifact)]);
	let mut env = tg::value::Map::from([
		("CARGO_MANIFEST_DIR".to_owned(), template.into()),
		(
			"RUSTY_V8_SRC_BINDING_PATH".to_owned(),
			"/registry/v8-152.2.0/gen/src_binding.rs".to_owned().into(),
		),
	]);
	rewrite_dir_references(&mut env, "CARGO_MANIFEST_DIR", "/registry/v8-152.2.0");
	assert_eq!(
		render(&env["RUSTY_V8_SRC_BINDING_PATH"]),
		"/checked-in-out/gen/src_binding.rs",
	);
}

#[test]
fn test_executables_keep_their_host_paths() {
	let artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let template = tg::Template::with_components([tg::template::Component::Artifact(artifact)]);
	let mut env = tg::value::Map::from([
		("CARGO_MANIFEST_DIR".to_owned(), template.into()),
		(
			"CARGO_BIN_EXE_my-app".to_owned(),
			"/crate/target/debug/my-app".to_owned().into(),
		),
		("OTHER".to_owned(), "/crate/other".to_owned().into()),
	]);
	rewrite_dir_references(&mut env, "CARGO_MANIFEST_DIR", "/crate");
	assert!(
		matches!(&env["CARGO_BIN_EXE_my-app"], tg::Value::String(path) if path == "/crate/target/debug/my-app")
	);
	assert_eq!(render(&env["OTHER"]), "/checked-in-out/other");
}

#[test]
fn out_dir_references_preserve_existing_artifacts() {
	let artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let template = tg::Template::with_components([tg::template::Component::Artifact(artifact)]);
	let value = tg::Template::builder()
		.components(template.components.clone())
		.string("/tmp/build/out/file.rs:/tmp/build/out/generated.rs")
		.build();
	let mut env = tg::value::Map::from([
		("GENERATED_PATH".to_owned(), value.into()),
		("OUT_DIR".to_owned(), template.into()),
	]);
	rewrite_dir_references(&mut env, "OUT_DIR", "/tmp/build/out");
	assert_eq!(
		render(&env["GENERATED_PATH"]),
		"/checked-in-out/tmp/build/out/file.rs:/checked-in-out/generated.rs",
	);
}

#[test]
fn linker_selection_is_removed_in_each_spelling() {
	for option in [
		&["-C", "link-arg=-fuse-ld=mold"][..],
		&["-Clink-arg=-fuse-ld=mold"],
		&["--codegen", "link-arg=-fuse-ld=mold"],
		&["--codegen=link-arg=-fuse-ld=mold"],
		&["-C", "link_arg=-fuse-ld=mold"],
		&["-C", "link-args=-fuse-ld=lld"],
		&["-Clink-args=-fuse-ld=lld"],
		&["--codegen", "link_args=-fuse-ld=lld"],
		&["--codegen=link-args=-fuse-ld=lld"],
	] {
		let args = strings(&[&["--crate-name", "app"][..], option, &["src/main.rs"]].concat());
		assert_eq!(
			remove_linker_selection(&args, |_| true),
			["--crate-name", "app", "src/main.rs"],
			"{option:?}",
		);
	}
}

#[test]
fn linker_selection_is_removed_from_link_args_lists() {
	for (args, expected) in [
		(
			&["-C", "link-args=-fuse-ld=lld -Wl,--gc-sections"][..],
			&["-C", "link-args=-Wl,--gc-sections"][..],
		),
		(
			&["-Clink-args=-Wl,-z,now\t-fuse-ld=mold  -Wl,--gc-sections"],
			&["-Clink-args=-Wl,-z,now -Wl,--gc-sections"],
		),
		(
			&["--codegen=link_args=-Wl,-z,now -fuse-ld=mold"],
			&["--codegen=link_args=-Wl,-z,now"],
		),
		(&["-C", "link-args=-fuse-ld=mold  -fuse-ld=lld"], &[]),
		(&["--codegen=link-args= -fuse-ld=mold "], &[]),
	] {
		assert_eq!(
			remove_linker_selection(&strings(args), |_| true),
			expected,
			"{args:?}"
		);
	}
}

#[test]
fn linker_selection_removal_keeps_other_options() {
	for args in [
		&["-C", "opt-level=3"][..],
		&["-C", "linker-features=-lld"],
		&["-C", "linker-flavor=gcc"],
		&["-Cembed-bitcode=no"],
		&["--codegen=strip=debuginfo"],
		&["-C", "link-arg=-Wl,--gc-sections"],
		&["-C", "link-arg=-Wl,-fuse-ld=mold"],
		&["-C", "link-arg= -fuse-ld=mold"],
		&["-Clink-args=-Wl,-z,now  -Wl,--gc-sections"],
		&["--codegen", "link-args=-Wl,-fuse-ld=mold"],
		&["--cfg", "feature=\"fuse-ld\""],
		&["-L", "native=/usr/lib/-fuse-ld=mold"],
		&["-C"],
	] {
		assert_eq!(
			remove_linker_selection(&strings(args), |_| false),
			args,
			"{args:?}"
		);
	}
}

#[test]
fn linker_selection_removal_preserves_order() {
	let args = strings(&[
		"--crate-name",
		"app",
		"--edition=2024",
		"-L",
		"dependency=/target/debug/deps",
		"-C",
		"linker=gcc",
		"-C",
		"link-arg=-fuse-ld=mold",
		"--extern",
		"serde=/target/debug/deps/libserde-0123.rlib",
		"-C",
		"opt-level=3",
		"-Clink-args=-fuse-ld=mold -Wl,--as-needed",
		"-C",
		"linker=/usr/bin/clang",
		"-C",
		"link-arg=-Wl,--gc-sections",
		"src/main.rs",
	]);
	assert_eq!(
		remove_linker_selection(&args, |linker| linker == "gcc"),
		[
			"--crate-name",
			"app",
			"--edition=2024",
			"-L",
			"dependency=/target/debug/deps",
			"-C",
			"linker=gcc",
			"--extern",
			"serde=/target/debug/deps/libserde-0123.rlib",
			"-C",
			"opt-level=3",
			"-Clink-args=-Wl,--as-needed",
			"-C",
			"link-arg=-Wl,--gc-sections",
			"src/main.rs",
		],
	);
}

#[test]
fn linkers_that_the_sandbox_cannot_run_are_removed_in_each_spelling() {
	for option in [
		&["-C", "linker=/usr/bin/clang"][..],
		&["-Clinker=/usr/bin/clang"],
		&["--codegen", "linker=/usr/bin/clang"],
		&["--codegen=linker=/usr/bin/clang"],
	] {
		let args = strings(&[&["--crate-name", "app"][..], option, &["src/main.rs"]].concat());
		assert_eq!(
			remove_linker_selection(&args, |_| false),
			["--crate-name", "app", "src/main.rs"],
			"{option:?}",
		);
		assert_eq!(
			remove_linker_selection(&args, |linker| linker == "/usr/bin/clang"),
			args,
			"{option:?}",
		);
	}
}

#[test]
fn linker_removal_leaves_the_last_linker_that_the_sandbox_can_run() {
	let has_linker = |linker: &str| matches!(linker, "cc" | "gcc");
	for (args, expected) in [
		(
			&["-C", "linker=gcc", "-C", "linker=/usr/bin/clang"][..],
			&["-C", "linker=gcc"][..],
		),
		(
			&["-Clinker=clang", "--codegen=linker=gcc"],
			&["--codegen=linker=gcc"],
		),
		(
			&["-C", "linker=gcc", "-C", "linker=cc"],
			&["-C", "linker=gcc", "-C", "linker=cc"],
		),
		(&["-C", "linker=clang", "-C", "linker=/usr/bin/clang"], &[]),
	] {
		assert_eq!(
			remove_linker_selection(&strings(args), has_linker),
			expected,
			"{args:?}"
		);
	}
}

#[test]
fn cargo_linkers_are_kept_and_host_linkers_are_removed() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let sdk = tempfile::tempdir().unwrap();
	std::fs::create_dir(sdk.path().join("bin")).unwrap();
	for name in ["gcc", "aarch64-unknown-linux-gnu-cc"] {
		std::fs::write(sdk.path().join("bin").join(name), "").unwrap();
	}
	let sandbox_path = sandbox_path(Some(sdk.path().as_os_str()), OsStr::new("/usr/bin"));
	let script = format!("linker={SANDBOX_STORE_DIR}/{id}");
	let wrapper = format!("linker=/home/user/.tangram/checkouts/{id}/bin/gcc");
	let args = strings(&[
		"-C",
		"linker=gcc",
		"-C",
		"linker=aarch64-unknown-linux-gnu-cc",
		"-C",
		&script,
		"-C",
		&wrapper,
		"-C",
		"linker=clang",
		"-C",
		"linker=/usr/bin/gcc",
		"-C",
		"linker=tools/ld",
	]);
	assert_eq!(
		remove_linker_selection(&args, |linker| sandbox_has_linker(linker, &sandbox_path)),
		[
			"-C",
			"linker=gcc",
			"-C",
			"linker=aarch64-unknown-linux-gnu-cc",
			"-C",
			&script,
			"-C",
			&wrapper,
		],
	);
}

#[test]
fn sandbox_path_contains_the_sdk_and_the_store_entries_of_path() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let sdk = format!("{SANDBOX_STORE_DIR}/{id}");
	let path = format!("/usr/bin:{SANDBOX_STORE_DIR}/{id}/tools:/home/user/.cargo/bin");
	assert_eq!(
		sandbox_path(Some(OsStr::new(&sdk)), OsStr::new(&path)),
		[
			PathBuf::from(format!("{sdk}/bin")),
			PathBuf::from(format!("{SANDBOX_STORE_DIR}/{id}/tools")),
		],
	);
	assert_eq!(
		sandbox_path(Some(OsStr::new("")), OsStr::new("/usr/bin")),
		Vec::<PathBuf>::new(),
	);
	assert_eq!(
		sandbox_path(None, OsStr::new(&path)),
		[PathBuf::from(format!("{SANDBOX_STORE_DIR}/{id}/tools"))],
	);
}

#[test]
fn sandbox_linkers_are_store_paths_or_names_on_the_sandbox_path() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("gcc"), "").unwrap();
	std::fs::create_dir(dir.path().join("subdir")).unwrap();
	let sandbox_path = vec![dir.path().to_owned()];
	for (linker, expected) in [
		(format!("{SANDBOX_STORE_DIR}/{id}"), true),
		(format!("{SANDBOX_STORE_DIR}/{id}/bin/cc"), true),
		(format!("/home/user/.tangram/checkouts/{id}/bin/cc"), true),
		("gcc".to_owned(), true),
		("clang".to_owned(), false),
		("subdir".to_owned(), false),
		(String::new(), false),
		("/usr/bin/gcc".to_owned(), false),
		(format!("{SANDBOX_STORE_DIR}/not-an-artifact/bin/cc"), false),
		(format!("/opt/tangram/other/{id}/bin/cc"), false),
		(format!("store/{id}/bin/cc"), false),
		("bin/gcc".to_owned(), false),
	] {
		assert_eq!(
			sandbox_has_linker(&linker, &sandbox_path),
			expected,
			"{linker}"
		);
	}
}

fn render(value: &tg::Value) -> String {
	match value {
		tg::Value::String(string) => string.clone(),
		tg::Value::Template(template) => template
			.try_render_sync(|component| match component {
				tg::template::Component::Artifact(_) => Ok("/checked-in-out".into()),
				tg::template::Component::Placeholder(_) | tg::template::Component::Secret(_) => {
					panic!("expected a literal or an artifact")
				},
				tg::template::Component::String(string) => Ok(string.as_str().into()),
			})
			.unwrap(),
		_ => panic!("expected a string or a template"),
	}
}

fn strings(args: &[&str]) -> Vec<String> {
	args.iter().copied().map(str::to_owned).collect()
}
