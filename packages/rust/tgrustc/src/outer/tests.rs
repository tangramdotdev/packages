use {
	super::{
		DepfilePaths, build_spawn_args, command_id, disables_self_contained_lld,
		escape_depfile_env_value, host_codegen_option, is_extern_sibling, remove_denied_strings,
		remove_reported_metadata, retain_search_path_entries, rewrite_depfile_contents,
		rewrite_depfile_paths, rewrite_dir_references, unescape_depfile_env_value,
	},
	std::{
		collections::BTreeMap,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
};

// The paths at which a sandbox sees the store on Linux and on macOS, where the server's directory can contain a space.
const SANDBOX_STORES: [&str; 2] = ["/opt/tangram/store", "/Users/user name/.tangram/store"];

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
		directories: vec![(id.to_string(), PathBuf::from("/target/build/out"))],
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
		directories: vec![(id.to_string(), PathBuf::from("/target dir/out"))],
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
		directories: vec![(id.to_string(), PathBuf::from("/target/build/out"))],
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
fn denied_strings_are_removed_before_the_rewrites() {
	let artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let template = tg::Template::with_components([tg::template::Component::Artifact(artifact)]);
	let typed = tg::Template::builder()
		.components(template.components.clone())
		.string("/lib")
		.build();
	let mut env = tg::value::Map::from([
		("CARGO_MANIFEST_DIR".to_owned(), template.into()),
		("LD_LIBRARY_PATH".to_owned(), typed.into()),
		("OTHER".to_owned(), "/workspace/other".to_owned().into()),
		("PWD".to_owned(), "/workspace".to_owned().into()),
		(
			"TGRUSTC_SOURCE_DIR".to_owned(),
			"/workspace".to_owned().into(),
		),
	]);
	remove_denied_strings(&mut env);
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

#[tokio::test]
async fn host_linker_options_in_spawn_args() {
	let artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let path = Path::new("/workspace");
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
		let input = args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
		for (host_cargo, expected) in [(true, expected), (false, args)] {
			let spawn =
				build_spawn_args(&input, &artifact, &artifact, path, path, host_cargo, true)
					.await
					.unwrap();
			let actual = spawn[1..].iter().map(render).collect::<Vec<_>>();
			let mut expected = expected.to_vec();
			if host_cargo && SELF_CONTAINED_LLD {
				expected.extend(LLD_OFF);
			}
			assert_eq!(actual, expected, "{args:?}");
		}
	}
}

#[tokio::test]
async fn spawn_args_omit_the_incremental_directory() {
	let artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let path = Path::new("/workspace");
	let input = [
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
	]
	.map(ToOwned::to_owned);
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
		let spawn = build_spawn_args(&input, &artifact, &artifact, path, path, host_cargo, true)
			.await
			.unwrap();
		let actual = spawn[1..].iter().map(render).collect::<Vec<_>>();
		let mut expected = expected.to_vec();
		if host_cargo && SELF_CONTAINED_LLD {
			expected.extend(LLD_OFF);
		}
		assert_eq!(actual, expected, "host_cargo={host_cargo}");
	}
}

// Whether a compilation that names no target is for x86_64 GNU/Linux.
const SELF_CONTAINED_LLD: bool = cfg!(all(
	target_arch = "x86_64",
	target_os = "linux",
	target_env = "gnu"
));

// The arguments that turn off the self-contained lld.
const LLD_OFF: [&str; 2] = ["-C", "linker-features=-lld"];

#[test]
fn host_builds_turn_off_the_self_contained_lld_only_for_x86_64_gnu_linux() {
	let args = |args: &[&str]| args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
	assert_eq!(
		disables_self_contained_lld(&args(&["--crate-name", "probe"])),
		SELF_CONTAINED_LLD,
	);
	for target in [
		&["--target", "x86_64-unknown-linux-gnu"][..],
		&["--target=x86_64-unknown-linux-gnu"],
	] {
		assert!(disables_self_contained_lld(&args(target)), "{target:?}");
	}
	for target in [
		&["--target", "aarch64-unknown-linux-gnu"][..],
		&["--target=x86_64-unknown-linux-musl"],
		&["--target", "aarch64-apple-darwin"],
	] {
		assert!(!disables_self_contained_lld(&args(target)), "{target:?}");
	}
	for chosen in [
		&["-C", "linker-features=+lld"][..],
		&["-Clinker-features=-lld"],
		&["--codegen", "linker_features=-lld"],
		&["--codegen=linker-features=+lld"],
	] {
		let mut chosen = args(chosen);
		chosen.extend(args(&["--target", "x86_64-unknown-linux-gnu"]));
		assert!(!disables_self_contained_lld(&chosen), "{chosen:?}");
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
fn reported_metadata_stays_in_place_only_if_the_output_holds_the_same_metadata() {
	let reported = tg::Artifact::from(tg::File::with_contents("reported"));
	let other = tg::Artifact::from(tg::File::with_contents("other"));
	let library = tg::Artifact::from(tg::File::with_contents("library"));
	let entries = |metadata: Option<&tg::Artifact>| {
		let mut entries = BTreeMap::from([("liba-1.rlib".to_owned(), library.clone())]);
		if let Some(metadata) = metadata {
			entries.insert("liba-1.rmeta".to_owned(), metadata.clone());
		}
		entries
	};
	for (metadata, same, names) in [
		(Some(&reported), true, &["liba-1.rlib"][..]),
		(Some(&other), false, &["liba-1.rlib", "liba-1.rmeta"]),
		(None, true, &["liba-1.rlib"]),
	] {
		let mut entries = entries(metadata);
		assert_eq!(
			remove_reported_metadata(&mut entries, "liba-1.rmeta", &reported),
			same,
		);
		assert_eq!(entries.into_keys().collect::<Vec<_>>(), names);
	}
}

// Get the arg of a sandboxed compilation, as the proxy spawns it.
fn compilation_arg() -> tg::process::Arg {
	let toolchain: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let source: tg::Artifact = tg::Directory::with_entries(BTreeMap::from([(
		"lib.rs".to_owned(),
		tg::File::with_contents("pub fn f() {}").into(),
	)]))
	.into();
	let rustc = tg::Template::with_components([
		tg::template::Component::Artifact(toolchain),
		tg::template::Component::String("/bin/rustc".to_owned()),
	]);
	let lib = tg::Template::with_components([
		tg::template::Component::Artifact(source.clone()),
		tg::template::Component::String("/lib.rs".to_owned()),
	]);
	let manifest_dir = tg::Template::with_components([tg::template::Component::Artifact(source)]);
	let driver = tg::File::with_contents("driver");
	tg::process::Arg {
		args: vec![
			rustc.into(),
			"--crate-name".to_owned().into(),
			"foo".to_owned().into(),
			lib.into(),
		],
		env: tg::value::Map::from([
			("CARGO_MANIFEST_DIR".to_owned(), manifest_dir.into()),
			("CARGO_PKG_NAME".to_owned(), "foo".to_owned().into()),
		]),
		executable: Some(driver.into()),
		host: Some("x86_64-linux".to_owned()),
		sandbox: Some(tg::process::SandboxArg::Bool(true)),
		stderr: tg::process::Stdio::Log,
		stdin: tg::process::Stdio::Null,
		stdout: tg::process::Stdio::Log,
		..Default::default()
	}
}

#[test]
fn a_compilation_has_the_id_of_its_command() {
	let arg = compilation_arg();
	let command = tg::Command::builder()
		.args(arg.args.iter().cloned().map(tg::command::Value::String))
		.env(
			arg.env
				.iter()
				.map(|(name, value)| (name.clone(), tg::command::Value::String(value.clone()))),
		)
		.executable(arg.executable.clone().unwrap())
		.host(arg.host.clone().unwrap())
		.build()
		.unwrap();
	assert_eq!(command_id(&arg).unwrap().unwrap(), command.id());
}

#[test]
fn a_process_whose_command_the_client_builds_otherwise_has_no_command_id() {
	let mut arg = compilation_arg();
	arg.cwd = Some("/work".into());
	assert!(command_id(&arg).unwrap().is_none());
	let mut arg = compilation_arg();
	arg.sandbox = None;
	assert!(command_id(&arg).unwrap().is_none());
}
