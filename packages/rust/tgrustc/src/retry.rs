use crate::driver;
use std::{
	collections::BTreeSet,
	path::{Path, PathBuf},
	sync::Mutex,
};
use tangram_client::prelude::*;

#[cfg(test)]
mod tests;

// The attempts of this invocation.
static ATTEMPTS: Mutex<Attempts> = Mutex::new(Attempts::new());

// The state of the attempts of an invocation, which runs again once if an input of its process was unavailable, as when the server does not store an artifact that the record of an output named.
#[derive(Debug)]
struct Attempts {
	// The outputs whose records this attempt does not use, because an earlier attempt used them.
	bypassed: BTreeSet<PathBuf>,

	// Whether the invocation can run again, which it can only through `run`, until it reports to Cargo or runs a process.
	retryable: bool,

	// Whether this attempt runs again after an earlier one.
	retrying: bool,

	// Whether a process of this attempt failed because an input was unavailable.
	unavailable: bool,

	// The outputs whose records this attempt used.
	used: BTreeSet<PathBuf>,
}

// What an invocation does after a process that it spawned finishes.
#[derive(Debug, PartialEq)]
pub enum Decision {
	Accept,
	Retry,
}

// Run an invocation of the proxy, and run it once more if an input of its process was unavailable, checking in the outputs whose records it used from the disk and spawning the process again.
pub async fn run(run: impl AsyncFn() -> tg::Result<()>) -> tg::Result<()> {
	run_with(&ATTEMPTS, run).await
}

// Note that this invocation used the record of an output.
pub fn set_used(path: PathBuf) {
	ATTEMPTS.lock().unwrap().used.insert(path);
}

// Whether this invocation does not use the record of an output, because an earlier attempt used it.
pub fn bypasses(path: &Path) -> bool {
	ATTEMPTS.lock().unwrap().bypassed.contains(path)
}

// Decide what an invocation does after a process that it spawned finishes. Run again if an input of the process was unavailable, which the runner reports as an error before the process runs without the VFS, and the driver reports with its status for an unavailable input with the VFS, also when the server returns the process from its cache. Accept every other outcome, such as an error that rustc reports.
pub fn decide(outcome: &tg::process::Outcome, can_retry: bool) -> Decision {
	let unavailable = outcome.error.is_some() || outcome.exit == driver::UNAVAILABLE;
	if can_retry && unavailable {
		Decision::Retry
	} else {
		Decision::Accept
	}
}

// Whether this invocation can run again, because it runs through `run`, has not run again, and has not reported to Cargo or run a process. A build script's runner cannot.
pub fn can_retry() -> bool {
	ATTEMPTS.lock().unwrap().can_retry()
}

// Whether this invocation runs again, so that it spawns its process again instead of taking the failure from the cache.
pub fn retrying() -> bool {
	ATTEMPTS.lock().unwrap().retrying
}

// Prevent this invocation from running again, because it has reported to Cargo or its process has run.
pub fn disable_retry() {
	ATTEMPTS.lock().unwrap().retryable = false;
}

// Get the error of a process whose input was unavailable, and note it, so that the invocation runs again.
pub fn unavailable(process: &tg::process::Id, outcome: &tg::process::Outcome) -> tg::Error {
	ATTEMPTS.lock().unwrap().unavailable = true;
	if let Some(error) = outcome.error.clone() {
		tg::error!(!error, process = %process, "the process failed to run")
	} else {
		tg::error!(
			process = %process,
			exit = %outcome.exit,
			"an input of the process was unavailable"
		)
	}
}

impl Attempts {
	const fn new() -> Self {
		Self {
			bypassed: BTreeSet::new(),
			retryable: false,
			retrying: false,
			unavailable: false,
			used: BTreeSet::new(),
		}
	}

	fn can_retry(&self) -> bool {
		self.retryable && !self.retrying
	}

	// Start the next attempt, which does not use the records that this attempt used, if an input of a process of this attempt was unavailable.
	fn next(&mut self) -> bool {
		if !self.unavailable || self.retrying {
			return false;
		}
		let used = std::mem::take(&mut self.used);
		self.bypassed.extend(used);
		self.retrying = true;
		self.unavailable = false;
		true
	}
}

// Run an invocation with the state of its attempts.
async fn run_with(
	attempts: &Mutex<Attempts>,
	run: impl AsyncFn() -> tg::Result<()>,
) -> tg::Result<()> {
	attempts.lock().unwrap().retryable = true;
	let error = match run().await {
		Ok(()) => return Ok(()),
		Err(error) => error,
	};
	if !attempts.lock().unwrap().next() {
		return Err(error);
	}
	eprintln!(
		"tgrustc: running again after an input of the compilation was unavailable: {}",
		error.trace()
	);
	run().await
}
