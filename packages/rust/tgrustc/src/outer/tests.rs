use {
	super::{
		DepfilePaths, InputPath, build_spawn_args, compiler_stderr, escape_depfile_env_value,
		host_codegen_option, inherited, is_extern_sibling, retain_search_path_entries,
		rewrite_depfile_contents, rewrite_depfile_paths, rewrite_dir_references,
		unescape_depfile_env_value,
	},
	crate::{args::Args, source::Source},
	std::{
		collections::BTreeMap,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
};

// The paths at which a sandbox sees the store on Linux and on macOS, where the server's directory can contain a space.
const SANDBOX_STORES: [&str; 2] = ["/opt/tangram/store", "/Users/user name/.tangram/store"];

#[test]
fn ordinary_variables_reach_the_sandbox() {
	let value = tg::Value::String("value".to_owned());
	for name in [
		"CARGO_BUILD_JOBS",
		"CARGO_MAKEFLAGS",
		"CUSTOM",
		"DYLD_FALLBACK_LIBRARY_PATH",
		"HOME",
		"LANG",
		"LC_ALL",
		"LD_LIBRARY_PATH",
		"MAKEFLAGS",
		"NEXTEST",
		"NEXTEST_RUN_ID",
		"NUM_JOBS",
		"PATH",
		"RUSTC_BOOTSTRAP",
		"TANGRAM_CLI_COMMIT_HASH",
		"TANGRAM_LINKER_PASSTHROUGH",
		"USER",
		"XDG_CONFIG_HOME",
	] {
		assert!(inherited(name, &value, true), "{name}");
		assert!(inherited(name, &value, false), "{name}");
	}
	for name in ["CARGO_HOME", "CARGO_TARGET_DIR", "OLDPWD", "PWD"] {
		assert!(inherited(name, &value, true), "{name}");
		assert!(!inherited(name, &value, false), "{name}");
	}
	for name in [
		"TANGRAM_OUTPUT",
		"TANGRAM_TOKEN",
		"TANGRAM_URL",
		"TGRUSTC_RETRY",
		"TMPDIR",
	] {
		assert!(!inherited(name, &value, true), "{name}");
		assert!(!inherited(name, &value, false), "{name}");
	}
}

#[test]
fn secret_references_keep_their_types() {
	let secret = tg::Secret::new(tg::secret::Id::new(), None);
	let template = tg::Template::with_components([
		tg::template::Component::String("prefix".to_owned()),
		tg::template::Component::Secret(secret.clone()),
	]);
	let env = tg::value::Map::from([
		("HOME".to_owned(), tg::Value::Secret(secret)),
		("PATH".to_owned(), tg::Value::Template(template)),
	]);
	assert!(super::live_variables(&env).next().is_none());
}

#[test]
fn jobserver_descriptors_stay_in_the_outer_process() {
	for name in ["MAKEFLAGS", "CARGO_MAKEFLAGS"] {
		for flags in ["-j --jobserver-auth=3,4", "--jobserver-fds=5,6 -j"] {
			assert!(!inherited(name, &tg::Value::String(flags.to_owned()), true));
		}
		assert!(inherited(
			name,
			&tg::Value::String("-j2 -s".to_owned()),
			true
		));
	}
}

#[test]
fn out_dir_references_respect_path_boundaries() {
	let out_dir = "/tmp/build/out";
	for (raw, expected) in [
		(out_dir, "/checked-in-out"),
		(
			"/tmp/build/out/generated.rs",
			"/checked-in-out/generated.rs",
		),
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
		(
			"/tmp/build/out-other/file.rs",
			"/tmp/build/out-other/file.rs",
		),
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
	let host_dirs = DepfilePaths {
		directories: vec![InputPath::new(&artifact, "/target/build/out", "")],
		relative_out_dir: None,
	};
	for store in SANDBOX_STORES {
		let path = store.replace(' ', "\\ ");
		let contents = format!(
			"/build/lib.rmeta: {path}/{id}/private.rs\n\n{path}/{id}/private.rs:\n\n# env-dep:OUT_DIR={store}/{id}\n"
		);
		assert_eq!(
			rewrite_depfile_contents(&contents, &host_dirs, Path::new(store), Path::new(store)),
			"/build/lib.rmeta: /target/build/out/private.rs\n\n/target/build/out/private.rs:\n\n# env-dep:OUT_DIR=/target/build/out\n",
			"{store}",
		);
	}
}

#[test]
fn depfile_paths_escape_host_dirs() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let host_dirs = DepfilePaths {
		directories: vec![InputPath::new(&artifact, "/target dir/out", "")],
		relative_out_dir: None,
	};
	for store in SANDBOX_STORES {
		let path = store.replace(' ', "\\ ");
		let contents =
			format!("/build/lib.rmeta: {path}/{id}/private.rs\n\n# env-dep:OUT_DIR={store}/{id}\n");
		assert_eq!(
			rewrite_depfile_contents(&contents, &host_dirs, Path::new(store), Path::new(store)),
			"/build/lib.rmeta: /target\\ dir/out/private.rs\n\n# env-dep:OUT_DIR=/target dir/out\n",
			"{store}",
		);
	}
}

#[test]
fn depfile_env_values_unescape_what_rustc_escapes() {
	for (value, escaped) in [
		("plain", "plain"),
		("a\\b", "a\\\\b"),
		("a\nb\rc", "a\\nb\\rc"),
		("\\n", "\\\\n"),
	] {
		assert_eq!(escape_depfile_env_value(value), escaped);
		assert_eq!(unescape_depfile_env_value(escaped).as_deref(), Some(value));
	}
	for escaped in ["a\\tb", "trailing\\"] {
		assert_eq!(unescape_depfile_env_value(escaped), None, "{escaped:?}");
	}
}

#[test]
fn depfile_paths_restore_grafted_outputs_and_relative_environment() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let store = SANDBOX_STORES[0];
	let root = format!("{store}/{id}");
	let contents = format!(
		"/build/lib.rmeta: {root}/.tgrustc-out-dir/generated.rs {root}/app/../.tgrustc-out-dir/generated.rs {root}/app/src/lib.rs\n# env-dep:GENERATED_PATH=../.tgrustc-out-dir/generated.rs\n# env-dep:OTHER=../.tgrustc-out-dir-other/file\n"
	);
	let host_dirs = DepfilePaths {
		directories: vec![
			InputPath::new(&artifact, "/target dir/out", "/app/../.tgrustc-out-dir"),
			InputPath::new(&artifact, "/target dir/out", "/.tgrustc-out-dir"),
			InputPath::new(&artifact, "/project", ""),
		],
		relative_out_dir: Some((
			"../../target dir/out".to_owned(),
			"../.tgrustc-out-dir".to_owned(),
		)),
	};
	assert_eq!(
		rewrite_depfile_contents(&contents, &host_dirs, Path::new(store), Path::new(store)),
		"/build/lib.rmeta: /target\\ dir/out/generated.rs /target\\ dir/out/generated.rs /project/app/src/lib.rs\n# env-dep:GENERATED_PATH=../../target dir/out/generated.rs\n# env-dep:OTHER=../.tgrustc-out-dir-other/file\n",
	);
}

#[test]
fn depfile_paths_use_the_host_store() {
	let host_dirs = DepfilePaths {
		directories: Vec::new(),
		relative_out_dir: None,
	};
	for store in SANDBOX_STORES {
		let path = store.replace(' ', "\\ ");
		let contents = format!("/build/lib.rmeta: {path}/fil_0\n\n# env-dep:FILE={store}/fil_0\n");
		assert_eq!(
			rewrite_depfile_contents(
				&contents,
				&host_dirs,
				Path::new(store),
				Path::new("/host data/store")
			),
			"/build/lib.rmeta: /host\\ data/store/fil_0\n\n# env-dep:FILE=/host data/store/fil_0\n",
			"{store}",
		);
	}
}

#[test]
fn depfile_rewrite_skips_other_compilations() {
	let artifact: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let id = artifact.id();
	let store = SANDBOX_STORES[1];
	let contents = format!(
		"/build/lib.rmeta: {}/{id}/private.rs\n",
		store.replace(' ', "\\ ")
	);
	let out_dir = tempfile::tempdir().unwrap();
	std::fs::write(out_dir.path().join("this.d"), &contents).unwrap();
	std::fs::write(out_dir.path().join("other.d"), &contents).unwrap();
	let depfiles = vec!["this.d".to_owned()];
	let host_dirs = DepfilePaths {
		directories: vec![InputPath::new(&artifact, "/target/build/out", "")],
		relative_out_dir: None,
	};
	crate::runtime()
		.unwrap()
		.block_on(rewrite_depfile_paths(
			out_dir.path(),
			&depfiles,
			&host_dirs,
			Path::new(store),
			Path::new(store),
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
fn sandbox_paths_are_removed_before_the_rewrites() {
	let artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let template = tg::Template::with_components([tg::template::Component::Artifact(artifact)]);
	let typed = tg::Template::builder()
		.components(template.components.clone())
		.string("/lib")
		.build();
	let mut env = tg::value::Map::from([
		("CARGO_MANIFEST_DIR".to_owned(), template.into()),
		("TGRUSTC_RUNNER_WORKSPACE".to_owned(), typed.clone().into()),
		("LD_LIBRARY_PATH".to_owned(), typed.into()),
		("OTHER".to_owned(), "/workspace/other".to_owned().into()),
		("PWD".to_owned(), "/workspace".to_owned().into()),
		(
			"TGRUSTC_SOURCE_DIR".to_owned(),
			"/workspace".to_owned().into(),
		),
	]);
	env.retain(|name, value| inherited(name, value, false));
	rewrite_dir_references(&mut env, "CARGO_MANIFEST_DIR", "/workspace");
	assert_eq!(
		env.keys().collect::<Vec<_>>(),
		["CARGO_MANIFEST_DIR", "LD_LIBRARY_PATH", "OTHER"],
	);
	assert_eq!(render(&env["LD_LIBRARY_PATH"]), "/checked-in-out/lib");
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

fn compiler_args(args: &[&str]) -> Args {
	Args {
		crate_name: None,
		extra_filename: None,
		out_dir: None,
		passthrough: args.iter().map(|arg| (*arg).to_owned()).collect(),
		rustc: "rustc".to_owned(),
	}
}

#[tokio::test]
async fn host_linker_options_in_spawn_args() {
	let path = Path::new("/workspace");
	let source = Source::new(tg::Directory::builder().build().into(), path);
	for (args, expected) in [
		(&["-C", "link-arg=-fuse-ld=mold"][..], &[][..]),
		(&["-Clink_arg=-fuse-ld=mold"], &[]),
		(&["--codegen", "linker=/usr/bin/gcc"], &[]),
		(
			&["--codegen=link_args=-fuse-ld=lld -s"],
			&["--codegen=link_args=-s"],
		),
		(
			&["-C", "link-args=-s -fuse-ld=lld"],
			&["-C", "link-args=-s"],
		),
		(&["-C", "opt-level=3"], &["-C", "opt-level=3"]),
		(&["-C"], &["-C"]),
	] {
		let input = compiler_args(args);
		for (host_cargo, expected) in [(true, expected), (false, args)] {
			let spawn = build_spawn_args(
				&input,
				&source.artifact,
				&source,
				path,
				&[],
				host_cargo,
				None,
			)
			.await
			.unwrap();
			let actual = spawn[1..].iter().map(render).collect::<Vec<_>>();
			assert_eq!(actual, expected, "{args:?}");
		}
	}
}

#[tokio::test]
async fn spawn_args_omit_the_incremental_directory() {
	let path = Path::new("/workspace");
	let source = Source::new(tg::Directory::builder().build().into(), path);
	let input = compiler_args(&[
		"--crate-name",
		"probe",
		"-C",
		"incremental=/target/debug/incremental",
		"-C",
		"opt-level=0",
		"-Cincremental=/target/debug/incremental",
		"-Cdebuginfo=2",
		"--codegen",
		"incremental=/target/debug/incremental",
		"--codegen",
		"metadata=0123456789abcdef",
		"--codegen=incremental=/target/debug/incremental",
		"--codegen=strip=none",
		"--edition=2021",
	]);
	let expected = [
		"--crate-name",
		"probe",
		"-C",
		"opt-level=0",
		"-Cdebuginfo=2",
		"--codegen",
		"metadata=0123456789abcdef",
		"--codegen=strip=none",
		"--edition=2021",
	];
	for host_cargo in [false, true] {
		let spawn = build_spawn_args(
			&input,
			&source.artifact,
			&source,
			path,
			&[],
			host_cargo,
			None,
		)
		.await
		.unwrap();
		let actual = spawn[1..].iter().map(render).collect::<Vec<_>>();
		assert_eq!(actual, expected, "host_cargo={host_cargo}");
	}
}

#[test]
fn host_linker_options_preserve_artifact_references() {
	let id = tg::File::with_contents("linker").id();
	let linker = format!("/opt/tangram/store/{id}");
	for option in [
		format!("linker={linker}"),
		format!("link-arg=-fuse-ld={linker}"),
	] {
		let actual = host_codegen_option(&option).unwrap();
		assert_eq!(actual.as_deref(), Some(option.as_str()));
	}
	let kept = format!("link_args=-s -fuse-ld={linker}");
	let mixed = format!("{kept} -fuse-ld=missing");
	let actual = host_codegen_option(&mixed).unwrap();
	assert_eq!(actual.as_deref(), Some(kept.as_str()));
	let unrelated = format!("linker=/unrelated/store/{id}");
	assert_eq!(host_codegen_option(&unrelated).unwrap(), None);
}

#[tokio::test]
async fn remap_path_prefixes_follow_the_checked_in_inputs() {
	let path = Path::new("/work=space/packages/member");
	let root = tg::Directory::builder()
		.entry("member", tg::Directory::builder().build())
		.build();
	let data = root.state().object().unwrap().to_data();
	let member = root.state().decode(data).unwrap().children().pop().unwrap();
	let artifact = tg::Artifact::try_from(member).unwrap();
	let source = Source::new(artifact, path);
	let directories = [InputPath::new(&source.artifact, path, "/member")];
	let mut args = compiler_args(&[
		"--remap-path-scope=object",
		"--remap-path-prefix",
		"/work=space=.",
		"--remap-path-prefix=/target=/cargo/build-dir",
		"--remap-path-prefix=/other=/cargo/build-dir",
		"--remap-path-prefix=/work=space/packages/member2=/other",
		"--remap-path-prefix=relative=/relative",
	]);
	args.out_dir = Some("/target/debug/deps".to_owned());
	let spawn = build_spawn_args(
		&args,
		&source.artifact,
		&source,
		path,
		&directories,
		false,
		None,
	)
	.await
	.unwrap();
	let tg::Value::Template(mapping) = &spawn[2] else {
		panic!("expected a path mapping");
	};
	let input = mapping.artifacts().next().unwrap();
	assert_eq!(input.state().ancestors(), [tg::Id::from(root.id())]);
	assert_eq!(
		spawn[1..].iter().map(render).collect::<Vec<_>>(),
		[
			"--remap-path-scope=object",
			"--remap-path-prefix=/checked-in-out/member=packages/member",
			"--remap-path-prefix=/other=/cargo/build-dir",
			"--remap-path-prefix=/work=space/packages/member2=/other",
			"--remap-path-prefix=relative=/relative",
		]
	);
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

#[test]
fn search_paths_hold_only_the_metadata_of_a_library_for_a_compilation_that_does_not_link() {
	let paths = [
		"liba-1.rlib",
		"liba-1.rmeta",
		"libb-2.rlib",
		"libc-3.rmeta",
		"libd-4.so",
	]
	.map(|name| (name.to_owned(), PathBuf::from(name)));
	let names = |links| {
		let mut paths = paths.to_vec();
		retain_search_path_entries(&mut paths, links);
		paths.into_iter().map(|(name, _)| name).collect::<Vec<_>>()
	};
	assert_eq!(
		names(false),
		["liba-1.rmeta", "libb-2.rlib", "libc-3.rmeta", "libd-4.so"],
	);
	assert_eq!(names(true), paths.map(|(name, _)| name));
}

#[test]
fn externs_hold_only_the_metadata_when_cargo_names_it() {
	assert!(is_extern_sibling("liba-1.rmeta", "liba-1.rmeta"));
	assert!(!is_extern_sibling("liba-1.rmeta", "liba-1.rlib"));
	assert!(is_extern_sibling("liba-1.rlib", "liba-1.rlib"));
	assert!(is_extern_sibling("liba-1.rlib", "liba-1.rmeta"));
	assert!(is_extern_sibling("liba-1.so", "liba-1.so"));
}

#[test]
fn only_installed_metadata_is_reported_once() {
	let report = r#"{"$message_type":"artifact","artifact":"/output/build/liba-1.rmeta","emit":"metadata","extra":42}"#;
	let missing = report.replace("liba", "libb");
	let diagnostic = "{\"$message_type\":\"diagnostic\",\"message\":\"failed to link\"}\n";
	let depfile = "{\"$message_type\":\"artifact\",\"artifact\":\"/output/build/a-1.d\",\"emit\":\"dep-info\"}\n";
	let log = format!("{diagnostic}{report}\n{missing}\n{depfile}{report}\nnon-json\n");
	let bytes = compiler_stderr(log.as_bytes(), Vec::new()).unwrap();
	assert_eq!(bytes, format!("{diagnostic}{depfile}non-json\n").as_bytes());

	let path = PathBuf::from("/target/\"a b\"/liba-1.rmeta");
	let bytes = compiler_stderr(log.as_bytes(), vec![path]).unwrap();
	let installed = report.replace("/output/build", r#"/target/\"a b\""#);
	assert_eq!(
		bytes,
		format!("{diagnostic}{installed}\n{depfile}non-json\n").as_bytes()
	);
}

#[test]
fn only_plain_rust_libraries_can_skip_lock_processing() {
	use tg::file::xattrs;
	let tmp = tempfile::tempdir().unwrap();
	let path = tmp.path().join("libtest.rlib");
	std::fs::write(&path, b"library").unwrap();
	let source = tg::Reference::with_object(tg::Directory::builder().build().id().into());
	let write = |reference| {
		xattrs::write_dependencies(&path, &[reference], xattrs::Options::default()).unwrap();
	};
	assert!(super::library_references(&path).is_none());
	write(tg::Reference::with_path("source".into()));
	assert!(super::library_references(&path).is_none());
	write(source.clone());
	assert_eq!(super::library_references(&path), Some(vec![source]));
	let link = tmp.path().join("link.rmeta");
	std::os::unix::fs::symlink(&path, &link).unwrap();
	assert!(super::library_references(&link).is_none());
	xattrs::write_lock(&path, b"existing").unwrap();
	assert!(super::library_references(&path).is_none());
}
