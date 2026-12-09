use {
	super::{replace_rerun_paths, substitutions, workspace_subpath},
	std::path::{Path, PathBuf},
};

#[test]
fn rerun_paths_name_the_source() {
	let stdout = "cargo:rerun-if-changed=/store/source/app/../shared\ncargo::rerun-if-changed=/store/source/app\ncargo:rerun-if-changed=build.rs\ncargo:rustc-link-search=/store/source/app/lib\ncargo:rerun-if-env-changed=VARIABLE";
	assert_eq!(
		replace_rerun_paths(stdout, "/store/source"),
		"cargo:rerun-if-changed=@@TGRUSTC_SOURCE@@/app/../shared\ncargo::rerun-if-changed=@@TGRUSTC_SOURCE@@/app\ncargo:rerun-if-changed=build.rs\ncargo:rustc-link-search=/store/source/app/lib\ncargo:rerun-if-env-changed=VARIABLE",
	);
}

#[test]
fn logs_name_the_files_of_the_source_and_the_store_by_their_host_paths() {
	let files = [(
		"dir_0/shared/read.txt".to_owned(),
		PathBuf::from("/work/shared/read.txt"),
	)];
	let stdout = "cargo:rerun-if-changed=/Users/user/.tangram/store/dir_0/shared/read.txt\ncargo:rustc-link-search=native=/Users/user/.tangram/store/dir_1/lib\ncargo:rerun-if-changed=@@TGRUSTC_SOURCE@@/app/build.rs\ncargo:rustc-env=GENERATED=@@TGRUSTC_RELATIVE_OUT_DIR@@/generated.rs\n";
	for store in ["/Users/user/.tangram/store", "/host/store"] {
		let substitutions = substitutions(
			"/work/app",
			"/work/target/out",
			Path::new("/work"),
			Path::new("/Users/user/.tangram/store"),
			Path::new(store),
			&files,
		);
		let stdout = substitutions
			.iter()
			.fold(stdout.to_owned(), |stdout, (from, to)| {
				stdout.replace(from, to)
			});
		assert_eq!(
			stdout,
			format!(
				"cargo:rerun-if-changed=/work/shared/read.txt\ncargo:rustc-link-search=native={store}/dir_1/lib\ncargo:rerun-if-changed=/work/app/build.rs\ncargo:rustc-env=GENERATED=../target/out/generated.rs\n"
			),
		);
	}
}

// An artifact in the store at `/opt/tangram`, which the proxy always recognizes.
const ARTIFACT: &str =
	"/opt/tangram/store/dir_010000000000000000000000000000000000000000000000000000";

#[test]
fn a_crate_in_the_source_is_in_the_workspace() {
	let source = Path::new("/project");
	assert_eq!(
		workspace_subpath(Path::new("/project/packages/app"), source).unwrap(),
		Some(Path::new("packages/app"))
	);
	assert_eq!(workspace_subpath(source, source).unwrap(), None);
	assert_eq!(
		workspace_subpath(Path::new("/registry/app"), source).unwrap(),
		None
	);
}

#[test]
fn a_crate_in_a_source_in_a_store_is_in_the_workspace() {
	let source = PathBuf::from(ARTIFACT);
	let manifest = source.join("packages/app");
	assert_eq!(
		workspace_subpath(&manifest, &source).unwrap(),
		Some(Path::new("packages/app"))
	);
	let vendored = Path::new(
		"/opt/tangram/store/dir_011111111111111111111111111111111111111111111111111111/app",
	);
	assert_eq!(workspace_subpath(vendored, &source).unwrap(), None);
}

#[test]
fn a_crate_in_a_store_in_the_source_is_not_in_the_workspace() {
	let source = Path::new("/opt");
	let manifest = Path::new(ARTIFACT).join("app");
	assert_eq!(workspace_subpath(&manifest, source).unwrap(), None);
}
