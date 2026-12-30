use {
	super::{command, reconcile, validate},
	crate::record,
	std::collections::BTreeMap,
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

#[test]
fn the_final_outcome_must_contain_the_published_file() {
	let dir = tempfile::tempdir().unwrap();
	let path = dir.path().join(NAME);
	let file = tg::Artifact::from(tg::File::from("metadata"));
	let mut entries = BTreeMap::from([(NAME.to_owned(), file.clone())]);
	reconcile(&mut entries, dir.path(), NAME, &file).unwrap();
	assert!(entries.is_empty());

	for output in [None, Some(tg::File::from("different"))] {
		std::fs::write(&path, "metadata").unwrap();
		record::write(&path, &file).unwrap();
		if let Some(output) = output {
			entries.insert(NAME.to_owned(), output.into());
		}
		assert!(reconcile(&mut entries, dir.path(), NAME, &file).is_err());
		assert!(!path.exists());
		assert!(!dir.path().join(".tangram-outputs").join(NAME).exists());
	}
}
