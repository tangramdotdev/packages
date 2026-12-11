use {
	super::{Decision, decide, verify_with},
	crate::{
		record::{self, Source},
		source::Origin,
	},
	std::{
		collections::BTreeMap,
		fs,
		path::{Path, PathBuf},
		sync::Mutex,
	},
	tangram_client::prelude::*,
};

// Get the outcome of a process with an exit code, and with an error if it failed to run.
fn outcome(exit: u8, error: bool) -> tg::process::Outcome {
	let error = error.then(|| tg::error!("failed to ensure the artifacts are available"));
	tg::process::Outcome {
		checksum: None,
		error,
		exit,
		output: None,
	}
}

fn artifact(contents: &str) -> tg::Artifact {
	tg::File::with_contents(contents).into()
}

// Write an output in a directory with a record of its artifact and its source, and return the path of the record.
fn record(directory: &Path, name: &str, artifact: &tg::Artifact) -> PathBuf {
	let path = directory.join(name);
	fs::write(&path, "contents").unwrap();
	let source = Source {
		id: tg::Directory::with_entries(BTreeMap::new()).id().into(),
		origin: Origin {
			crate_directory: directory.join("mid"),
			out_dir: None,
			source_directory: None,
		},
		package: Some("mid".to_owned()),
	};
	record::write(&path, artifact, Some(&source)).unwrap();
	record::path(&path).unwrap()
}

#[test]
fn a_process_that_succeeds_is_accepted() {
	assert_eq!(decide(&outcome(0, false), true), Decision::Accept);
}

#[test]
fn a_process_that_fails_to_run_is_verified() {
	assert_eq!(decide(&outcome(0, true), true), Decision::Verify);
}

#[test]
fn a_process_that_exits_with_a_failure_is_verified() {
	assert_eq!(decide(&outcome(1, false), true), Decision::Verify);
}

#[test]
fn an_invocation_that_cannot_run_again_accepts_every_outcome() {
	for outcome in [outcome(0, true), outcome(1, false), outcome(0, false)] {
		assert_eq!(decide(&outcome, false), Decision::Accept);
	}
}

#[tokio::test]
async fn verifying_nothing_asks_nothing() {
	let asked = Mutex::new(0);
	let is_stored = async |_: &tg::artifact::Id, _: &tg::authorization::Tokens| {
		*asked.lock().unwrap() += 1;
		Ok(true)
	};
	let missing = verify_with(Vec::new(), is_stored).await.unwrap();
	assert_eq!(missing, Vec::<tg::artifact::Id>::new());
	assert_eq!(*asked.lock().unwrap(), 0);
}

#[tokio::test]
async fn a_stored_artifact_keeps_its_records() {
	let temp = tempfile::tempdir().unwrap();
	let artifact = artifact("metadata");
	let metadata = record(temp.path(), "libmid-abc.rmeta", &artifact);
	let library = record(temp.path(), "libmid-abc.rlib", &artifact);
	let recorded = vec![
		(metadata.clone(), artifact.to_referent()),
		(library.clone(), artifact.to_referent()),
	];
	let asked = Mutex::new(0);
	let is_stored = async |_: &tg::artifact::Id, _: &tg::authorization::Tokens| {
		*asked.lock().unwrap() += 1;
		Ok(true)
	};
	let missing = verify_with(recorded, is_stored).await.unwrap();
	assert_eq!(missing, Vec::<tg::artifact::Id>::new());
	assert!(record::read(&temp.path().join("libmid-abc.rmeta")).is_some());
	assert!(record::read(&temp.path().join("libmid-abc.rlib")).is_some());

	// Ask once for an artifact that two records name with the same tokens.
	assert_eq!(*asked.lock().unwrap(), 1);
}

#[tokio::test]
async fn an_artifact_that_the_server_does_not_store_forgets_its_records_and_keeps_their_source() {
	let temp = tempfile::tempdir().unwrap();
	let removed = artifact("removed");
	let kept = artifact("kept");
	let metadata = record(temp.path(), "libmid-abc.rmeta", &removed);
	let other = record(temp.path(), "libitoa-abc.rmeta", &kept);
	let recorded = vec![
		(metadata, removed.to_referent()),
		(other, kept.to_referent()),
	];
	let kept_id = kept.id();
	let is_stored = async |id: &tg::artifact::Id, _: &tg::authorization::Tokens| Ok(*id == kept_id);
	let missing = verify_with(recorded, is_stored).await.unwrap();
	assert_eq!(missing, vec![removed.id()]);
	let metadata = temp.path().join("libmid-abc.rmeta");
	assert!(record::read(&metadata).is_none());
	assert!(record::source(&metadata).is_some());
	assert!(record::read(&temp.path().join("libitoa-abc.rmeta")).is_some());
}

#[tokio::test]
async fn a_failure_to_ask_keeps_the_records() {
	let temp = tempfile::tempdir().unwrap();
	let artifact = artifact("metadata");
	let metadata = record(temp.path(), "libmid-abc.rmeta", &artifact);
	let recorded = vec![(metadata, artifact.to_referent())];
	let is_stored = async |_: &tg::artifact::Id, _: &tg::authorization::Tokens| {
		Err(tg::error!("failed to connect to the server"))
	};
	let error = verify_with(recorded, is_stored).await.unwrap_err();
	assert!(
		error
			.trace()
			.to_string()
			.contains("failed to connect to the server")
	);
	assert!(record::read(&temp.path().join("libmid-abc.rmeta")).is_some());
}
