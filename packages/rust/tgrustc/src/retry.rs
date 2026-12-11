use crate::record;
use futures::future;
use std::{
	collections::BTreeMap,
	path::PathBuf,
	sync::{
		Mutex,
		atomic::{AtomicBool, Ordering},
	},
};
use tangram_client::prelude::*;

#[cfg(test)]
mod tests;

// The records whose artifacts this invocation used, with the artifacts, so that the invocation verifies that the server stores them if its process fails.
static RECORDED: Mutex<Vec<(PathBuf, tg::Referent<tg::artifact::Id>)>> = Mutex::new(Vec::new());

// Whether this invocation can run again after a failure, which it cannot once it has reported to Cargo or its process has run.
static RETRYABLE: AtomicBool = AtomicBool::new(true);

// Whether this invocation runs again after a failure.
static RETRYING: AtomicBool = AtomicBool::new(false);

// Whether this invocation found a recorded artifact that the server does not store, so that it runs again.
static STALE: AtomicBool = AtomicBool::new(false);

// What an invocation does after a process that it spawned finishes.
#[derive(Debug, PartialEq)]
pub enum Decision {
	Accept,
	Verify,
}

// Run an invocation of the proxy, and run it once more if it failed after it found that the server does not store an artifact that the record of an output named, which the server removed or another server never had, with the records of those artifacts forgotten.
pub async fn run(run: impl AsyncFn() -> tg::Result<()>) -> tg::Result<()> {
	let error = match run().await {
		Ok(()) => return Ok(()),
		Err(error) => error,
	};
	if !STALE.load(Ordering::Relaxed) {
		return Err(error);
	}
	RETRYING.store(true, Ordering::Relaxed);
	RECORDED.lock().unwrap().clear();
	eprintln!(
		"tgrustc: running again after a failure with a recorded artifact that the server does not store: {}",
		error.trace()
	);
	run().await
}

// Note that this invocation used the artifact that a record names.
pub fn set_used(record: PathBuf, artifact: tg::Referent<tg::artifact::Id>) {
	RECORDED.lock().unwrap().push((record, artifact));
}

// Decide what an invocation does after a process that it spawned finishes. An invocation that can run again verifies its recorded artifacts if the process failed to run or exited with a failure, because an artifact that the server does not store makes a process fail either way: without the VFS before it runs, and with the VFS when it reads the artifact.
pub fn decide(outcome: &tg::process::Outcome, can_retry: bool) -> Decision {
	if can_retry && (outcome.error.is_some() || outcome.exit != 0) {
		Decision::Verify
	} else {
		Decision::Accept
	}
}

// Whether this invocation can run again after a failure, because it used a recorded artifact, has not run again, and has not reported to Cargo or run a process.
pub fn can_retry() -> bool {
	RETRYABLE.load(Ordering::Relaxed)
		&& !RETRYING.load(Ordering::Relaxed)
		&& !RECORDED.lock().unwrap().is_empty()
}

// Whether this invocation runs again after a failure, so that it spawns its process again instead of taking the failure from the cache.
pub fn retrying() -> bool {
	RETRYING.load(Ordering::Relaxed)
}

// Prevent this invocation from running again, because it has reported to Cargo or its process has run.
pub fn disable_retry() {
	RETRYABLE.store(false, Ordering::Relaxed);
}

// Fail if the server does not store an artifact that this invocation took from the record of an output, after forgetting the records that named it, so that the invocation runs again and checks in those outputs instead of reporting a failure that the missing artifact caused.
pub async fn verify() -> tg::Result<()> {
	let recorded = std::mem::take(&mut *RECORDED.lock().unwrap());
	let missing = verify_with(recorded, is_stored).await?;
	let Some(id) = missing.first() else {
		return Ok(());
	};
	STALE.store(true, Ordering::Relaxed);
	Err(tg::error!(
		%id,
		count = %missing.len(),
		"the server does not store an artifact that an earlier compilation recorded"
	))
}

// Whether the server that the client connects to stores an artifact in its own store and the tokens authorize reading it, because a process reads its artifacts from that store. Get the object, which the server reads from its store, so that an object that an earlier invocation stored is found before the server indexes it.
pub async fn is_stored(
	id: &tg::artifact::Id,
	tokens: &tg::authorization::Tokens,
) -> tg::Result<bool> {
	let location = tg::Location::Local(tg::location::Local { region: None });
	let arg = tg::object::get::Arg {
		location: Some(location.into()),
		tokens: tokens.clone(),
		..Default::default()
	};
	let instance = tg::try_instance().ok_or_else(|| tg::error!("the client is not initialized"))?;
	let output = instance.try_get_object(&id.clone().into(), arg).await?;
	Ok(output.is_some())
}

// Ask whether the server stores each recorded artifact concurrently, forget the records of each artifact that it does not store, and return those artifacts.
async fn verify_with(
	recorded: Vec<(PathBuf, tg::Referent<tg::artifact::Id>)>,
	is_stored: impl AsyncFn(&tg::artifact::Id, &tg::authorization::Tokens) -> tg::Result<bool>,
) -> tg::Result<Vec<tg::artifact::Id>> {
	// Group the records by the artifact and the tokens that they name, so that the proxy asks once for each.
	let mut artifacts = BTreeMap::<_, Vec<_>>::new();
	for (record, artifact) in recorded {
		artifacts
			.entry((artifact.node, artifact.options.tokens))
			.or_default()
			.push(record);
	}
	let stored =
		future::try_join_all(artifacts.keys().map(|(id, tokens)| is_stored(id, tokens))).await?;

	// Forget the records of each artifact that the server does not store, so that a later compilation checks in their outputs again.
	let mut missing = Vec::new();
	for (((id, _), records), stored) in artifacts.into_iter().zip(stored) {
		if stored {
			continue;
		}
		for record in records {
			record::forget(&record);
		}
		missing.push(id);
	}

	Ok(missing)
}
