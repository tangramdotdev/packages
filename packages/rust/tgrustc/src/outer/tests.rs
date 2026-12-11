use {
	super::{
		DepfilePaths, Outputs, build_spawn_args, checkin_output, crate_name,
		disables_self_contained_lld, escape_depfile_env_value, host_codegen_option,
		is_extern_sibling, remove_denied_strings, remove_reported_metadata,
		retain_search_path_entries, rewrite_depfile_contents, rewrite_depfile_paths,
		rewrite_dir_references, unescape_depfile_env_value,
	},
	crate::{record, source::Origin},
	std::{
		collections::BTreeMap,
		path::{Path, PathBuf},
		sync::Mutex,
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

// The calls that a check-in of an output makes.
#[derive(Debug, Default, PartialEq)]
struct Calls {
	attaches: usize,
	checkins: usize,
	creates: usize,
	stored: usize,
	stores: usize,
}

// A client for the check-in of an output, which counts its calls.
struct Fake {
	// The artifact that attaching the source to the checked-in file returns.
	attached: tg::Artifact,

	calls: Mutex<Calls>,

	// The ID of the source that the client creates again.
	created: tg::artifact::Id,

	// The artifact of the first check-in, which fails if there is none.
	first: Option<tg::Artifact>,

	// The artifact of each later check-in, which fails if there is none.
	later: Option<tg::Artifact>,

	// Whether the server stores the source.
	stored: bool,
}

impl Fake {
	fn new() -> Self {
		Self {
			attached: file("attached"),
			calls: Mutex::new(Calls::default()),
			created: source_id("mid"),
			first: None,
			later: None,
			stored: false,
		}
	}

	fn calls(&self) -> (usize, usize, usize, usize, usize) {
		let calls = self.calls.lock().unwrap();
		(
			calls.checkins,
			calls.stored,
			calls.creates,
			calls.attaches,
			calls.stores,
		)
	}
}

#[allow(clippy::unused_async_trait_impl, reason = "the fake answers at once")]
impl Outputs for Fake {
	async fn attach(&self, _: &tg::Artifact, _: &tg::artifact::Id) -> tg::Result<tg::Artifact> {
		self.calls.lock().unwrap().attaches += 1;
		Ok(self.attached.clone())
	}

	async fn checkin(&self, _: &Path) -> tg::Result<tg::Artifact> {
		let mut calls = self.calls.lock().unwrap();
		calls.checkins += 1;
		let artifact = if calls.checkins == 1 {
			self.first.clone()
		} else {
			self.later.clone()
		};
		artifact.ok_or_else(|| tg::error!("failed to get the object"))
	}

	async fn create(&self, _: &Origin) -> tg::Result<tg::artifact::Id> {
		self.calls.lock().unwrap().creates += 1;
		Ok(self.created.clone())
	}

	async fn is_stored(&self, _: &Path, _: &tg::artifact::Id) -> tg::Result<bool> {
		self.calls.lock().unwrap().stored += 1;
		Ok(self.stored)
	}

	async fn store(&self, _: &tg::Artifact) -> tg::Result<()> {
		self.calls.lock().unwrap().stores += 1;
		Ok(())
	}
}

fn file(contents: &str) -> tg::Artifact {
	tg::File::with_contents(contents).into()
}

fn source_id(contents: &str) -> tg::artifact::Id {
	let file = file(contents);
	tg::Directory::with_entries(BTreeMap::from([("lib.rs".to_owned(), file)]))
		.id()
		.into()
}

// Write an output in a directory with a record of an artifact and of the source of the output's crate, whose package has the crate's name with dashes in place of underscores, and whose directory exists unless the output's source is gone.
fn output(directory: &Path, name: &str, recorded: &tg::Artifact, exists: bool) -> PathBuf {
	let path = directory.join(name);
	std::fs::write(&path, "contents").unwrap();
	let crate_directory = directory.join("mid");
	if exists {
		std::fs::create_dir(&crate_directory).unwrap();
	}
	let source = record::Source {
		id: source_id("mid"),
		origin: Origin {
			crate_directory,
			out_dir: None,
			source_directory: Some(directory.to_owned()),
		},
		package: Some(crate_name(name).replace('_', "-")),
	};
	record::write(&path, recorded, Some(&source)).unwrap();
	path
}

#[tokio::test]
async fn a_native_library_keeps_the_error_of_its_check_in() {
	let temp = tempfile::tempdir().unwrap();
	let path = output(temp.path(), "libnative.so", &file("contents"), true);
	let client = Fake {
		later: Some(file("contents")),
		..Fake::new()
	};
	let error = checkin_output(&path, &client).await.unwrap_err();
	assert!(
		error
			.trace()
			.to_string()
			.contains("failed to get the object")
	);
	assert_eq!(client.calls(), (1, 0, 0, 0, 0));
}

#[tokio::test]
async fn a_library_with_another_missing_dependency_keeps_the_error_of_its_check_in() {
	let temp = tempfile::tempdir().unwrap();
	let path = output(temp.path(), "libmid-abc.rlib", &file("contents"), true);
	let client = Fake {
		stored: true,
		..Fake::new()
	};
	let error = checkin_output(&path, &client).await.unwrap_err();
	assert!(
		error
			.trace()
			.to_string()
			.contains("failed to get the object")
	);
	assert_eq!(client.calls(), (2, 1, 0, 0, 0));
}

#[tokio::test]
async fn a_source_that_a_concurrent_check_in_created_again_is_used() {
	let temp = tempfile::tempdir().unwrap();
	let recorded = file("contents");
	let path = output(temp.path(), "libmid-abc.rmeta", &recorded, true);
	let client = Fake {
		later: Some(recorded.clone()),
		stored: true,
		..Fake::new()
	};
	let artifact = checkin_output(&path, &client).await.unwrap();
	assert_eq!(artifact.id(), recorded.id());
	assert_eq!(client.calls(), (2, 1, 0, 0, 0));
}

#[tokio::test]
async fn a_source_that_the_server_does_not_store_is_created_again() {
	let temp = tempfile::tempdir().unwrap();
	let recorded = file("contents");
	let path = output(temp.path(), "libmid-abc.rmeta", &recorded, true);
	let client = Fake {
		later: Some(recorded.clone()),
		..Fake::new()
	};
	let artifact = checkin_output(&path, &client).await.unwrap();
	assert_eq!(artifact.id(), recorded.id());
	assert_eq!(client.calls(), (2, 1, 1, 0, 0));
}

#[tokio::test]
async fn a_changed_source_tells_how_to_compile_the_crate_again() {
	let temp = tempfile::tempdir().unwrap();
	let path = output(temp.path(), "libcfg_if-abc.rmeta", &file("contents"), true);
	let client = Fake {
		created: source_id("changed"),
		later: Some(file("contents")),
		..Fake::new()
	};
	let error = checkin_output(&path, &client)
		.await
		.unwrap_err()
		.trace()
		.to_string();
	assert!(error.contains("the source of the crate cfg-if has changed"));
	assert!(error.contains("`cargo clean -p cfg-if`"));
	assert!(error.contains("failed to get the object"));
	assert_eq!(client.calls(), (1, 1, 1, 0, 0));
}

#[tokio::test]
async fn a_source_that_is_gone_tells_how_to_compile_the_crate_again() {
	let temp = tempfile::tempdir().unwrap();
	let path = output(temp.path(), "libmid-abc.rmeta", &file("contents"), false);
	let client = Fake {
		later: Some(file("contents")),
		..Fake::new()
	};
	let error = checkin_output(&path, &client)
		.await
		.unwrap_err()
		.trace()
		.to_string();
	assert!(error.contains("the source of the crate mid is gone"));
	assert!(error.contains("`cargo clean -p mid`"));
	assert_eq!(client.calls(), (1, 1, 0, 0, 0));
}

#[tokio::test]
async fn a_library_whose_record_names_no_source_names_its_crate() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libcfg_if-abc.rlib");
	std::fs::write(&path, "contents").unwrap();
	let client = Fake {
		later: Some(file("contents")),
		..Fake::new()
	};
	let error = checkin_output(&path, &client)
		.await
		.unwrap_err()
		.trace()
		.to_string();
	assert!(error.contains("an output of the crate cfg_if, whose record does not name its source"));
	assert!(error.contains("failed to get the object"));
	assert_eq!(client.calls(), (1, 0, 0, 0, 0));
}

#[tokio::test]
async fn an_output_whose_check_in_matches_its_record_is_its_artifact() {
	let temp = tempfile::tempdir().unwrap();
	let recorded = file("contents");
	let path = output(temp.path(), "libmid-abc.rmeta", &recorded, true);
	let client = Fake {
		first: Some(recorded.clone()),
		..Fake::new()
	};
	let artifact = checkin_output(&path, &client).await.unwrap();
	assert_eq!(artifact.id(), recorded.id());
	assert_eq!(client.calls(), (1, 0, 0, 0, 0));
}

#[tokio::test]
async fn a_copy_without_its_source_is_the_recorded_artifact() {
	let temp = tempfile::tempdir().unwrap();
	let client = Fake {
		first: Some(file("contents")),
		stored: true,
		..Fake::new()
	};
	let path = output(temp.path(), "libmid-abc.rmeta", &client.attached, true);
	let artifact = checkin_output(&path, &client).await.unwrap();
	assert_eq!(artifact.id(), client.attached.id());
	assert_eq!(client.calls(), (1, 1, 0, 1, 1));
}

#[tokio::test]
async fn a_copy_whose_source_has_changed_tells_how_to_compile_the_crate_again() {
	let temp = tempfile::tempdir().unwrap();
	let client = Fake {
		created: source_id("changed"),
		first: Some(file("contents")),
		..Fake::new()
	};
	let path = output(temp.path(), "libmid-abc.rmeta", &client.attached, true);
	let error = checkin_output(&path, &client)
		.await
		.unwrap_err()
		.trace()
		.to_string();
	assert!(error.contains("the source of the crate mid has changed"));
	assert!(error.contains("checked in without the source that its record names"));
	assert_eq!(client.calls(), (1, 1, 1, 1, 0));
}

#[tokio::test]
async fn an_output_that_cargo_wrote_again_ignores_its_record() {
	let temp = tempfile::tempdir().unwrap();
	let client = Fake {
		first: Some(file("other contents")),
		..Fake::new()
	};
	let path = output(temp.path(), "libmid-abc.rmeta", &client.attached, true);
	std::fs::write(&path, "other contents").unwrap();
	let artifact = checkin_output(&path, &client).await.unwrap();
	assert_eq!(artifact.id(), file("other contents").id());
	assert_eq!(client.calls(), (1, 0, 0, 0, 0));
}

#[tokio::test]
async fn an_output_of_the_same_size_that_cargo_wrote_again_ignores_its_record() {
	let temp = tempfile::tempdir().unwrap();
	let client = Fake {
		first: Some(file("CONTENTS")),
		..Fake::new()
	};
	let path = output(temp.path(), "libmid-abc.rmeta", &file("contents"), true);
	std::fs::write(&path, "CONTENTS").unwrap();
	let artifact = checkin_output(&path, &client).await.unwrap();
	assert_eq!(artifact.id(), file("CONTENTS").id());
	assert_eq!(client.calls(), (1, 0, 0, 1, 0));
}

#[test]
fn a_crate_name_is_the_name_of_its_outputs_without_the_hash() {
	assert_eq!(crate_name("libmid-171706816f603e9c.rmeta"), "mid");
	assert_eq!(crate_name("libcfg_if-8f1ab183420e8f88.rlib"), "cfg_if");
	assert_eq!(crate_name("libapp.rlib"), "app");
}
