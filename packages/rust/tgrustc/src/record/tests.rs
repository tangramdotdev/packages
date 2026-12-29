use {
	super::{read, write},
	std::{collections::BTreeMap, fs},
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
	write(&path, &artifact).unwrap();
	assert_eq!(read(&path).unwrap().id(), artifact.id());
}

#[test]
fn a_metadata_record_preserves_the_path_from_the_compilation_process() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rmeta");
	fs::write(&path, "metadata").unwrap();
	let ancestors = vec![
		tg::process::Id::new().into(),
		tg::directory::Id::new(b"output").into(),
		tg::directory::Id::new(b"build").into(),
	];
	let id = tg::file::Id::new(b"metadata");
	let artifact = tg::Artifact::with_id_and_ancestors(id.into(), &ancestors);
	write(&path, &artifact).unwrap();
	let recorded = read(&path).unwrap();
	assert_eq!(recorded.id(), artifact.id());
	assert_eq!(recorded.state().ancestors(), ancestors);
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
	write(&path, &artifact()).unwrap();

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
	write(&path, &artifact()).unwrap();
	fs::write(&path, "longer contents").unwrap();
	assert!(read(&path).is_none());
}
