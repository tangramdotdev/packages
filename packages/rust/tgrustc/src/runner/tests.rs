use {
	super::{
		output_directory, replace_rerun_paths, shared_libraries, substitutions, target_tmpdir,
	},
	crate::outer::InputPath,
	std::path::{Path, PathBuf},
	tangram_client::prelude::*,
};

#[test]
fn library_directories_only_offer_their_shared_libraries() {
	let directory = tempfile::tempdir().unwrap();
	std::fs::create_dir(directory.path().join("directory.so")).unwrap();
	for name in ["app", "libz.so.1", "liba.so", "liba.rlib", "notes.sound"] {
		std::fs::write(directory.path().join(name), "").unwrap();
	}
	let names = shared_libraries(directory.path()).unwrap();
	assert_eq!(names, ["liba.so", "libz.so.1"]);
}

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
	let artifact = tg::Directory::builder().build().into();
	let files = [InputPath::new(
		&artifact,
		"/work/shared/read.txt",
		"/shared/read.txt",
	)];
	let id = artifact.id();
	let stdout = format!(
		"cargo:rerun-if-changed=/Users/user/.tangram/store/{id}/shared/read.txt\ncargo:rustc-link-search=native=/Users/user/.tangram/store/dir_1/lib\ncargo:rerun-if-changed=@@TGRUSTC_SOURCE@@/app/build.rs\ncargo:rustc-env=GENERATED=@@TGRUSTC_RELATIVE_OUT_DIR@@/generated.rs\n"
	);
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
			.fold(stdout.clone(), |stdout, (from, to)| {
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

#[tokio::test]
async fn exported_paths_only_include_existing_paths_outside_the_store() {
	let directory = tempfile::tempdir().unwrap();
	let path = directory.path().to_owned();
	let path = path.to_str().unwrap();
	let name = "DEP_EXAMPLE_INCLUDE";
	assert!(super::is_exported_path(name, path).await.unwrap());
	assert!(!super::is_exported_path("OTHER", path).await.unwrap());
	assert!(!super::is_exported_path(name, "relative").await.unwrap());
	let store = "/opt/tangram/store/dir_01evzkfjncg1nyrxqyw3esk6mzag5rz6wcpppwdxda150zdts7t7jg";
	assert!(!super::is_exported_path(name, store).await.unwrap());
	directory.close().unwrap();
	assert!(!super::is_exported_path(name, path).await.unwrap());
}

#[test]
fn generated_paths_identify_the_build_script_output_directory() {
	let directory = "/tmp/custom build/target/debug/build/app/0123/out";
	for suffix in ["", "/generated", "/nested/out/file"] {
		assert_eq!(
			output_directory(&format!("{directory}{suffix}")),
			Some(PathBuf::from(directory))
		);
	}
	for path in [
		"relative/build/app/0123/out",
		"/tmp/other/app/0123/out",
		"/tmp/build/app/0123/output/file",
	] {
		assert_eq!(output_directory(path), None);
	}
}

#[test]
fn the_temporary_directory_is_beside_the_profile_directory() {
	for (executable, expected) in [
		(
			"/tmp/target/debug/build/app/01/out/it-01",
			Some("/tmp/target/tmp"),
		),
		(
			"/tmp/target/aarch64-unknown-linux-musl/debug/build/tmp/01/out/it-01",
			Some("/tmp/target/aarch64-unknown-linux-musl/tmp"),
		),
		("/tmp/target/debug/deps/it-01", None),
	] {
		assert_eq!(
			target_tmpdir(Path::new(executable)),
			expected.map(PathBuf::from)
		);
	}
}

#[test]
fn only_declared_artifacts_can_be_used_in_cargo_directives() {
	let id = tg::Directory::builder().build().id();
	let store = Path::new("/custom/mount");
	for key in [
		"cargo:rustc-link-search=native",
		"cargo::rustc-env=LIB",
		"cargo:include",
		"cargo::metadata=include",
	] {
		let text = format!("{key}=/custom/mount/{id}/lib");
		assert!(super::validate_directives(&text, store, &super::BTreeSet::new()).is_err());
		assert!(super::validate_directives(&text, store, &[id.clone().into()].into()).is_ok());
	}
	let text = format!("cargo::warning=/custom/mount/{id}\nlog /custom/mount/{id}");
	super::validate_directives(&text, store, &super::BTreeSet::new()).unwrap();
}
