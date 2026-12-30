use {
	super::{Reported, command, validate},
	std::collections::BTreeMap,
	std::fs,
	tangram_client::prelude::*,
};

const NAME: &str = "libprobe.rmeta";

#[test]
fn only_the_expected_child_command_and_its_one_file_can_publish() {
	let file = tg::Artifact::from(tg::File::from("metadata"));
	let id = command(NAME, file.clone()).unwrap().id();
	let entries = BTreeMap::from([(NAME.to_owned(), file.clone())]);
	let validated = validate(&id, NAME, entries.clone()).unwrap().unwrap();
	assert_eq!(validated.id(), file.id());

	let other = command(NAME, tg::File::from("other").into()).unwrap().id();
	assert!(validate(&other, NAME, entries.clone()).unwrap().is_none());
	assert!(
		validate(&id, "other.rmeta", entries.clone())
			.unwrap()
			.is_none()
	);
	let mut extra = entries;
	extra.insert("other.rmeta".to_owned(), file);
	assert!(validate(&id, NAME, extra).unwrap().is_none());

	let directory = tg::Artifact::from(tg::Directory::builder().build());
	let id = command(NAME, directory.clone()).unwrap().id();
	let entries = BTreeMap::from([(NAME.to_owned(), directory)]);
	assert!(validate(&id, NAME, entries).unwrap().is_none());
}

fn install(dir: &std::path::Path) -> tg::Result<Reported> {
	let staged = dir.join("staged");
	fs::write(&staged, "metadata").unwrap();
	Reported::place(&staged, dir.join(NAME), tg::File::from("metadata").into())
}

#[test]
fn the_final_outcome_must_contain_the_published_file() {
	let dir = tempfile::tempdir().unwrap();
	let path = dir.path().join(NAME);
	let reported = install(dir.path()).unwrap();
	let mut entries = BTreeMap::from([(NAME.to_owned(), reported.file.clone())]);
	reported.reconcile(&mut entries).unwrap();
	reported.confirm().unwrap();
	assert!(entries.is_empty());
	assert_eq!(fs::read(&path).unwrap(), b"metadata");

	for output in [None, Some(tg::File::from("different"))] {
		let reported = install(dir.path()).unwrap();
		if let Some(output) = output {
			entries.insert(NAME.to_owned(), output.into());
		}
		assert!(reported.reconcile(&mut entries).is_err());
		drop(reported);
		assert!(!path.exists());
		assert!(!dir.path().join(".tangram-outputs").join(NAME).exists());
	}
}

#[test]
fn a_record_failure_rolls_back_the_file() {
	let dir = tempfile::tempdir().unwrap();
	let record = dir.path().join(".tangram-outputs").join(NAME);
	fs::create_dir_all(&record).unwrap();
	assert!(install(dir.path()).is_err());
	assert!(!dir.path().join(NAME).exists());
	assert!(record.is_dir());
}

#[test]
fn a_replacement_cannot_be_confirmed_or_removed() {
	let dir = tempfile::tempdir().unwrap();
	for success in [false, true] {
		let reported = install(dir.path()).unwrap();
		let replacement = install(dir.path()).unwrap();
		if success {
			assert!(reported.confirm().is_err());
		} else {
			drop(reported);
		}
		assert!(dir.path().join(".tangram-outputs").join(NAME).is_file());
		replacement.confirm().unwrap();
	}
}
