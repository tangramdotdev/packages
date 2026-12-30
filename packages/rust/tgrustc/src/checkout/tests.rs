use super::*;

#[test]
fn writable_outputs_preserve_cached_files_and_dependencies() {
	let directory = tempfile::tempdir().unwrap();
	let source = directory.path().join("cached");
	let target = directory.path().join("output");
	fs::create_dir_all(source.join("nested")).unwrap();
	let file = source.join("nested/generated.rs");
	fs::write(&file, "cached contents").unwrap();
	let reference = tg::File::with_contents("dependency")
		.id()
		.to_string()
		.parse()
		.unwrap();
	let references = [reference];
	let arg = tg::file::xattrs::Arg {
		dependencies: Some(&references),
		required: &[tg::file::xattrs::Required::Module(Some(b"file"))],
	};
	tg::file::xattrs::write(&file, arg, tg::file::xattrs::Options::default()).unwrap();
	fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).unwrap();
	copy(&source, &target, &source, directory.path()).unwrap();
	let output = target.join("nested/generated.rs");
	assert_eq!(
		tg::file::xattrs::read(&output).unwrap().dependencies,
		Some(references.to_vec())
	);
	assert_eq!(
		tg::file::xattrs::read_module(&output).unwrap(),
		Some(tg::module::Kind::File)
	);
	fs::write(&output, "edited contents").unwrap();
	fs::write(target.join("nested/new.rs"), "new contents").unwrap();
	assert_eq!(fs::read_to_string(&file).unwrap(), "cached contents");
}

#[test]
fn output_symlinks_keep_local_targets_and_cached_dependencies() {
	let directory = tempfile::tempdir().unwrap();
	let store = directory.path().join("store");
	let source = store.join("output");
	let target = directory.path().join("cargo");
	fs::create_dir_all(source.join("nested")).unwrap();
	fs::write(store.join("dependency"), "dependency").unwrap();
	fs::write(source.join("generated"), "generated").unwrap();
	std::os::unix::fs::symlink("../generated", source.join("nested/local")).unwrap();
	std::os::unix::fs::symlink("../../dependency", source.join("nested/external")).unwrap();
	copy(&source, &target, &source, &store).unwrap();
	assert_eq!(
		fs::read_link(target.join("nested/local")).unwrap(),
		Path::new("../generated")
	);
	assert_eq!(
		fs::read_to_string(target.join("nested/external")).unwrap(),
		"dependency"
	);
	fs::write(target.join("generated"), "edited").unwrap();
	assert_eq!(
		fs::read_to_string(target.join("nested/local")).unwrap(),
		"edited"
	);
}

#[test]
fn copied_directories_do_not_follow_old_output_symlinks() {
	let directory = tempfile::tempdir().unwrap();
	let source = directory.path().join("source");
	let cached = directory.path().join("cached");
	let target = directory.path().join("output");
	fs::create_dir_all(source.join("nested")).unwrap();
	fs::create_dir_all(&cached).unwrap();
	fs::create_dir_all(&target).unwrap();
	fs::write(source.join("nested/generated"), "new output").unwrap();
	fs::write(cached.join("generated"), "cached dependency").unwrap();
	std::os::unix::fs::symlink(&cached, target.join("nested")).unwrap();
	copy(&source, &target, &source, directory.path()).unwrap();
	assert_eq!(
		fs::read_to_string(cached.join("generated")).unwrap(),
		"cached dependency"
	);
	assert_eq!(
		fs::read_to_string(target.join("nested/generated")).unwrap(),
		"new output"
	);
}

#[test]
fn only_the_outputs_of_a_compilation_link_the_store() {
	let directory = tempfile::tempdir().unwrap();
	let store = directory.path().join("store");
	let source = store.join("output");
	fs::create_dir_all(&source).unwrap();
	fs::write(source.join("generated"), "generated").unwrap();

	// Link the store beside the outputs of a compilation, and again when the compilation runs again.
	let target = directory.path().join("compilation");
	for _ in 0..2 {
		install(&source, &target, &store, false).unwrap();
		assert_eq!(fs::read_link(target.join(".tangram/store")).unwrap(), store);
		assert!(target.join("generated").is_file());
	}

	// Replace an `OUT_DIR`, including a link to the store that it holds, without changing the store.
	install(&source, &target, &store, true).unwrap();
	assert!(fs::symlink_metadata(target.join(".tangram")).is_err());
	assert!(target.join("generated").is_file());
	assert!(source.join("generated").is_file());
}

#[test]
fn the_store_contains_the_artifact_at_the_start_of_a_path() {
	let id = tg::File::with_contents("driver").id();
	for directory in ["/opt/tangram/store", "/Users/user name/.tangram/store"] {
		for path in [
			format!("{directory}/{id}"),
			format!("{directory}/{id}/bin/tgrustc"),
		] {
			assert_eq!(
				store(Path::new(&path)),
				Some(Path::new(directory)),
				"{path}"
			);
		}
	}
	assert_eq!(store(Path::new("/target/debug/tgrustc")), None);
}

#[test]
fn an_executable_that_cargo_copies_out_of_its_output_directory_finds_the_store() {
	let directory = tempfile::tempdir().unwrap();
	let store = directory.path().join("store");
	let cached = store.join("cached");
	fs::create_dir_all(&cached).unwrap();
	fs::write(cached.join("app"), "executable").unwrap();
	let root = directory.path().join("target");
	fs::create_dir_all(&root).unwrap();
	fs::write(
		root.join("CACHEDIR.TAG"),
		"Signature: 8a477f597d28d172789f06886806bc55",
	)
	.unwrap();
	let output = root.join("debug/build/app/0123456789abcdef/out");
	install(&cached, &output, &store, false).unwrap();
	assert_eq!(fs::read_link(output.join(".tangram/store")).unwrap(), store);
	assert_eq!(fs::read_link(root.join(".tangram/store")).unwrap(), store);

	// A second compilation leaves the existing link in place.
	install(
		&cached,
		&root.join("debug/build/other/0123456789abcdef/out"),
		&store,
		false,
	)
	.unwrap();
	assert_eq!(fs::read_link(root.join(".tangram/store")).unwrap(), store);
}

#[test]
fn an_output_directory_outside_of_a_target_directory_has_no_root() {
	let directory = tempfile::tempdir().unwrap();
	assert_eq!(target_root(&directory.path().join("out")), None);
}

#[test]
fn an_executable_in_a_target_directory_without_a_tag_finds_the_store() {
	let directory = tempfile::tempdir().unwrap();
	let store = directory.path().join("store");
	let cached = store.join("cached");
	fs::create_dir_all(&cached).unwrap();
	fs::write(cached.join("app"), "executable").unwrap();
	let root = directory.path().join("target");
	for profile in ["debug", "aarch64-apple-darwin/release"] {
		let profile = root.join(profile);
		let output = profile.join("build/app/0123456789abcdef/out");
		install(&cached, &output, &store, false).unwrap();
		assert_eq!(
			fs::read_link(profile.join(".tangram/store")).unwrap(),
			store
		);
	}
	assert!(!root.join(".tangram").exists());
	assert_eq!(profile_directory(&root.join("debug/deps")), None);
}

#[test]
fn compiler_probes_keep_the_store_out_of_generated_files() {
	let tmp = tempfile::tempdir().unwrap();
	let store = tmp.path().join("store");
	fs::create_dir(&store).unwrap();
	for tagged in [false, true] {
		let target = tmp.path().join(if tagged { "tagged" } else { "untagged" });
		let profile = target.join("debug");
		let generated = profile.join("build/probe/abc/out");
		fs::create_dir_all(&generated).unwrap();
		if tagged {
			fs::write(target.join("CACHEDIR.TAG"), "").unwrap();
		}
		link_compiler_store(&store, &generated, Some(&generated)).unwrap();
		assert!(!generated.join(".tangram").exists());
		let root = if tagged { target } else { profile };
		assert_eq!(fs::read_link(root.join(".tangram/store")).unwrap(), store);
	}
}

#[test]
fn compiler_probes_without_a_cargo_ancestor_still_link_the_store() {
	let tmp = tempfile::tempdir().unwrap();
	let store = tmp.path().join("store");
	let output = tmp.path().join("out");
	fs::create_dir(&store).unwrap();
	link_compiler_store(&store, &output, Some(&output)).unwrap();
	assert_eq!(fs::read_link(output.join(".tangram/store")).unwrap(), store);
}
