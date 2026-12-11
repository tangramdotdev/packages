use {
	super::{Source, forget, path, read, source, write},
	crate::source::Origin,
	std::{collections::BTreeMap, fs, path::PathBuf},
	tangram_client::prelude::*,
};

fn artifact() -> tg::Artifact {
	tg::Directory::with_entries(BTreeMap::new()).into()
}

// Get the source of a crate in a workspace whose source holds `OUT_DIR`.
fn workspace_source() -> Source {
	let origin = Origin {
		crate_directory: PathBuf::from("/w/crates/foo bar"),
		out_dir: Some(PathBuf::from("/w/target/debug/build/foo-abc/out")),
		source_directory: Some(PathBuf::from("/w")),
	};
	Source {
		id: tg::File::with_contents("source").id().into(),
		origin,
		package: Some("foo-bar".to_owned()),
	}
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
fn a_record_holds_the_source_of_a_library() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo_bar-abc.rlib");
	fs::write(&path, "contents").unwrap();
	let artifact = artifact();
	let recorded = workspace_source();
	write(&path, &artifact, Some(&recorded)).unwrap();
	assert_eq!(read(&path).unwrap().id(), artifact.id());
	assert_eq!(source(&path), Some(recorded));
}

#[test]
fn a_replaced_file_keeps_its_source() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	let recorded = Source {
		id: tg::File::with_contents("source").id().into(),
		origin: Origin {
			crate_directory: PathBuf::from("/w/foo"),
			out_dir: None,
			source_directory: None,
		},
		package: None,
	};
	write(&path, &artifact(), Some(&recorded)).unwrap();

	// Replace the file, as a copy of the directory does.
	let replacement = temp.path().join("replacement");
	fs::write(&replacement, "contents").unwrap();
	fs::rename(&replacement, &path).unwrap();
	assert!(read(&path).is_none());
	assert_eq!(source(&path), Some(recorded));
}

#[test]
fn a_record_without_a_source_has_none() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	write(&path, &artifact(), None).unwrap();
	assert!(read(&path).is_some());
	assert!(source(&path).is_none());
}

#[test]
fn a_source_with_a_newline_in_a_path_is_left_out() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	let mut recorded = workspace_source();
	recorded.origin.crate_directory = PathBuf::from("/w/foo\nbar");
	write(&path, &artifact(), Some(&recorded)).unwrap();
	assert!(read(&path).is_some());
	assert!(source(&path).is_none());
}

#[test]
fn a_forgotten_record_keeps_its_source() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo-abc.rlib");
	fs::write(&path, "contents").unwrap();
	let recorded = workspace_source();
	write(&path, &artifact(), Some(&recorded)).unwrap();
	forget(&super::path(&path).unwrap());
	assert!(read(&path).is_none());
	assert_eq!(source(&path), Some(recorded));
}

#[test]
fn a_forgotten_record_without_a_source_is_removed() {
	let temp = tempfile::tempdir().unwrap();
	let file = temp.path().join("libfoo-abc.rlib");
	fs::write(&file, "contents").unwrap();
	write(&file, &artifact(), None).unwrap();
	let record = path(&file).unwrap();
	forget(&record);
	assert!(!record.exists());
	assert!(read(&file).is_none());
}
