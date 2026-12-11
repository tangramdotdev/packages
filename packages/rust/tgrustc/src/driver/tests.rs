use super::{Input, dependency_source, inputs, is_library_output, unavailable_input};
use std::{
	fs,
	path::{Path, PathBuf},
};

const SOURCE: &str = "dir_018rbr5xc2edneek6cdn0zxqrgkjca22pxseyb2x689w9agjtaa810";

fn args(args: &[&str]) -> Vec<String> {
	args.iter().map(ToString::to_string).collect()
}

#[test]
fn dependency_source_is_the_source_of_a_crate_in_the_store() {
	let store = Path::new("/opt/tangram/store");
	let lib = format!("/opt/tangram/store/{SOURCE}/src/lib.rs");
	let nested = format!("/opt/tangram/store/{SOURCE}/tracing-0.1.44/src/lib.rs");
	for (args, expected) in [
		(
			args(&["--crate-name", "tracing", &lib, "--cap-lints", "allow"]),
			true,
		),
		(args(&["--cap-lints=warn", &nested]), true),
		(args(&["--crate-name", "app", &lib]), true),
		(args(&["--cap-lints", "allow", "src/lib.rs"]), false),
		(
			args(&["--cap-lints", "allow", "/elsewhere/src/lib.rs"]),
			false,
		),
		(args(&["--cap-lints", "allow", "-"]), false),
	] {
		let source = dependency_source(&args, store).map(|source| source.to_string());
		let expected = expected.then(|| SOURCE.to_owned());
		assert_eq!(source, expected, "{args:?}");
	}
}

#[test]
fn library_outputs_are_metadata_and_libraries() {
	for (name, expected) in [
		("libtracing-0123.rmeta", true),
		("libtracing-0123.rlib", true),
		("tracing-0123.d", false),
		("libmacros-0123.so", false),
		("build_script_build-0123", false),
	] {
		assert_eq!(is_library_output(name), expected, "{name}");
	}
}

#[test]
fn the_inputs_are_the_externs_and_search_paths_in_the_store() {
	let store = Path::new("/opt/tangram/store");
	let args = args(&[
		"--extern",
		"mid=/opt/tangram/store/dir_a/libmid-abc.rmeta",
		"--extern=itoa=/opt/tangram/store/dir_b/libitoa-abc.rmeta",
		"--extern",
		"noprelude:core",
		"--extern",
		"host=/home/user/target/libhost.rlib",
		"-L",
		"dependency=/opt/tangram/store/dir_c",
		"-Lnative=/opt/tangram/store/dir_d",
		"-L",
		"/opt/tangram/store/dir_e",
		"-L",
		"native=/usr/lib",
		"--crate-name",
		"app",
	]);
	let expected = vec![
		Input::File(PathBuf::from("/opt/tangram/store/dir_a/libmid-abc.rmeta")),
		Input::File(PathBuf::from("/opt/tangram/store/dir_b/libitoa-abc.rmeta")),
		Input::Directory(PathBuf::from("/opt/tangram/store/dir_c")),
		Input::Directory(PathBuf::from("/opt/tangram/store/dir_d")),
		Input::Directory(PathBuf::from("/opt/tangram/store/dir_e")),
	];
	assert_eq!(inputs(&args, store), expected);
}

#[test]
fn readable_inputs_are_available() {
	let temp = tempfile::tempdir().unwrap();
	let directory = temp.path().join("dir_c");
	fs::create_dir(&directory).unwrap();
	fs::write(directory.join("libcfg_if-abc.rmeta"), "metadata").unwrap();
	fs::write(directory.join("libempty-abc.rmeta"), "").unwrap();
	let file = temp.path().join("libmid-abc.rmeta");
	fs::write(&file, "metadata").unwrap();
	let inputs = [Input::File(file), Input::Directory(directory)];
	assert!(unavailable_input(&inputs).is_none());
}

#[test]
fn a_missing_input_is_unavailable() {
	let temp = tempfile::tempdir().unwrap();
	let directory = temp.path().join("dir_c");
	fs::create_dir(&directory).unwrap();
	let missing = temp.path().join("libmid-abc.rmeta");
	let inputs = [Input::Directory(directory), Input::File(missing.clone())];
	let (path, _) = unavailable_input(&inputs).unwrap();
	assert_eq!(path, missing);
}

#[test]
fn a_search_path_that_cannot_be_listed_is_unavailable() {
	let temp = tempfile::tempdir().unwrap();
	let missing = temp.path().join("dir_c");
	let inputs = [Input::Directory(missing.clone())];
	let (path, _) = unavailable_input(&inputs).unwrap();
	assert_eq!(path, missing);
}

#[test]
fn a_file_in_a_search_path_that_cannot_be_read_is_unavailable() {
	let temp = tempfile::tempdir().unwrap();
	let directory = temp.path().join("dir_c");
	fs::create_dir(&directory).unwrap();
	let link = directory.join("libmid-abc.rmeta");
	std::os::unix::fs::symlink(temp.path().join("missing"), &link).unwrap();
	let inputs = [Input::Directory(directory)];
	let (path, _) = unavailable_input(&inputs).unwrap();
	assert_eq!(path, link);
}
