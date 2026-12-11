use {
	super::{origin, read, write},
	crate::source::Origin,
	std::{collections::BTreeMap, fs, path::PathBuf},
	tangram_client::prelude::*,
};

fn artifact() -> tg::Artifact {
	tg::Directory::with_entries(BTreeMap::new()).into()
}

#[test]
fn an_unchanged_file_has_its_recorded_artifact() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	let artifact = artifact();
	write(&path, &artifact, None).unwrap();
	assert_eq!(read(&path).unwrap().id(), artifact.id());
}

#[test]
fn a_file_without_a_record_has_no_artifact() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	assert!(read(&path).is_none());
}

#[test]
fn a_replaced_file_has_no_artifact() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	write(&path, &artifact(), None).unwrap();

	// Replace the file with one of the same size, as a compilation outside of the proxy does.
	let replacement = temp.path().join("replacement");
	fs::write(&replacement, "CONTENTS").unwrap();
	fs::rename(&replacement, &path).unwrap();
	assert!(read(&path).is_none());
}

#[test]
fn a_file_written_in_place_has_no_artifact() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	write(&path, &artifact(), None).unwrap();
	fs::write(&path, "longer contents").unwrap();
	assert!(read(&path).is_none());
}

#[test]
fn a_record_holds_the_origin_of_the_source() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	let artifact = artifact();
	let recorded = Origin {
		crate_directory: PathBuf::from("/w/crates/foo bar"),
		out_dir: Some(PathBuf::from("/w/target/debug/build/foo-abc/out")),
		source_directory: Some(PathBuf::from("/w")),
	};
	write(&path, &artifact, Some(&recorded)).unwrap();
	assert_eq!(read(&path).unwrap().id(), artifact.id());
	assert_eq!(origin(&path), Some(recorded));
}

#[test]
fn a_replaced_file_keeps_the_origin_of_its_source() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	let recorded = Origin {
		crate_directory: PathBuf::from("/w/foo"),
		out_dir: None,
		source_directory: None,
	};
	write(&path, &artifact(), Some(&recorded)).unwrap();

	// Replace the file, as a copy of the directory does.
	let replacement = temp.path().join("replacement");
	fs::write(&replacement, "contents").unwrap();
	fs::rename(&replacement, &path).unwrap();
	assert!(read(&path).is_none());
	assert_eq!(origin(&path), Some(recorded));
}

#[test]
fn a_record_without_an_origin_has_none() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	write(&path, &artifact(), None).unwrap();
	assert!(read(&path).is_some());
	assert!(origin(&path).is_none());
}

#[test]
fn an_origin_with_a_newline_in_a_path_is_left_out() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	let recorded = Origin {
		crate_directory: PathBuf::from("/w/foo\nbar"),
		out_dir: None,
		source_directory: None,
	};
	write(&path, &artifact(), Some(&recorded)).unwrap();
	assert!(read(&path).is_some());
	assert!(origin(&path).is_none());
}
