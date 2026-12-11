use std::{
	fs,
	hash::{Hash as _, Hasher as _},
	os::unix::fs::{DirBuilderExt as _, MetadataExt as _},
	path::{Component, Path, PathBuf},
	sync::{
		Mutex, OnceLock,
		atomic::{AtomicBool, Ordering},
	},
	time::{Duration, SystemTime, UNIX_EPOCH},
};
use tangram_client::prelude::*;

#[cfg(test)]
mod tests;

// The version of the format of an entry. An entry of another version does not match.
const VERSION: &str = "1";

// The state of a path in the store, whose contents never change.
const STORE: &str = "store";

// The time before the earliest expiration of an answer's tokens after which the cache no longer gives the answer, which covers the time until the server reads the tokens and the difference between the clocks of the proxy and the server.
const EXPIRATION_MARGIN: Duration = Duration::from_mins(10);

// The time before a check-in within which a file must not have changed for the cache to record its answer, which is longer than the granularity of the file system's timestamps, so that a change during the check-in changes the file's state.
const SETTLE_TIME: Duration = Duration::from_secs(2);

// The time after which the cache removes an entry that no invocation has written, and the time between removals.
const PRUNE_AGE: Duration = Duration::from_hours(48);
const PRUNE_INTERVAL: Duration = Duration::from_hours(24);

// The name of the file in the cache's directory whose modification time is the time of the last removal.
const PRUNED: &str = "pruned";

// The cache of the answers of check-ins, which the invocations of the proxy of one user share, so that an invocation does not check in again a file that has not changed or a path in the store.
static CACHE: OnceLock<Option<Cache>> = OnceLock::new();

// The entries that answered a check-in in this invocation.
static ANSWERED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

// Whether this invocation used an artifact that an earlier invocation recorded, from the cache or from a record of an output.
static USED: AtomicBool = AtomicBool::new(false);

// Whether this invocation checks in every path again, because it runs again after a failure.
static FRESH: AtomicBool = AtomicBool::new(false);

// Whether this invocation can run again after a failure, which it cannot once it has reported to Cargo or its process has run.
static RETRYABLE: AtomicBool = AtomicBool::new(true);

struct Cache {
	directory: PathBuf,
	server: String,
}

// The entry of the cache for the check-in of a path.
pub struct Entry {
	path: String,
	record: PathBuf,
	server: String,
	started: SystemTime,
	state: String,
}

// Get the entry of the cache for the check-in of a path, if the cache can answer it. The cache answers for a path in the store, whose contents never change, and for a regular file, whose state shows a change. The answer of a check-in, including its tokens, comes from the server, so that the proxy never takes an artifact's ID from a path.
pub fn entry(path: &Path) -> Option<Entry> {
	let cache = CACHE.get_or_init(Cache::from_env).as_ref()?;
	let path = std::path::absolute(path).ok()?;
	let store = is_store_path(&path);
	cache.entry(&path, store)
}

// Run an invocation of the proxy, and run it once more with fresh check-ins if it fails after it used an artifact that an earlier invocation recorded, which can name an object that the server has since removed or carry a token that the server no longer accepts.
pub async fn retry(run: impl AsyncFn() -> tg::Result<()>) -> tg::Result<()> {
	let error = match run().await {
		Ok(()) => return Ok(()),
		Err(error) => error,
	};
	if !invalidate() {
		return Err(error);
	}
	eprintln!(
		"tgrustc: checking in again after a failure with recorded artifacts: {}",
		error.trace()
	);
	run().await
}

// Note that this invocation used an artifact that an earlier invocation recorded.
pub fn set_used() {
	USED.store(true, Ordering::Relaxed);
}

// Whether this invocation can run again with fresh check-ins after a failure, because it used an artifact that an earlier invocation recorded and has not reported to Cargo or run a process.
pub fn can_retry() -> bool {
	USED.load(Ordering::Relaxed) && RETRYABLE.load(Ordering::Relaxed)
}

// Whether this invocation checks in every path again, without the cache or the records of outputs.
pub fn fresh() -> bool {
	FRESH.load(Ordering::Relaxed)
}

// Prevent this invocation from running again, because it has reported to Cargo or its process has run.
pub fn disable_retry() {
	RETRYABLE.store(false, Ordering::Relaxed);
}

// Remove the entries that answered a check-in in this invocation and check in every path again, and return whether the invocation can run again.
fn invalidate() -> bool {
	let retry = can_retry();
	FRESH.store(true, Ordering::Relaxed);
	USED.store(false, Ordering::Relaxed);
	let answered = std::mem::take(&mut *ANSWERED.lock().unwrap());
	for record in answered {
		fs::remove_file(record).ok();
	}
	retry
}

// Whether a path is in the store, which the server recognizes as the path of an artifact, without a component that can leave the artifact.
fn is_store_path(path: &Path) -> bool {
	if path
		.components()
		.any(|component| matches!(component, Component::CurDir | Component::ParentDir))
	{
		return false;
	}
	let is_artifact_path = |path: &Path| proxy::is_artifact_path(path).unwrap_or(false);
	is_artifact_path(path)
		&& fs::canonicalize(path).is_ok_and(|canonical| is_artifact_path(&canonical))
}

impl Cache {
	// Get the cache in the user's cache directory for the server that the client connects to, unless `TGRUSTC_CHECKIN_CACHE` is `0`.
	fn from_env() -> Option<Self> {
		if std::env::var_os("TGRUSTC_CHECKIN_CACHE").is_some_and(|value| value == "0") {
			return None;
		}
		let directory = match std::env::var_os("XDG_CACHE_HOME").filter(|path| !path.is_empty()) {
			Some(directory) => PathBuf::from(directory),
			None => PathBuf::from(std::env::var_os("HOME").filter(|path| !path.is_empty())?)
				.join(".cache"),
		};
		if !directory.is_absolute() {
			return None;
		}
		let directory = directory.join("tgrustc").join("checkins");
		let server = tg::try_instance()?.url().to_string();
		Some(Self::new(directory, server))
	}

	fn new(directory: PathBuf, server: String) -> Self {
		Self { directory, server }
	}

	// Get the entry for the check-in of an absolute path, which is in the store or must be a regular file.
	fn entry(&self, path: &Path, store: bool) -> Option<Entry> {
		let started = SystemTime::now();
		let state = if store {
			STORE.to_owned()
		} else {
			file_state(&fs::symlink_metadata(path).ok()?)?
		};
		let path = path
			.to_str()
			.filter(|path| !path.contains('\n'))?
			.to_owned();
		let mut hasher = std::hash::DefaultHasher::new();
		(VERSION, &self.server, &path).hash(&mut hasher);
		let record = self.directory.join(format!("{:016x}", hasher.finish()));
		let entry = Entry {
			path,
			record,
			server: self.server.clone(),
			started,
			state,
		};
		Some(entry)
	}
}

impl Entry {
	// Get the answer of an earlier check-in of the path, if the path has not changed since and the answer's tokens do not expire soon, unless the invocation checks in every path again.
	pub fn read(&self) -> Option<tg::Referent<tg::artifact::Id>> {
		if fresh() {
			return None;
		}
		let artifact = self.read_at(SystemTime::now())?;
		ANSWERED.lock().unwrap().push(self.record.clone());
		set_used();
		Some(artifact)
	}

	fn read_at(&self, now: SystemTime) -> Option<tg::Referent<tg::artifact::Id>> {
		let contents = fs::read_to_string(&self.record).ok()?;
		let mut lines = contents.lines();
		for expected in [VERSION, &self.server, &self.path, &self.state] {
			if lines.next()? != expected {
				return None;
			}
		}
		let artifact = lines.next()?.parse().ok()?;
		if !is_valid(&artifact, now) {
			return None;
		}
		Some(artifact)
	}

	// Record the answer of a check-in of the path. Recording is best effort, because the cache only saves time.
	pub fn write(&self, artifact: &tg::Referent<tg::artifact::Id>) {
		self.write_at(artifact, SystemTime::now());
	}

	fn write_at(&self, artifact: &tg::Referent<tg::artifact::Id>, now: SystemTime) -> Option<()> {
		if !is_valid(artifact, now) {
			return None;
		}

		// Leave out a file that changed during the check-in or shortly before it, because the check-in may have read contents that its state does not show.
		if self.state != STORE {
			let metadata = fs::symlink_metadata(&self.path).ok()?;
			if file_state(&metadata)? != self.state
				|| changed_at(&metadata)? + SETTLE_TIME > self.started
			{
				return None;
			}
		}

		// Replace the entry atomically, because another invocation can read it at any time. Keep the directory private, because the answers hold tokens.
		let directory = self.record.parent()?;
		fs::DirBuilder::new()
			.recursive(true)
			.mode(0o700)
			.create(directory)
			.ok()?;
		let contents = format!(
			"{VERSION}\n{}\n{}\n{}\n{artifact}\n",
			self.server, self.path, self.state
		);
		let temporary = tempfile::NamedTempFile::new_in(directory).ok()?;
		fs::write(temporary.path(), contents).ok()?;
		temporary.persist(&self.record).ok()?;

		prune(directory, now);

		Some(())
	}
}

// Get the state of a regular file that changes when its contents or its permissions do: its device, its inode, its size, its modification and change times, and its mode.
fn file_state(metadata: &fs::Metadata) -> Option<String> {
	if !metadata.is_file() {
		return None;
	}
	let state = format!(
		"file {} {} {} {}.{} {}.{} {}",
		metadata.dev(),
		metadata.ino(),
		metadata.len(),
		metadata.mtime(),
		metadata.mtime_nsec(),
		metadata.ctime(),
		metadata.ctime_nsec(),
		metadata.mode(),
	);
	Some(state)
}

// Get the time of the last change to a file's contents or metadata.
fn changed_at(metadata: &fs::Metadata) -> Option<SystemTime> {
	let seconds = u64::try_from(metadata.ctime()).ok()?;
	let nanoseconds = u32::try_from(metadata.ctime_nsec()).ok()?;
	UNIX_EPOCH.checked_add(Duration::new(seconds, nanoseconds))
}

// Whether an answer has a local token for its artifact, without which the server searches its index to authorize the artifact, and every token of the answer is valid for longer than the margin.
fn is_valid(artifact: &tg::Referent<tg::artifact::Id>, now: SystemTime) -> bool {
	let resource = tg::Id::from(artifact.node.clone());
	if !artifact
		.options
		.tokens
		.local_authorization()
		.iter()
		.any(|token| token.body.resource == resource)
	{
		return false;
	}
	let Some(expires_at) = artifact
		.options
		.tokens
		.iter()
		.flat_map(|(_, entry)| &entry.authorization)
		.map(|token| token.body.expires_at)
		.min()
	else {
		return false;
	};
	let Some(deadline) = now
		.checked_add(EXPIRATION_MARGIN)
		.and_then(|deadline| deadline.duration_since(UNIX_EPOCH).ok())
		.and_then(|deadline| i64::try_from(deadline.as_secs()).ok())
	else {
		return false;
	};
	deadline < expires_at
}

// Remove the entries that no invocation has written for a while, at most once in each interval, so that the entries of paths that no longer exist do not accumulate.
fn prune(directory: &Path, now: SystemTime) {
	let marker = directory.join(PRUNED);
	let pruned = fs::metadata(&marker).and_then(|metadata| metadata.modified());
	if pruned.is_ok_and(|pruned| pruned + PRUNE_INTERVAL > now) {
		return;
	}
	let touched = fs::File::create(&marker).and_then(|file| file.set_modified(now));
	if touched.is_err() {
		return;
	}
	let Ok(entries) = fs::read_dir(directory) else {
		return;
	};
	for entry in entries.flatten() {
		if entry.file_name() == PRUNED {
			continue;
		}
		let Ok(metadata) = entry.metadata() else {
			continue;
		};
		if metadata.is_file()
			&& metadata
				.modified()
				.is_ok_and(|modified| modified + PRUNE_AGE < now)
		{
			fs::remove_file(entry.path()).ok();
		}
	}
}
