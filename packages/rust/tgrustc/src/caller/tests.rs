use {
	super::{
		LIMIT, build_script_env, config_env_names, digest, exclude, exclude_tracked, needed, parse,
		record, rerun_env_names, rustc_env_names,
	},
	crate::outer::is_denied_host_env,
	std::{
		collections::{BTreeMap, BTreeSet},
		ffi::OsString,
		os::unix::ffi::OsStringExt as _,
	},
	tangram_client::prelude::*,
};

#[test]
fn the_record_holds_a_digest_of_each_value() {
	// Record values that hold a newline, an `=`, and bytes that are not UTF-8, without the variables that the build sets, an enclosing build's record, and a name that the record cannot hold.
	let values = [
		("BYTES", OsString::from_vec(vec![0xff, 0xfe])),
		("BUILD", OsString::from("build")),
		("EMPTY", OsString::new()),
		("EQUALS", OsString::from("a=b")),
		("LINES", OsString::from("first\nsecond")),
		("TGRUSTC_CALLER_ENV", OsString::from("BUILD=blake3:00")),
		("WITH SPACE", OsString::from("value")),
	];
	let variables = values
		.iter()
		.map(|(name, value)| (OsString::from(name), value.clone()));
	let text = record(variables, &BTreeSet::from(["BUILD".to_owned()])).unwrap();
	let parsed = parse(&text).unwrap();
	assert_eq!(
		parsed.keys().collect::<Vec<_>>(),
		["BYTES", "EMPTY", "EQUALS", "LINES"],
	);
	for (name, value) in &values {
		if let Some(recorded) = parsed.get(*name) {
			assert_eq!(*recorded, digest(value), "{name}");
		}
	}

	// The record holds no value.
	assert!(!text.contains("a=b") && !text.contains("first"), "{text}");
	assert_ne!(parsed["EMPTY"], digest(&OsString::from("value")));

	// A record longer than the limit is no record.
	let long =
		(0..LIMIT / 70).map(|index| (OsString::from(format!("VARIABLE_{index}")), OsString::new()));
	assert_eq!(record(long, &BTreeSet::new()), None);
}

#[test]
fn a_record_that_does_not_parse_is_no_record() {
	for text in ["NAME", "NAME=value", "NAME=blake3:zz", "A=blake3:00 B"] {
		assert_eq!(parse(text), None, "{text:?}");
	}
	assert_eq!(parse(""), Some(BTreeMap::new()));
}

#[test]
fn config_env_names_reads_the_configuration_that_cargo_reads() {
	// Write configurations in the directory where Cargo runs, in an ancestor, in a sibling that Cargo does not read, and in Cargo's home directory, and a configuration that does not parse.
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path();
	let write = |path: &str, text: &str| {
		let path = root.join(path);
		std::fs::create_dir_all(path.parent().unwrap()).unwrap();
		std::fs::write(path, text).unwrap();
	};
	write(".cargo/config.toml", "[env]\nANCESTOR = \"value\"\n");
	write(
		"project/.cargo/config",
		"[env]\nFORCED = { value = \"value\", force = true }\n",
	);
	write("project/.cargo/config.toml", "env.DOTTED = \"value\"\n");
	write("sibling/.cargo/config.toml", "[env]\nSIBLING = \"value\"\n");
	write("home/config.toml", "[env]\nHOME_VARIABLE = \"value\"\n");
	write("home/config", "[env\nMALFORMED = \"value\"\n");
	let names = config_env_names(&root.join("project"), Some(&root.join("home")));
	for name in ["ANCESTOR", "DOTTED", "FORCED", "HOME_VARIABLE"] {
		assert!(names.contains(name), "{name} {names:?}");
	}
	for name in ["MALFORMED", "SIBLING"] {
		assert!(!names.contains(name), "{name} {names:?}");
	}
}

#[test]
fn build_script_env_reads_the_build_scripts_output() {
	// Read the output beside `OUT_DIR`.
	let output = "cargo::rustc-env=NEW_SYNTAX=value\ncargo:rustc-env=OLD_SYNTAX=a=b\n";
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("unit/run/stdout");
	std::fs::create_dir_all(path.parent().unwrap()).unwrap();
	std::fs::write(&path, output).unwrap();
	let expected = BTreeSet::from(["NEW_SYNTAX".to_owned(), "OLD_SYNTAX".to_owned()]);
	assert_eq!(build_script_env(&temp.path().join("unit/out")), expected);
	assert!(build_script_env(&temp.path().join("missing/out")).is_empty());

	// Read only the `rustc-env` directives, from lines that Cargo trims.
	let output = b"  cargo::rustc-env=TRIMMED=value \ncargo::rustc-cfg=feature\ncargo:rustc-env=NO_VALUE\ncargo::metadata=rustc-env=METADATA=value\nrustc-env=NO_PREFIX=value\n\xff\n";
	assert_eq!(
		rustc_env_names(output),
		BTreeSet::from(["TRIMMED".to_owned()])
	);
}

#[test]
fn rerun_env_names_reads_the_variables_that_a_build_script_reports() {
	let output = b"cargo::rerun-if-env-changed=NEW_SYNTAX\n  cargo:rerun-if-env-changed=OLD_SYNTAX \ncargo::rerun-if-changed=build.rs\ncargo::rustc-env=SET=value\ncargo::rerun-if-env-changed-not=OTHER\nrerun-if-env-changed=NO_PREFIX\n\xff\n";
	assert_eq!(
		rerun_env_names(output),
		BTreeSet::from(["NEW_SYNTAX".to_owned(), "OLD_SYNTAX".to_owned()])
	);
}

#[test]
fn exclude_tracked_removes_the_tracked_variables() {
	// Track a set variable, an unset one, `PATH`, and variables that the caller's filter always keeps.
	let listed = [
		"MACOSX_DEPLOYMENT_TARGET",
		"PATH",
		"TANGRAM_CLI_COMMIT_HASH",
		"TRACKED",
	];
	let mut env = listed
		.into_iter()
		.chain(["UNTRACKED"])
		.map(|name| (name.to_owned(), "value".to_owned().into()))
		.collect::<tg::value::Map>();
	let tracked = listed
		.into_iter()
		.chain(["UNSET"])
		.map(str::to_owned)
		.collect::<BTreeSet<_>>();
	let excluded = exclude_tracked(&mut env, &tracked);
	assert_eq!(
		excluded.keys().collect::<Vec<_>>(),
		[
			"MACOSX_DEPLOYMENT_TARGET",
			"TANGRAM_CLI_COMMIT_HASH",
			"TRACKED"
		]
	);
	assert_eq!(render(&excluded["TRACKED"]), "value");
	assert_eq!(env.keys().collect::<Vec<_>>(), ["PATH", "UNTRACKED"]);
}

#[test]
fn the_record_never_reaches_a_sandbox() {
	// The proxy and the runner leave every denied variable out of the environments of their sandboxes.
	assert!(is_denied_host_env("TGRUSTC_CALLER_ENV"));
}

#[test]
fn exclude_removes_the_variables_that_keep_the_callers_values() {
	let caller = [
		("BYTES", OsString::from_vec(vec![0xff])),
		("CALLER", OsString::from("value")),
		("CARGO_MANIFEST_DIR", OsString::from("/app")),
		("CARGO_MANIFEST_LINKS", OsString::from("app")),
		("CARGO_PKG_NAME", OsString::from("app")),
		("CARGO_TERM_COLOR", OsString::from("always")),
		("CHANGED", OsString::from("caller")),
		("LIBRARY_PATH", OsString::from("/lib")),
		("MACOSX_DEPLOYMENT_TARGET", OsString::from("14.0")),
		("OUT_DIR", OsString::from("/out")),
		("RUSTC_FORCE_RUSTC_VERSION", OsString::from("forced")),
		("RUST_MIN_STACK", OsString::from("16777216")),
		("SDKROOT", OsString::from("/sdk")),
		("TANGRAM_LINKER_PASSTHROUGH", OsString::from("1")),
	]
	.into_iter()
	.map(|(name, value)| (name.to_owned(), digest(&value)))
	.collect::<BTreeMap<_, _>>();
	let live = BTreeMap::from([
		("BUILD", "build"),
		("BYTES", "\u{fffd}"),
		("CALLER", "value"),
		("CARGO_MANIFEST_DIR", "/app"),
		("CARGO_MANIFEST_LINKS", "app"),
		("CARGO_PKG_NAME", "app"),
		("CARGO_TERM_COLOR", "always"),
		("CHANGED", "cargo"),
		("LIBRARY_PATH", "/lib"),
		("MACOSX_DEPLOYMENT_TARGET", "14.0"),
		("OUT_DIR", "/out"),
		("RUSTC_FORCE_RUSTC_VERSION", "forced"),
		("RUST_MIN_STACK", "16777216"),
		("SDKROOT", "/sdk"),
		("TANGRAM_LINKER_PASSTHROUGH", "1"),
	]);
	let mut env = live
		.iter()
		.map(|(name, value)| ((*name).to_owned(), (*value).to_owned().into()))
		.collect::<tg::value::Map>();
	let current = |name: &str| match name {
		"BYTES" => Some(OsString::from_vec(vec![0xff])),
		_ => live.get(name).map(OsString::from),
	};
	let excluded = exclude(&mut env, &caller, current).unwrap();
	assert_eq!(
		excluded.keys().collect::<Vec<_>>(),
		[
			"BYTES",
			"CALLER",
			"CARGO_MANIFEST_LINKS",
			"CARGO_TERM_COLOR"
		]
	);
	assert_eq!(render(&excluded["CALLER"]), "value");
	assert_eq!(
		env.keys().collect::<Vec<_>>(),
		[
			"BUILD",
			"CARGO_MANIFEST_DIR",
			"CARGO_PKG_NAME",
			"CHANGED",
			"LIBRARY_PATH",
			"MACOSX_DEPLOYMENT_TARGET",
			"OUT_DIR",
			"RUSTC_FORCE_RUSTC_VERSION",
			"RUST_MIN_STACK",
			"SDKROOT",
			"TANGRAM_LINKER_PASSTHROUGH",
		],
	);
}

#[test]
fn exclude_keeps_the_artifact_entries_of_the_path() {
	let sdk: tg::Artifact = tg::Directory::with_entries(BTreeMap::new()).into();
	let tool: tg::Artifact = tg::File::with_contents("tool").into();
	let store = format!("/opt/tangram/store/{}/bin", tool.id());
	let path = tg::Template::with_components([
		tg::template::Component::Artifact(sdk.clone()),
		tg::template::Component::String("/bin:/usr/bin:".to_owned()),
		tg::template::Component::Artifact(tool.clone()),
		tg::template::Component::String(format!("/bin::{store}:/changed")),
	]);
	let mut env = tg::value::Map::from([("PATH".to_owned(), path.into())]);
	let excluded = exclude(&mut env, &BTreeMap::new(), |_| None).unwrap();
	assert_eq!(
		render(&env["PATH"]),
		format!(
			"{sdk}/bin:{tool}/bin:{store}",
			sdk = sdk.id(),
			tool = tool.id()
		),
	);
	assert_eq!(
		render(&excluded["PATH"]),
		format!(
			"{sdk}/bin:/usr/bin:{tool}/bin::{store}:/changed",
			sdk = sdk.id(),
			tool = tool.id(),
		),
	);

	// A `PATH` whose every entry is an artifact stays as it is.
	let path = tg::Template::with_components([
		tg::template::Component::Artifact(sdk.clone()),
		tg::template::Component::String(format!("/bin:{store}")),
	]);
	let mut env = tg::value::Map::from([("PATH".to_owned(), path.into())]);
	let excluded = exclude(&mut env, &BTreeMap::new(), |_| None).unwrap();
	assert!(excluded.is_empty());
	assert_eq!(render(&env["PATH"]), format!("{}/bin:{store}", sdk.id()));
}

#[test]
fn needed_selects_the_variables_that_the_compilation_reads() {
	let excluded = tg::value::Map::from([
		("CALLER".to_owned(), "value".to_owned().into()),
		("PATH".to_owned(), "/usr/bin".to_owned().into()),
		("UNREAD".to_owned(), "value".to_owned().into()),
	]);
	let read = BTreeSet::from(["CALLER".to_owned(), "CARGO_PKG_NAME".to_owned()]);
	let none = Vec::<String>::new();
	let all = ["CALLER", "PATH", "UNREAD"];
	for failed in [false, true] {
		// A compilation that names an excluded variable needs only that variable, whether or not it failed.
		assert_eq!(needed(&excluded, Some(&read), failed), ["CALLER"]);

		// A compilation that wrote no dependency information needs every excluded variable.
		assert_eq!(needed(&excluded, None, failed), all);
		assert_eq!(needed(&tg::value::Map::new(), None, failed), none);
	}

	// A compilation that names no excluded variable needs none, unless it failed.
	assert_eq!(needed(&excluded, Some(&BTreeSet::new()), false), none);
	assert_eq!(needed(&excluded, Some(&BTreeSet::new()), true), all);
}

fn render(value: &tg::Value) -> String {
	match value {
		tg::Value::String(string) => string.clone(),
		tg::Value::Template(template) => template
			.try_render_sync(|component| match component {
				tg::template::Component::Artifact(artifact) => Ok(artifact.id().to_string().into()),
				tg::template::Component::Placeholder(_) | tg::template::Component::Secret(_) => {
					panic!("expected a literal or an artifact")
				},
				tg::template::Component::String(string) => Ok(string.as_str().into()),
			})
			.unwrap(),
		_ => panic!("expected a string or a template"),
	}
}
