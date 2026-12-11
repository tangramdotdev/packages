use {
	super::{Cache, EXPIRATION_MARGIN, PRUNE_AGE, PRUNE_INTERVAL, PRUNED, SETTLE_TIME, prune},
	std::{
		fs,
		path::Path,
		time::{Duration, SystemTime, UNIX_EPOCH},
	},
	tangram_client::prelude::*,
};

const SERVER: &str = "http+unix://%2Fhome%2Fuser%2F.tangram%2Fsocket";

fn cache(directory: &Path) -> Cache {
	Cache::new(directory.join("checkins"), SERVER.to_owned())
}

fn file_id() -> tg::artifact::Id {
	tg::File::with_contents("contents").id().into()
}

// Get an answer with a token that expires at a time, or without a token.
fn answer(expires_at: Option<SystemTime>) -> tg::Referent<tg::artifact::Id> {
	let id = file_id();
	let mut referent = tg::Referent::with_node(id.clone());
	referent.options.path = Some("/home/user/lib/libfoo.a".into());
	if let Some(expires_at) = expires_at {
		let expires_at = expires_at.duration_since(UNIX_EPOCH).unwrap().as_secs();
		let token = tg::authorization::Token {
			body: tg::authorization::token::Body {
				expires_at: expires_at.try_into().unwrap(),
				permissions: vec![tg::authorization::Permission::Object(
					tg::authorization::permission::object::Permission::Subtree,
				)],
				resource: id.into(),
			},
			secret_id: 0,
			signature: vec![0; 16],
		};
		referent.options.tokens.insert_local_authorization(token);
	}
	referent
}

fn hours(count: u64) -> Duration {
	Duration::from_hours(count)
}

// Get the time after a check-in that starts once the file at a path has settled.
fn settled() -> SystemTime {
	SystemTime::now() + SETTLE_TIME + Duration::from_secs(1)
}

#[test]
fn an_unchanged_file_has_its_answer() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo.a");
	fs::write(&path, "contents").unwrap();
	let cache = cache(temp.path());
	let mut entry = cache.entry(&path, false).unwrap();
	entry.started = settled();
	let now = SystemTime::now();
	let answer = answer(Some(now + hours(24)));
	entry.write_at(&answer, now).unwrap();
	let entry = cache.entry(&path, false).unwrap();
	assert_eq!(entry.read_at(now).unwrap(), answer);
}

#[test]
fn a_file_without_an_entry_has_no_answer() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo.a");
	fs::write(&path, "contents").unwrap();
	let entry = cache(temp.path()).entry(&path, false).unwrap();
	assert!(entry.read_at(SystemTime::now()).is_none());
}

#[test]
fn a_file_written_in_place_has_no_answer() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo.a");
	fs::write(&path, "contents").unwrap();
	let cache = cache(temp.path());
	let mut entry = cache.entry(&path, false).unwrap();
	entry.started = settled();
	let now = SystemTime::now();
	entry
		.write_at(&answer(Some(SystemTime::now() + hours(24))), now)
		.unwrap();
	fs::write(&path, "longer contents").unwrap();
	let entry = cache.entry(&path, false).unwrap();
	assert!(entry.read_at(now).is_none());
}

#[test]
fn a_replaced_file_has_no_answer() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo.a");
	fs::write(&path, "contents").unwrap();
	let cache = cache(temp.path());
	let mut entry = cache.entry(&path, false).unwrap();
	entry.started = settled();
	let now = SystemTime::now();
	entry
		.write_at(&answer(Some(SystemTime::now() + hours(24))), now)
		.unwrap();

	// Replace the file with one of the same size, as a build script does.
	let replacement = temp.path().join("replacement");
	fs::write(&replacement, "CONTENTS").unwrap();
	fs::rename(&replacement, &path).unwrap();
	let entry = cache.entry(&path, false).unwrap();
	assert!(entry.read_at(now).is_none());
}

#[test]
fn a_file_whose_permissions_changed_has_no_answer() {
	use std::os::unix::fs::PermissionsExt as _;
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("tool");
	fs::write(&path, "contents").unwrap();
	let cache = cache(temp.path());
	let mut entry = cache.entry(&path, false).unwrap();
	entry.started = settled();
	let now = SystemTime::now();
	entry
		.write_at(&answer(Some(SystemTime::now() + hours(24))), now)
		.unwrap();
	fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
	let entry = cache.entry(&path, false).unwrap();
	assert!(entry.read_at(now).is_none());
}

#[test]
fn a_file_that_changed_just_before_its_check_in_is_not_recorded() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo.a");
	fs::write(&path, "contents").unwrap();
	let cache = cache(temp.path());
	let entry = cache.entry(&path, false).unwrap();
	let now = SystemTime::now();
	assert!(
		entry
			.write_at(&answer(Some(SystemTime::now() + hours(24))), now)
			.is_none()
	);
	assert!(cache.entry(&path, false).unwrap().read_at(now).is_none());
}

#[test]
fn a_file_that_changed_during_its_check_in_is_not_recorded() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo.a");
	fs::write(&path, "contents").unwrap();
	let cache = cache(temp.path());
	let mut entry = cache.entry(&path, false).unwrap();
	entry.started = settled();
	fs::write(&path, "longer contents").unwrap();
	assert!(
		entry
			.write_at(
				&answer(Some(SystemTime::now() + hours(24))),
				SystemTime::now()
			)
			.is_none()
	);
}

#[test]
fn only_a_store_path_can_be_a_directory_or_a_symlink() {
	let temp = tempfile::tempdir().unwrap();
	let cache = cache(temp.path());
	let directory = temp.path().join("directory");
	fs::create_dir(&directory).unwrap();
	let link = temp.path().join("link");
	std::os::unix::fs::symlink(&directory, &link).unwrap();
	assert!(cache.entry(&directory, false).is_none());
	assert!(cache.entry(&link, false).is_none());
	assert!(cache.entry(&directory, true).is_some());
}

#[test]
fn a_store_path_has_its_answer_until_its_tokens_expire() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("store/dir_01abc/lib");
	let cache = cache(temp.path());
	let entry = cache.entry(&path, true).unwrap();
	let now = SystemTime::now();
	let expires_at = now + hours(24);
	let answer = answer(Some(expires_at));
	entry.write_at(&answer, now).unwrap();
	let entry = cache.entry(&path, true).unwrap();
	assert_eq!(entry.read_at(now + hours(23)).unwrap(), answer);
	let late = expires_at - EXPIRATION_MARGIN + Duration::from_secs(1);
	assert!(entry.read_at(late).is_none());
}

#[test]
fn an_answer_whose_tokens_expire_soon_is_not_recorded() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("store/dir_01abc");
	let cache = cache(temp.path());
	let entry = cache.entry(&path, true).unwrap();
	let now = SystemTime::now();
	let answer = answer(Some(now + EXPIRATION_MARGIN / 2));
	assert!(entry.write_at(&answer, now).is_none());
	assert!(entry.read_at(now).is_none());
}

#[test]
fn an_answer_without_a_token_for_its_artifact_is_not_recorded() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo.a");
	fs::write(&path, "contents").unwrap();
	let cache = cache(temp.path());
	let mut entry = cache.entry(&path, false).unwrap();
	entry.started = settled();
	let now = SystemTime::now();
	assert!(entry.write_at(&answer(None), now).is_none());
	assert_eq!(entry.read_at(now), None);
}

#[test]
fn another_server_has_no_answer() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("store/dir_01abc");
	let now = SystemTime::now();
	cache(temp.path())
		.entry(&path, true)
		.unwrap()
		.write_at(&answer(Some(SystemTime::now() + hours(24))), now)
		.unwrap();
	let other = Cache::new(
		temp.path().join("checkins"),
		"http://localhost:8476".to_owned(),
	);
	assert!(other.entry(&path, true).unwrap().read_at(now).is_none());
}

#[test]
fn a_file_and_a_store_path_do_not_share_an_answer() {
	let temp = tempfile::tempdir().unwrap();
	let path = temp.path().join("libfoo.a");
	fs::write(&path, "contents").unwrap();
	let cache = cache(temp.path());
	let now = SystemTime::now();
	cache
		.entry(&path, true)
		.unwrap()
		.write_at(&answer(Some(SystemTime::now() + hours(24))), now)
		.unwrap();
	assert!(cache.entry(&path, false).unwrap().read_at(now).is_none());
}

#[test]
fn pruning_removes_old_entries_once_in_each_interval() {
	let temp = tempfile::tempdir().unwrap();
	let directory = temp.path();
	let old = directory.join("old");
	let new = directory.join("new");
	fs::write(&old, "").unwrap();
	let now = SystemTime::now() + PRUNE_AGE + hours(1);
	fs::File::create(&new).unwrap().set_modified(now).unwrap();
	prune(directory, now);
	assert!(!old.exists());
	assert!(new.exists());
	assert!(directory.join(PRUNED).exists());

	// Do not remove an old entry again within the interval.
	fs::write(&old, "").unwrap();
	prune(directory, now + PRUNE_INTERVAL / 2);
	assert!(old.exists());
	prune(directory, now + PRUNE_INTERVAL + hours(1));
	assert!(!old.exists());
}
