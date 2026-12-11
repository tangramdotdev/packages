use {
	super::{Attempts, Decision, decide, run_with},
	crate::driver,
	std::{collections::BTreeSet, path::PathBuf, sync::Mutex},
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

#[test]
fn a_process_that_succeeds_is_accepted() {
	assert_eq!(decide(&outcome(0, false), true), Decision::Accept);
}

#[test]
fn a_process_that_fails_to_run_runs_again() {
	assert_eq!(decide(&outcome(1, true), true), Decision::Retry);
}

#[test]
fn a_process_whose_input_is_unavailable_runs_again() {
	assert_eq!(
		decide(&outcome(driver::UNAVAILABLE, false), true),
		Decision::Retry
	);
}

#[test]
fn a_compilation_error_is_accepted() {
	assert_eq!(decide(&outcome(1, false), true), Decision::Accept);
	assert_eq!(decide(&outcome(101, false), true), Decision::Accept);
}

#[test]
fn an_invocation_that_cannot_run_again_accepts_every_outcome() {
	for outcome in [
		outcome(1, true),
		outcome(driver::UNAVAILABLE, false),
		outcome(0, false),
	] {
		assert_eq!(decide(&outcome, false), Decision::Accept);
	}
}

#[tokio::test]
async fn an_invocation_whose_input_was_unavailable_runs_again_without_the_records_that_it_used() {
	let attempts = Mutex::new(Attempts::new());
	let runs = Mutex::new(Vec::new());
	let run = async || {
		let mut attempts = attempts.lock().unwrap();
		let first = !attempts.retrying;
		assert_eq!(attempts.can_retry(), first);
		let bypassed = ["a", "b", "c"]
			.into_iter()
			.filter(|name| attempts.bypassed.contains(&PathBuf::from(name)))
			.collect::<Vec<_>>();
		runs.lock().unwrap().push(bypassed);
		if first {
			attempts.used.insert(PathBuf::from("a"));
			attempts.used.insert(PathBuf::from("b"));
			attempts.unavailable = true;
			return Err(tg::error!("an input of the process was unavailable"));
		}
		Ok(())
	};
	run_with(&attempts, run).await.unwrap();
	assert_eq!(*runs.lock().unwrap(), vec![vec![], vec!["a", "b"]]);
	assert!(attempts.lock().unwrap().used.is_empty());
}

#[tokio::test]
async fn an_invocation_runs_again_once() {
	let attempts = Mutex::new(Attempts::new());
	let runs = Mutex::new(0);
	let run = async || {
		*runs.lock().unwrap() += 1;
		attempts.lock().unwrap().unavailable = true;
		Err(tg::error!("an input of the process was unavailable"))
	};
	assert!(run_with(&attempts, run).await.is_err());
	assert_eq!(*runs.lock().unwrap(), 2);
}

#[tokio::test]
async fn an_invocation_that_failed_otherwise_does_not_run_again() {
	let attempts = Mutex::new(Attempts::new());
	let runs = Mutex::new(0);
	let run = async || {
		*runs.lock().unwrap() += 1;
		attempts.lock().unwrap().used.insert(PathBuf::from("a"));
		Err(tg::error!("failed to check in the output"))
	};
	assert!(run_with(&attempts, run).await.is_err());
	assert_eq!(*runs.lock().unwrap(), 1);
	assert_eq!(
		attempts.lock().unwrap().bypassed,
		BTreeSet::<PathBuf>::new()
	);
}

#[test]
fn an_invocation_that_does_not_run_through_run_cannot_run_again() {
	assert!(!Attempts::new().can_retry());
}
