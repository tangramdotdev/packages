use {
	super::{
		DepInfo, Origin, build_script_files, dep_info, dep_info_args, external_files, file_path,
		included_paths, normalize, parse_dep_info, place, relative_path,
	},
	crate::args::Args,
	std::path::{Path, PathBuf},
	tangram_client::prelude::*,
};

#[test]
fn included_paths_finds_literal_paths() {
	let text = r##"
		const A: &str = include_str!("a.txt");
		const B: &[u8] = include_bytes! ( "../b.bin" );
		include!(concat!(env!("OUT_DIR"), "/generated.rs"));
		const C: &str = include_str!(
			"../../c.json"
		);
		const D: &str = include_str!(r#"d "quoted".txt"#);
		const E: &str = include_str!("e\\escaped.txt");
		my_include_str!("ignored.txt");
	"##;
	let paths = included_paths(text);
	assert_eq!(
		paths,
		vec![
			"../b.bin".to_owned(),
			"a.txt".to_owned(),
			"../../c.json".to_owned(),
			"d \"quoted\".txt".to_owned(),
		],
	);
}

#[test]
fn normalize_resolves_parent_components() {
	let path = normalize(Path::new("/w/packages/app/src/./../../../shared/data.txt"));
	assert_eq!(path, PathBuf::from("/w/shared/data.txt"));
}

#[test]
fn external_files_follows_includes_out_of_the_crate() {
	// Create a Cargo source with a crate that includes a file from a sibling directory through an included Rust file, and a file of its own.
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path().canonicalize().unwrap();
	let app = root.join("packages/app");
	std::fs::create_dir_all(app.join("src")).unwrap();
	std::fs::create_dir_all(root.join("shared")).unwrap();
	std::fs::write(
		app.join("src/main.rs"),
		"include!(\"../../../shared/messages.rs\");\nconst OWN: &str = include_str!(\"own.txt\");\nconst MISSING: &str = include_str!(\"../../../shared/missing.txt\");\n",
	)
	.unwrap();
	std::fs::write(app.join("src/own.txt"), "own").unwrap();
	std::fs::write(
		root.join("shared/messages.rs"),
		"const MESSAGE: &str = include_str!(\"message.txt\");\n",
	)
	.unwrap();
	std::fs::write(root.join("shared/message.txt"), "hello").unwrap();
	std::fs::write(root.join("outside.txt"), "outside").unwrap();

	// Find the files outside of the crate.
	let files = external_files(&app, &root).unwrap();
	let expected = [
		root.join("shared/message.txt"),
		root.join("shared/messages.rs"),
	];
	assert_eq!(files.into_iter().collect::<Vec<_>>(), expected);

	// A crate at the root of the Cargo source has nothing outside of it to include.
	assert!(external_files(&root, &root).unwrap().is_empty());
}

#[test]
fn external_files_skips_only_the_target_directory_of_the_crate() {
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path().canonicalize().unwrap();
	let app = root.join("app");
	for (directory, name) in [("src/target", "module.txt"), ("target/src", "output.txt")] {
		std::fs::create_dir_all(app.join(directory)).unwrap();
		let contents = format!("include_str!(\"../../../{name}\");\n");
		std::fs::write(app.join(directory).join("mod.rs"), contents).unwrap();
		std::fs::write(root.join(name), "contents").unwrap();
	}
	let files = external_files(&app, &root).unwrap();
	assert_eq!(
		files.into_iter().collect::<Vec<_>>(),
		[root.join("module.txt")]
	);
}

#[test]
fn relative_path_climbs_to_the_common_ancestor() {
	let path = relative_path(
		Path::new("/opt/tangram/store/source/packages/python"),
		Path::new("/opt/tangram/tmp/sandbox/output/out"),
	);
	assert_eq!(path, PathBuf::from("../../../../tmp/sandbox/output/out"));
	let path = relative_path(Path::new("packages/python"), Path::new(".tgrustc-out-dir"));
	assert_eq!(path, PathBuf::from("../../.tgrustc-out-dir"));
}

#[test]
fn file_path_is_relative_to_the_source() {
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path().join("source");
	std::fs::create_dir_all(root.join("app/nested")).unwrap();
	std::fs::write(root.join("app/a.txt"), "a").unwrap();
	std::fs::write(temp.path().join("outside.txt"), "outside").unwrap();
	std::os::unix::fs::symlink("a.txt", root.join("app/link.txt")).unwrap();
	std::os::unix::fs::symlink("missing.txt", root.join("app/broken.txt")).unwrap();
	for (path, expected) in [
		("app/a.txt", Some("app/a.txt")),
		("app/link.txt", Some("app/link.txt")),
		("app/nested/../a.txt", Some("app/a.txt")),
		("app", None),
		("app/broken.txt", None),
		("app/missing.txt", None),
		("../outside.txt", None),
	] {
		assert_eq!(
			file_path(&root.join(path), &root).as_deref(),
			expected.map(Path::new),
			"{path}",
		);
	}
	assert_eq!(file_path(Path::new("app/a.txt"), &root), None);
}

#[test]
fn placed_files_with_the_same_contents_are_distinct() {
	let file = || tg::File::with_contents("contents").into();
	let id = |path: &str| place(Path::new(path), file()).unwrap().id();
	assert_eq!(id("shared/a.txt"), id("shared/a.txt"));
	assert_ne!(id("shared/a.txt"), id("shared/b.txt"));
	assert_ne!(id("shared/a.txt"), id("other/a.txt"));
}

#[test]
fn parse_dep_info_reads_files_and_variables() {
	let text = "/tmp/out/dep-info.d: app/build.rs app/build/gen.rs app/build/data\\ dir.txt /registry/sys-1.0/build.rs\n\napp/build.rs:\napp/build/gen.rs:\napp/build/data\\ dir.txt:\n/registry/sys-1.0/build.rs:\n\n# env-dep:CARGO_PKG_NAME=app\n# env-dep:ESCAPED\\\\NAME=a\\nb\\rc\n# env-dep:PATTERN=a=b\\\\c\n# env-dep:UNSET\\\\NAME\n";
	let expected = DepInfo {
		env: vec![
			("CARGO_PKG_NAME".to_owned(), Some("app".to_owned())),
			("ESCAPED\\NAME".to_owned(), Some("a\nb\rc".to_owned())),
			("PATTERN".to_owned(), Some("a=b\\c".to_owned())),
			("UNSET\\NAME".to_owned(), None),
		],
		files: vec![
			PathBuf::from("app/build.rs"),
			PathBuf::from("app/build/gen.rs"),
			PathBuf::from("app/build/data dir.txt"),
			PathBuf::from("/registry/sys-1.0/build.rs"),
		],
	};
	assert_eq!(parse_dep_info(text), Some(expected));
}

#[test]
fn parse_dep_info_rejects_an_empty_or_malformed_file() {
	for text in [
		"",
		"\n\n",
		"# env-dep:NAME=value\n",
		"app/build.rs\n",
		"/tmp/out/dep-info.d: \n# env-dep:NAME=a\\tb\n",
		"/tmp/out/dep-info.d: \n# env-dep:NAME\\\n",
	] {
		assert_eq!(parse_dep_info(text), None, "{text:?}");
	}
	let expected = DepInfo {
		env: Vec::new(),
		files: Vec::new(),
	};
	assert_eq!(parse_dep_info("/tmp/out/dep-info.d: \n"), Some(expected));
}

#[test]
fn dep_info_args_emit_only_dep_info() {
	let passthrough = [
		"--crate-name",
		"build_script_build",
		"--edition=2021",
		"build.rs",
		"--error-format=json",
		"--json=diagnostic-rendered-ansi,artifacts,future-incompat,unused-externs-silent",
		"--crate-type",
		"bin",
		"--emit=dep-info,link",
		"-C",
		"embed-bitcode=no",
		"-C",
		"metadata=8ef8468a774d14d7",
		"-C",
		"incremental=/target/debug/incremental",
		"-Cincremental=/target/debug/incremental",
		"--emit",
		"link",
		"-o",
		"/target/debug/build_script_build",
		"-L",
		"dependency=/target/debug/deps",
		"--extern",
		"cc=/target/debug/deps/libcc-75403ba7f0255bc0.rlib",
		"--force-warn=unused_crate_dependencies",
	]
	.map(ToOwned::to_owned);
	let expected = [
		"--crate-name",
		"build_script_build",
		"--edition=2021",
		"build.rs",
		"--crate-type",
		"bin",
		"-C",
		"embed-bitcode=no",
		"-C",
		"metadata=8ef8468a774d14d7",
		"-L",
		"dependency=/target/debug/deps",
		"--extern",
		"cc=/target/debug/deps/libcc-75403ba7f0255bc0.rlib",
		"--force-warn=unused_crate_dependencies",
		"--emit=dep-info=/tmp/out/dep-info.d",
	]
	.map(ToOwned::to_owned);
	let path = Path::new("/tmp/out/dep-info.d");
	assert_eq!(
		dep_info_args(&passthrough, path).as_deref(),
		Some(expected.as_slice())
	);

	// An argument file cannot be rewritten.
	let passthrough = ["build.rs".to_owned(), "@/tmp/arguments".to_owned()];
	assert_eq!(dep_info_args(&passthrough, path), None);
}

#[test]
fn build_script_files_are_relative_to_the_crate() {
	// Create a workspace whose root package has a build script that reads a module, a file with a space in its name, and a file through a symbolic link.
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path().canonicalize().unwrap();
	std::fs::create_dir_all(root.join("build")).unwrap();
	std::fs::create_dir_all(root.join("src")).unwrap();
	std::fs::write(root.join("build.rs"), "fn main() {}").unwrap();
	std::fs::write(root.join("build/gen.rs"), "").unwrap();
	std::fs::write(root.join("build/data dir.txt"), "data").unwrap();
	std::fs::write(root.join("src/target.txt"), "target").unwrap();
	std::os::unix::fs::symlink("../src/target.txt", root.join("build/link.txt")).unwrap();
	let dep_info = DepInfo {
		env: vec![
			("CARGO_PKG_NAME".to_owned(), Some("app".to_owned())),
			("UNSET".to_owned(), None),
		],
		files: vec![
			PathBuf::from("build.rs"),
			root.join("build/gen.rs"),
			PathBuf::from("build/data dir.txt"),
			PathBuf::from("build/link.txt"),
		],
	};
	let files = build_script_files(&dep_info, &root, &root).unwrap();
	let expected = [
		("build/data dir.txt", "build/data dir.txt"),
		("build/gen.rs", "build/gen.rs"),
		("build/link.txt", "src/target.txt"),
		("build.rs", "build.rs"),
	]
	.map(|(path, file)| (PathBuf::from(path), root.join(file)));
	assert_eq!(files.into_iter().collect::<Vec<_>>(), expected);

	// A member's paths are relative to the workspace's directory.
	let member = root.join("packages/member");
	std::fs::create_dir_all(&member).unwrap();
	std::fs::write(member.join("build.rs"), "fn main() {}").unwrap();
	let dep_info = DepInfo {
		env: Vec::new(),
		files: vec![PathBuf::from("packages/member/build.rs")],
	};
	let files = build_script_files(&dep_info, &member, &root).unwrap();
	assert_eq!(
		files.into_iter().collect::<Vec<_>>(),
		[(PathBuf::from("build.rs"), member.join("build.rs"))]
	);
}

#[test]
fn build_script_files_fall_back_to_the_crate_directory() {
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path().canonicalize().unwrap();
	let app = root.join("app");
	std::fs::create_dir_all(app.join("build")).unwrap();
	std::fs::write(app.join("build.rs"), "fn main() {}").unwrap();
	std::fs::write(root.join("shared.rs"), "").unwrap();
	let file = |path: &str| DepInfo {
		env: Vec::new(),
		files: vec![PathBuf::from("build.rs"), PathBuf::from(path)],
	};
	let variable = |name: &str, value: Option<String>| DepInfo {
		env: vec![(name.to_owned(), value)],
		files: vec![PathBuf::from("build.rs")],
	};
	let empty = DepInfo {
		env: Vec::new(),
		files: Vec::new(),
	};
	let outside = root.join("shared.rs").display().to_string();
	let cases = [
		("an empty list of files", empty),
		("an absolute path outside of the crate", file(&outside)),
		("a relative path outside of the crate", file("../shared.rs")),
		("a parent component", file("build/../build.rs")),
		("a missing file", file("missing.rs")),
		("a directory", file("build")),
		(
			"the manifest directory",
			variable("CARGO_MANIFEST_DIR", None),
		),
		(
			"the manifest path",
			variable(
				"CARGO_MANIFEST_PATH",
				Some("/elsewhere/Cargo.toml".to_owned()),
			),
		),
		(
			"a variable that names the crate",
			variable("PWD", Some(app.display().to_string())),
		),
	];
	for (name, dep_info) in cases {
		assert_eq!(build_script_files(&dep_info, &app, &app), None, "{name}");
	}
}

#[test]
fn dep_info_runs_rustc_on_a_build_script() {
	if which::which("rustc").is_err() {
		return;
	}

	// Create a crate whose build script reads a module and a file with a space in its name, beside a file that it does not read.
	let temp = tempfile::tempdir().unwrap();
	let root = temp.path().canonicalize().unwrap();
	let app = root.join("app");
	std::fs::create_dir_all(app.join("build")).unwrap();
	std::fs::create_dir_all(app.join("src")).unwrap();
	std::fs::write(
		app.join("build.rs"),
		"#[path = \"build/gen.rs\"]\nmod generator;\nconst DATA: &str = include_str!(\"build/data dir.txt\");\nfn main() {\n\tlet _ = option_env!(\"TGRUSTC_TEST_UNSET_VARIABLE\");\n\tprintln!(\"{}{}\", generator::suffix(), DATA);\n}\n",
	)
	.unwrap();
	std::fs::write(
		app.join("build/gen.rs"),
		"pub fn suffix() -> &'static str {\n\t\"!\"\n}\n",
	)
	.unwrap();
	std::fs::write(app.join("build/data dir.txt"), "data").unwrap();
	std::fs::write(app.join("src/main.rs"), "fn main() {}\n").unwrap();
	let entries = || {
		let mut entries = walk(&root);
		entries.sort();
		entries
	};
	let before = entries();

	// Write the dependency information with the arguments that Cargo passes, from the workspace's directory.
	let incremental = root.join("target/debug/incremental");
	let args = |path: &str| Args {
		crate_name: Some("build_script_build".to_owned()),
		extra_filename: None,
		out_dir: None,
		passthrough: [
			"--crate-name",
			"build_script_build",
			"--edition=2021",
			path,
			"--error-format=json",
			"--json=diagnostic-rendered-ansi,artifacts,future-incompat,unused-externs-silent",
			"--crate-type",
			"bin",
			"--emit=dep-info,link",
			"-C",
			"embed-bitcode=no",
			"-C",
			&format!("incremental={}", incremental.display()),
		]
		.map(ToOwned::to_owned)
		.to_vec(),
		rustc: "rustc".to_owned(),
	};
	let runtime = crate::runtime().unwrap();
	let output = runtime
		.block_on(dep_info(&args("app/build.rs"), &root))
		.unwrap();
	assert_eq!(
		output.env,
		[("TGRUSTC_TEST_UNSET_VARIABLE".to_owned(), None)]
	);
	let files = build_script_files(&output, &app, &root).unwrap();
	let expected = ["build/data dir.txt", "build/gen.rs", "build.rs"]
		.map(|path| (PathBuf::from(path), app.join(path)));
	assert_eq!(files.into_iter().collect::<Vec<_>>(), expected);

	// The compilation writes nothing beside the dependency information, which is in a temporary directory.
	assert_eq!(entries(), before);

	// A compilation that fails gives no dependency information.
	std::fs::write(app.join("broken.rs"), "mod missing;\nfn main() {}\n").unwrap();
	assert_eq!(
		runtime.block_on(dep_info(&args("app/broken.rs"), &root)),
		None
	);
}

// List the paths in a directory recursively.
fn walk(directory: &Path) -> Vec<PathBuf> {
	let mut paths = Vec::new();
	for entry in std::fs::read_dir(directory).unwrap() {
		let path = entry.unwrap().path();
		if path.is_dir() {
			paths.extend(walk(&path));
		}
		paths.push(path);
	}
	paths
}

#[test]
fn an_origin_exists_while_its_directories_do() {
	let temp = tempfile::tempdir().unwrap();
	let crate_directory = temp.path().join("foo");
	let out_dir = temp.path().join("target/debug/build/foo-abc/out");
	std::fs::create_dir_all(&crate_directory).unwrap();
	let mut origin = Origin {
		crate_directory: crate_directory.clone(),
		out_dir: None,
		source_directory: Some(temp.path().join("gone")),
	};
	assert!(origin.exists());
	origin.out_dir = Some(out_dir.clone());
	assert!(!origin.exists());
	std::fs::create_dir_all(&out_dir).unwrap();
	assert!(origin.exists());
	std::fs::remove_dir_all(&crate_directory).unwrap();
	assert!(!origin.exists());
}
