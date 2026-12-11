use crate::{
	args::{self, Args},
	caller, checkout, driver, early, launcher, record, retry, source,
};
use futures::{FutureExt as _, StreamExt as _, future};
use std::{
	borrow::Cow,
	collections::{BTreeMap, BTreeSet},
	io::Write as _,
	path::{Path, PathBuf},
	sync::Mutex,
	time::{Duration, Instant},
};
use tangram_client::prelude::*;
use tokio::io::AsyncWriteExt;

#[cfg(test)]
mod tests;

struct DepfilePaths {
	directories: Vec<(String, PathBuf)>,
	relative_out_dir: Option<(String, String)>,
}

// A process that the proxy spawned, with the ID of its command and its outcome.
pub(crate) struct Spawned {
	pub(crate) cached: bool,
	pub(crate) command_id: tg::command::Id,
	pub(crate) outcome: tg::process::Outcome,
	pub(crate) process_id: tg::process::Id,
}

// The phases of one wrapper invocation. `prepare` is the check-ins and the arg
// and env rewriting before the spawn; `materialize` is the checkout after it.
#[derive(Default)]
struct Timing {
	materialize: Duration,
	prepare: Duration,
	spawn: Duration,
}

fn emit_proxy_complete(
	display_name: &str,
	cached: bool,
	timing: &Timing,
	process_id: &tg::process::Id,
	command_id: &tg::command::Id,
) {
	let prepare_ms = timing.prepare.as_millis();
	let elapsed_ms = timing.spawn.as_millis();
	let materialize_ms = timing.materialize.as_millis();
	eprintln!(
		"proxy_complete crate_name={display_name} cached={cached} prepare_ms={prepare_ms} elapsed_ms={elapsed_ms} materialize_ms={materialize_ms} process_id={process_id} command_id={command_id}"
	);
}

pub async fn run(args: &Args) -> tg::Result<()> {
	let run_start = Instant::now();
	let cwd = std::env::current_dir().map_err(|error| tg::error!("failed to read cwd: {error}"))?;
	// Scope the source to the crate's directory and the files that it includes from elsewhere in the Cargo source, so that a sibling crate's edits do not change this crate's key. Fall back to the current directory when Cargo is absent.
	let manifest_dir = std::env::var_os("CARGO_MANIFEST_DIR").map(PathBuf::from);
	let source = async {
		// Give a compilation that reads no source file outside of a crate, such as Cargo's probe of the compiler, an empty source, because the current directory can be a whole workspace.
		if manifest_dir.is_none() && !args.reads_source() {
			return source::empty(&cwd).await;
		}
		let source_dir = manifest_dir.unwrap_or_else(|| cwd.clone());

		// Scope a build script's source further, to the files that rustc reads to compile it, so that an edit to another file in the crate's directory does not change its key.
		if args.is_build_script() {
			source::checkin_build_script(&source_dir, args, &cwd).await
		} else {
			source::checkin(&source_dir).await
		}
	};
	let (source, executable) = future::try_join(source, driver()).await?;

	let (mut env, toolchain_artifact, files) = build_env(&args.rustc, &source).await?;
	let host_dirs = host_dirs(&env, &source, files);

	// When the runner is in use, link a build script with a Tangram wrapper even when the build links its other executables without one, so that the build script runs in the runner's sandbox.
	let build_script =
		std::env::var_os("TGRUSTC_PROXY_BUILD_SCRIPTS").is_some() && args.is_build_script();
	if build_script {
		env.remove("TANGRAM_LINKER_PASSTHROUGH");
	}

	let spawn_args = build_spawn_args(
		&args.passthrough,
		&toolchain_artifact,
		&source.artifact,
		&source.directory,
		&cwd,
		std::env::var_os("TGRUSTC_HOST_CARGO").is_some(),
		args.links(),
	)
	.await?;

	let excluded = exclude_env(args, &mut env)?;

	// Name the source in the records of the crate's metadata and library, which name the source as their dependency, so that a later compilation can create the source again if the server no longer stores it.
	let recorded = source.origin.clone().map(|origin| record::Source {
		id: source.artifact.id(),
		origin,
		package: package(),
	});

	let name = args
		.crate_name
		.as_deref()
		.map_or_else(|| "rustc".to_owned(), |c| format!("rustc {c}"));
	let process_arg = tg::process::Arg {
		args: spawn_args,
		env,
		executable: Some(executable),
		host: Some(crate::host().to_owned()),
		name: Some(name),
		retry: retry::retrying() || std::env::var("TGRUSTC_RETRY").is_ok_and(|value| value == "1"),
		sandbox: Some(tg::process::SandboxArg::Bool(true)),
		stderr: tg::process::Stdio::Log,
		stdin: tg::process::Stdio::Null,
		stdout: tg::process::Stdio::Log,
		..Default::default()
	};

	// Everything up to here is preparation: the source and driver check-ins,
	// and the arg and env rewriting.
	let mut timing = Timing {
		prepare: run_start.elapsed(),
		..Timing::default()
	};

	// Materialize the metadata and report it to Cargo while the compilation runs, so that Cargo starts the crate's dependents before rustc generates code, as it does for a compilation that it runs itself.
	let early = args
		.out_dir
		.as_ref()
		.filter(|_| args.emits_metadata())
		.map(|out_dir| Early::new(PathBuf::from(out_dir), recorded.clone()));

	let spawn_start = Instant::now();
	let Spawned {
		cached,
		command_id,
		outcome,
		process_id,
	} = spawn_excluding_with(process_arg, excluded, env_deps, early.as_ref()).await?;
	timing.spawn = spawn_start.elapsed();
	let display_name = display_crate_name(args.crate_name.as_deref());

	// A failed compile materializes nothing and `process_output_or_exit` does
	// not return, so emit the timing before it.
	if outcome.exit != 0 {
		emit_proxy_complete(&display_name, cached, &timing, &process_id, &command_id);
	}

	let output_dir = process_output_or_exit(outcome, &process_id, "the sandbox").await?;

	// Materialize the outputs before forwarding the logs. Cargo starts the crate's dependents when rustc's stderr reports the metadata, and a dependent that starts before the outputs are in place reads an incomplete `-L dependency=` directory.
	let materialize_start = Instant::now();
	let reported = early.as_ref().and_then(Early::reported);
	if let Some(out_dir) = &args.out_dir {
		materialize_outputs(
			&output_dir,
			Path::new(out_dir),
			&host_dirs,
			reported.as_ref(),
			recorded.as_ref(),
		)
		.await?;
		// Leave a launcher in place of a build script's executable, so that Cargo runs the build script through the runner.
		if build_script {
			launcher::install(Path::new(out_dir), args)?;
		}
	}
	timing.materialize = materialize_start.elapsed();

	emit_proxy_complete(&display_name, cached, &timing, &process_id, &command_id);

	// Leave out rustc's report of the metadata if the proxy already reported it, so that Cargo receives it once.
	forward_logs_inner(&output_dir, &[], reported.is_some()).await?;

	Ok(())
}

// The metadata of a compilation that the proxy materializes and reports to Cargo while the compilation runs.
pub(crate) struct Early {
	out_dir: PathBuf,
	reported: Mutex<Option<(String, tg::Artifact)>>,
	source: Option<record::Source>,
}

impl Early {
	fn new(out_dir: PathBuf, source: Option<record::Source>) -> Self {
		Self {
			out_dir,
			reported: Mutex::new(None),
			source,
		}
	}

	// Get the name and the artifact of the metadata that the proxy reported.
	fn reported(&self) -> Option<(String, tg::Artifact)> {
		self.reported.lock().unwrap().clone()
	}

	// Materialize the metadata that the driver reported and report it to Cargo, unless the proxy has reported the metadata already or will spawn the compilation again with variables that it left out, which can change the metadata.
	async fn report(&self, report: early::Report, excluded: &tg::value::Map) -> tg::Result<()> {
		if self.reported.lock().unwrap().is_some() {
			return Ok(());
		}
		if !caller::needed(excluded, report.env.as_ref(), false).is_empty() {
			return Ok(());
		}
		let artifact = tg::Artifact::with_referent(report.artifact);
		let directory =
			tg::Directory::with_entries([(report.name.clone(), artifact.clone())].into());
		directory.store().await?;
		checkout::entries(&directory, &self.out_dir, false).await?;
		let path = self.out_dir.join(&report.name);

		// Record the metadata, unless the record cannot be written, as in a read-only directory, because a record only saves a later check-in.
		record::write(&path, &artifact, self.source.as_ref()).ok();
		self.reported
			.lock()
			.unwrap()
			.replace((report.name, artifact));

		// Report the metadata to Cargo, which starts the crate's dependents, so that the invocation does not run again.
		retry::disable_retry();
		let mut stderr = std::io::stderr().lock();
		writeln!(stderr, "{}", early::metadata_notification(&path))
			.and_then(|()| stderr.flush())
			.map_err(|error| tg::error!(!error, "failed to report the metadata"))?;
		Ok(())
	}

	// Read the reports on the stdout of a running process until the process finishes.
	async fn read(
		&self,
		process: &tg::Process,
		excluded: &tg::value::Map,
		mut finished: tokio::sync::oneshot::Receiver<()>,
	) {
		let options = tg::process::stdio::read::Options {
			streams: vec![tg::process::stdio::Stream::Stdout],
			..Default::default()
		};
		let Ok(Some(mut stream)) = process.try_read_stdio(options).await else {
			return;
		};
		let mut buffer = Vec::new();
		loop {
			let future::Either::Left((Some(Ok(chunk)), _)) =
				future::select(stream.next(), &mut finished).await
			else {
				return;
			};
			buffer.extend_from_slice(&chunk.bytes);
			while let Some(position) = buffer.iter().position(|byte| *byte == b'\n') {
				let line = buffer.drain(..=position).collect::<Vec<_>>();
				let Some(report) = std::str::from_utf8(&line)
					.ok()
					.and_then(early::Report::parse)
				else {
					continue;
				};
				if let Err(error) = self.report(report, excluded).await {
					eprintln!(
						"tgrustc: failed to report the metadata early: {}",
						error.trace()
					);
				}
			}
		}
	}
}

// Leave the variables that the build tracks and the caller's variables of a host build out of a compilation, and return the values that it held for them. Leave them out only of a compilation that writes its dependency information to its output directory, because the proxy reads there which of the variables the compilation reads, so that it can give them back.
fn exclude_env(args: &Args, env: &mut tg::value::Map) -> tg::Result<tg::value::Map> {
	if !args.emits_dep_info() {
		return Ok(tg::value::Map::new());
	}
	let mut excluded = caller::exclude_tracked(env, &caller::tracked());
	let Some(mut caller) = caller::read() else {
		return Ok(excluded);
	};

	// Keep the variables that the package's build script sets for the compilation, because their values can be the caller's.
	if let Some(out_dir) = std::env::var_os("OUT_DIR") {
		for name in caller::build_script_env(Path::new(&out_dir)) {
			caller.remove(&name);
		}
	}

	// Leave out the caller's variables.
	let caller = caller::exclude(env, &caller, |name| std::env::var_os(name))?;
	excluded.extend(caller);

	Ok(excluded)
}

// Spawn a process without the excluded variables, then again with the ones that `read` finds that it reads in its outcome, such as the names in a compilation's dependency information, which rustc also writes when the compilation fails, or with all of them if `read` finds nothing or the process failed without reading one. Return the last spawn, whose output the caller uses, as a cache hit only if every spawn was one.
pub(crate) async fn spawn_excluding(
	arg: tg::process::Arg,
	excluded: tg::value::Map,
	read: impl AsyncFn(&tg::process::Outcome) -> tg::Result<Option<BTreeSet<String>>>,
) -> tg::Result<Spawned> {
	spawn_excluding_with(arg, excluded, read, None).await
}

// Spawn a process as `spawn_excluding` does, and report the metadata that the process reports while it runs.
async fn spawn_excluding_with(
	mut arg: tg::process::Arg,
	mut excluded: tg::value::Map,
	read: impl AsyncFn(&tg::process::Outcome) -> tg::Result<Option<BTreeSet<String>>>,
	early: Option<&Early>,
) -> tg::Result<Spawned> {
	let mut cached = true;
	loop {
		let early = early.map(|early| (early, &excluded));
		let mut spawned = spawn_with(arg.clone(), early).boxed().await?;
		append_spawn_log(&spawned.process_id);

		// Fail if an input of the process was unavailable, so that the invocation runs again with the outputs whose records it used checked in from the disk, and the server runs the process again instead of returning the failure. Otherwise, do not run the invocation again once a process has run.
		match retry::decide(&spawned.outcome, retry::can_retry()) {
			retry::Decision::Accept => {},
			retry::Decision::Retry => {
				return Err(retry::unavailable(&spawned.process_id, &spawned.outcome));
			},
		}
		retry::disable_retry();

		cached &= spawned.cached;
		spawned.cached = cached;
		if excluded.is_empty() {
			return Ok(spawned);
		}
		let read = read(&spawned.outcome).await?;
		let failed = spawned.outcome.exit != 0;
		let names = caller::needed(&excluded, read.as_ref(), failed);
		if names.is_empty() {
			return Ok(spawned);
		}
		for name in names {
			if let Some(value) = excluded.remove(&name) {
				arg.env.insert(name, value);
			}
		}
	}
}

// Spawn a process and wait for it, getting its command while it runs, and read the reports of its metadata while it runs, unless it is a cache hit, whose outputs are all ready.
async fn spawn_with(
	arg: tg::process::Arg,
	early: Option<(&Early, &tg::value::Map)>,
) -> tg::Result<Spawned> {
	let process: tg::Process =
		tg::Process::spawn(arg, tg::process::spawn::Options::default()).await?;
	let process_id = process.id().unwrap_right().clone();
	let cached = process.cached().unwrap_or(false);
	let wait = future::try_join(
		process.command(),
		process.wait(tg::process::wait::Options::default()),
	);
	let (command, outcome) = match early.filter(|_| !cached) {
		Some((early, excluded)) => {
			let (finished, receiver) = tokio::sync::oneshot::channel();
			let wait = async move {
				let output = wait.await;
				let _ = finished.send(());
				output
			};
			let (output, ()) = future::join(wait, early.read(&process, excluded, receiver)).await;
			output?
		},
		None => wait.await?,
	};
	let command_id = match command {
		tg::Either::Left(command) => command.id()?,
		tg::Either::Right(command) => command.id(),
	};
	let spawned = Spawned {
		cached,
		command_id,
		outcome,
		process_id,
	};
	Ok(spawned)
}

pub(crate) async fn driver() -> tg::Result<tg::command::Executable> {
	let self_exe = std::env::current_exe()
		.map_err(|error| tg::error!("failed to read current_exe: {error}"))?;
	let driver_artifact = tg::Artifact::with_referent(checkin(&self_exe).await?.artifact);
	let executable: tg::command::Executable = driver_artifact
		.try_unwrap_file()
		.map_err(|_| tg::error!("the driver artifact must be a file"))?
		.into();
	Ok(executable)
}

// Get the host directories of the artifacts that the sandbox reads its source and the build script's output from, so that the depfiles name them by their host paths.
fn host_dirs(
	env: &tg::value::Map,
	source: &source::Source,
	files: Vec<(String, PathBuf)>,
) -> DepfilePaths {
	let id = source.artifact.id();
	let mut directories = vec![(id.to_string(), source.directory.clone())];
	directories.extend(files);
	if let Some(out_dir) = std::env::var_os("OUT_DIR") {
		let out_dir = PathBuf::from(out_dir);
		if let Some((_, relative)) = &source.relative_out_dir {
			directories.push((format!("{id}/{}", source::OUT_DIR_NAME), out_dir.clone()));
			if let Some(path) = &source.path {
				directories.push((
					format!("{id}/{}/{relative}", path.display()),
					out_dir.clone(),
				));
			}
		}
		if let Some(tg::Value::Template(template)) = env.get("OUT_DIR")
			&& let [tg::template::Component::Artifact(artifact)] = template.components.as_slice()
		{
			directories.push((artifact.id().to_string(), out_dir));
		}
	}

	// Replace the generated directory's aliases before the source root that contains them.
	directories.sort_by_key(|(path, _)| std::cmp::Reverse(path.len()));
	let relative_out_dir = source.relative_out_dir.clone();

	DepfilePaths {
		directories,
		relative_out_dir,
	}
}

// The sandbox env, with the toolchain artifact that provides rustc.
async fn build_env(
	rustc: &str,
	source: &source::Source,
) -> tg::Result<(tg::value::Map, tg::Artifact, Vec<(String, PathBuf)>)> {
	// Retain the existing filter's distinction between host strings and typed values.
	// Recover paths from the live strings so shell overrides take effect.
	let mut env = tg::process::env::env()?;
	// Remove the runner's filtered workspace, which only build scripts read, so that it does not vary every compilation.
	env.remove("TGRUSTC_RUNNER_WORKSPACE");
	// Remove the path of the proxy, which only a build script's launcher reads.
	env.remove("TGRUSTC_PROXY_BUILD_SCRIPTS");
	// Remove the denied variables that hold host strings before the rewrites below.
	remove_denied_strings(&mut env);
	let variables = env
		.iter()
		.filter(|(name, value)| {
			let skipped = *name == "OUT_DIR"
				|| name.starts_with("CARGO_MANIFEST_")
				|| matches!(
					name.as_str(),
					"TGRUSTC_SANDBOX_SDK" | "TGRUSTC_SANDBOX_TOOLCHAIN"
				);
			let denied = is_denied_host_env(name) && !matches!(value, tg::Value::Template(_));
			!skipped && !denied
		})
		.filter_map(|(name, _)| Some((name.clone(), std::env::var(name).ok()?)))
		.collect::<Vec<_>>();
	let values = future::try_join_all(variables.iter().map(|(name, raw)| async move {
		let value = proxy::environment_value(name, raw, template_from_path).await?;
		Ok::<_, tg::Error>((name.clone(), value))
	}));

	// Check in the artifacts that the variables name, `OUT_DIR`, the toolchain, and the SDK concurrently.
	let (values, out_dir, toolchain_artifact, sdk) = future::try_join4(
		values,
		dir_env_value("OUT_DIR"),
		resolve_toolchain(rustc),
		checkin_env_artifact("TGRUSTC_SANDBOX_SDK"),
	)
	.await?;
	env.extend(values);
	if let Some(out_dir) = out_dir {
		env.insert("OUT_DIR".to_owned(), out_dir);
	}
	if let Ok(out_dir) = std::env::var("OUT_DIR") {
		rewrite_dir_references(&mut env, "OUT_DIR", &out_dir);
	}
	// Cargo populates these with paths embedding the outer cargo-sandbox's
	// source artifact id, which varies per `cargo.build`. Re-anchor on the
	// crate's source so they depend only on that source.
	override_manifest_env(&mut env, source);
	// Replace the crate's host source directory inside the other variables with its source artifact, so that a path into the crate's source that a build script exports with `cargo:rustc-env`, such as v8's `RUSTY_V8_SRC_BINDING_PATH` when Cargo runs on the host, resolves in the sandbox.
	if let Ok(manifest_dir) = std::env::var("CARGO_MANIFEST_DIR") {
		rewrite_dir_references(&mut env, "CARGO_MANIFEST_DIR", &manifest_dir);
	}
	// Replace the path to `OUT_DIR` relative to the crate's directory with the path to it relative to the crate's directory in the sandbox's source, so that a macro that resolves the path against the manifest directory finds `OUT_DIR`.
	if let Some((host, sandbox)) = &source.relative_out_dir {
		rewrite_relative_out_dir(&mut env, host, sandbox);
	}
	let files = checkin_source_files(&mut env).await?;

	// `TGRUSTC_SANDBOX_SDK` provides a linker on PATH; final-binary crates
	// shell out to `cc` which the bare host env does not resolve.
	env.remove("TGRUSTC_SANDBOX_TOOLCHAIN");
	env.remove("TGRUSTC_SANDBOX_SDK");
	if let Some(sdk) = sdk {
		prepend_sdk_to_path(&mut env, sdk);
	}

	// Drop env vars that would poison the spawn key (host paths, locale,
	// jobserver fds) or leak unmapped state. Template values carry
	// content-addressed artifacts and pass through.
	env.retain(|key, value| is_allowed_sandbox_env(key, value));

	env.insert(
		"TGRUSTC_DRIVER".to_owned(),
		tg::Value::String("1".to_owned()),
	);

	Ok((env, toolchain_artifact, files))
}

// Check in each file of the Cargo source that a variable names by its host path, such as one that Cargo's configuration sets relative to the workspace, so that the path resolves in the sandbox. Return the path of each file in the sandbox's store and its host path.
pub(crate) async fn checkin_source_files(
	env: &mut tg::value::Map,
) -> tg::Result<Vec<(String, PathBuf)>> {
	let Some(source_dir) = std::env::var_os("TGRUSTC_SOURCE_DIR").map(PathBuf::from) else {
		return Ok(Vec::new());
	};
	let mut files = Vec::new();
	for (name, value) in env.iter_mut() {
		let tg::Value::String(string) = value else {
			continue;
		};
		if is_denied_host_env(name) || is_test_executable(name) {
			continue;
		}
		let path = PathBuf::from(&*string);
		let Some((artifact, subpath)) = source::checkin_file(&path, &source_dir).await? else {
			continue;
		};
		let subpath = format!("/{}", subpath.display());
		files.push((format!("{}{subpath}", artifact.id()), path));
		let template = tg::Template::with_components([
			tg::template::Component::Artifact(artifact),
			tg::template::Component::String(subpath),
		]);
		*value = tg::Value::Template(template);
	}

	Ok(files)
}

// Whether a variable names an executable that a test runs. The test runs the executable on the host, and Cargo can replace the executable without compiling the test again.
fn is_test_executable(name: &str) -> bool {
	name.starts_with("CARGO_BIN_EXE_")
}

async fn resolve_toolchain(rustc: &str) -> tg::Result<tg::Artifact> {
	// `TGRUSTC_SANDBOX_TOOLCHAIN` is set by `cargo.run` to swap the host's
	// rustup toolchain for a wrapped tangram-managed one. When unset (the
	// `cargo.build` path), the host rustc is already wrapped.
	if let Some(artifact) = checkin_env_artifact("TGRUSTC_SANDBOX_TOOLCHAIN").await? {
		return Ok(artifact);
	}
	let rustc_path = resolve_rustc(rustc)?;
	let toolchain_dir = rustc_path
		.parent()
		.and_then(Path::parent)
		.ok_or_else(|| {
			tg::error!(
				"cannot derive toolchain root from rustc path: {}",
				rustc_path.display()
			)
		})?
		.to_path_buf();
	Ok(tg::Artifact::with_referent(
		checkin(&toolchain_dir).await?.artifact,
	))
}

// `TGRUSTC_SPAWN_LOG` is read by `test-remote-cache.nu` to enumerate sandbox
// spawns without scraping the database; cache-hit spawns leave no fresh row.
fn append_spawn_log(process_id: &tg::process::Id) {
	let Ok(log_path) = std::env::var("TGRUSTC_SPAWN_LOG") else {
		return;
	};
	if let Ok(mut f) = std::fs::OpenOptions::new()
		.create(true)
		.append(true)
		.open(&log_path)
	{
		use std::io::Write;
		let _ = writeln!(f, "{process_id}");
	}
}

// Read the names of the variables that a compilation reads from the dependency information in its output, whether or not it succeeded, or return nothing if the output holds none.
async fn env_deps(outcome: &tg::process::Outcome) -> tg::Result<Option<BTreeSet<String>>> {
	let Some(output) = outcome
		.output
		.clone()
		.and_then(|output| output.try_unwrap_object().ok())
		.and_then(|object| object.try_unwrap_directory().ok())
	else {
		return Ok(None);
	};
	let Some(build) = output
		.try_get("build")
		.await?
		.and_then(|artifact| artifact.try_unwrap_directory().ok())
	else {
		return Ok(None);
	};
	let mut names = None;
	for (name, artifact) in build.entries().await? {
		if Path::new(&name)
			.extension()
			.is_none_or(|extension| extension != "d")
		{
			continue;
		}
		let Ok(file) = artifact.try_unwrap_file() else {
			continue;
		};
		let Some(dep_info) = source::parse_dep_info(&file.text().await?) else {
			return Ok(None);
		};
		names
			.get_or_insert_with(BTreeSet::new)
			.extend(dep_info.env.into_iter().map(|(name, _)| name));
	}
	Ok(names)
}

async fn materialize_outputs(
	output_dir: &tg::Directory,
	out_dir: &Path,
	host_dirs: &DepfilePaths,
	reported: Option<&(String, tg::Artifact)>,
	source: Option<&record::Source>,
) -> tg::Result<()> {
	let build = output_dir
		.get("build")
		.await?
		.try_unwrap_directory()
		.map_err(|_| tg::error!("expected build/ to be a directory"))?;

	// Leave the metadata that the proxy reported in place, because Cargo has started the crate's dependents, which can be reading it. Replace it if the output holds other metadata, as when the proxy spawned a failed compilation again with the variables that it left out, so that the metadata matches the library beside it.
	let mut stale = None;
	let materialized = match reported {
		Some((name, artifact)) => {
			let mut entries = build.entries().await?;
			if !remove_reported_metadata(&mut entries, name, artifact) {
				stale = Some(name);
			}
			let directory = tg::Directory::with_entries(entries);
			directory.store().await?;
			directory
		},
		None => build.clone(),
	};
	let (producer_store, consumer_store) = future::try_join(
		driver::store(output_dir),
		checkout::entries(&materialized, out_dir, false),
	)
	.await?;
	// Cargo's incremental fingerprint check `stat`s each depfile entry; the
	// sandbox-internal paths do not exist on the host, so without this rewrite
	// every rebuild reads as "stale: missing X".
	let depfiles = build
		.entries()
		.await?
		.into_keys()
		.filter(|name| {
			Path::new(name)
				.extension()
				.is_some_and(|extension| extension == "d")
		})
		.collect::<Vec<_>>();
	rewrite_depfile_paths(
		out_dir,
		&depfiles,
		host_dirs,
		&producer_store,
		&consumer_store,
	)
	.await?;

	// Record the artifact of each output file other than the depfiles, whose contents no longer match their artifacts, and the source of the metadata and the library. Skip a record that cannot be written, as in a read-only directory, because a record only saves a later check-in.
	for (name, artifact) in materialized.entries().await? {
		if artifact.is_file() && !depfiles.contains(&name) {
			let source = source.filter(|_| driver::is_library_output(&name));
			record::write(&out_dir.join(name), &artifact, source).ok();
		}
	}

	// Fail the compilation whose reported metadata was replaced, because Cargo started the crate's dependents with the metadata that the proxy reported, which the outputs no longer match.
	if let Some(name) = stale {
		return Err(tg::error!(
			%name,
			"the metadata that the proxy reported to Cargo differs from the metadata of the compilation's output, so build again"
		));
	}

	Ok(())
}

// Remove the metadata that the proxy reported from the outputs to materialize if the output holds the same metadata, and return whether it does. An output without the metadata has nothing to replace it with.
fn remove_reported_metadata(
	entries: &mut BTreeMap<String, tg::Artifact>,
	name: &str,
	artifact: &tg::Artifact,
) -> bool {
	let Some(output) = entries.get(name) else {
		return true;
	};
	if output.id() != artifact.id() {
		return false;
	}
	entries.remove(name);

	true
}

// Replace the sandbox path of each artifact in the depfiles that this compilation produced with its host directory, both in the paths of files and in the values of environment variables, such as `# env-dep:OUT_DIR=`, which Cargo compares with the values that it sets. Rewrite only this compilation's depfiles, because Cargo can share its output directory between compilations, and the directories of two compilations with the same contents are one artifact.
async fn rewrite_depfile_paths(
	out_dir: &Path,
	depfiles: &[String],
	host_dirs: &DepfilePaths,
	sandbox_store: &Path,
	store: &Path,
) -> tg::Result<()> {
	for depfile in depfiles {
		let path = out_dir.join(depfile);
		let contents = tokio::fs::read_to_string(&path).await.map_err(|error| {
			tg::error!(
				"failed to read the depfile {} for rewrite: {error}",
				path.display()
			)
		})?;
		let rewritten = rewrite_depfile_contents(&contents, host_dirs, sandbox_store, store);
		if rewritten != contents {
			tokio::fs::write(&path, rewritten).await.map_err(|error| {
				tg::error!(
					"failed to write rewritten depfile {}: {error}",
					path.display()
				)
			})?;
		}
	}
	Ok(())
}

// Escape each host directory as rustc escapes the paths of files in a depfile, or as it escapes the values of environment variables on its `# env-dep:` lines. Replace the sandbox's store last, so that the other artifacts are named by their paths in the host's store.
fn rewrite_depfile_contents(
	contents: &str,
	host_dirs: &DepfilePaths,
	sandbox_store: &Path,
	store: &Path,
) -> String {
	let sandbox_store = sandbox_store.display().to_string();
	let replacements = host_dirs
		.directories
		.iter()
		.map(|(id, host_dir)| (format!("{sandbox_store}/{id}"), host_dir.as_path()))
		.chain([(sandbox_store.clone(), store)])
		.map(|(sandbox_dir, host_dir)| {
			let host_dir = host_dir.display().to_string();
			let path = host_dir.replace(' ', "\\ ");
			let value = escape_depfile_env_value(&host_dir);
			let sandbox_path = sandbox_dir.replace(' ', "\\ ");
			let sandbox_value = escape_depfile_env_value(&sandbox_dir);
			(sandbox_path, sandbox_value, path, value)
		})
		.collect::<Vec<_>>();
	let mut output = String::with_capacity(contents.len());
	for line in contents.split_inclusive('\n') {
		let env = line.starts_with("# env-dep:");
		let mut line = line.to_owned();
		for (sandbox_path, sandbox_value, path, value) in &replacements {
			line = if env {
				line.replace(sandbox_value, value)
			} else {
				line.replace(sandbox_path, path)
			};
		}

		// Restore the manifest-relative environment values that Cargo compares with its build-script output.
		if env
			&& let Some((host, sandbox)) = &host_dirs.relative_out_dir
			&& let Some((name, value)) = line.split_once('=')
		{
			let sandbox = escape_depfile_env_value(sandbox);
			if let Some(suffix) = value.strip_prefix(&sandbox)
				&& (suffix.is_empty() || suffix == "\n" || suffix.starts_with('/'))
			{
				let host = escape_depfile_env_value(host);
				line = format!("{name}={host}{suffix}");
			}
		}
		output.push_str(&line);
	}

	output
}

// Escape the name or the value of a variable as rustc escapes it on an `# env-dep:` line.
fn escape_depfile_env_value(value: &str) -> String {
	let mut escaped = String::with_capacity(value.len());
	for c in value.chars() {
		match c {
			'\n' => escaped.push_str("\\n"),
			'\r' => escaped.push_str("\\r"),
			'\\' => escaped.push_str("\\\\"),
			_ => escaped.push(c),
		}
	}
	escaped
}

// Undo the escapes of the name or the value of a variable on an `# env-dep:` line, as Cargo does, or return nothing for an escape that rustc does not write.
pub(crate) fn unescape_depfile_env_value(escaped: &str) -> Option<String> {
	let mut value = String::with_capacity(escaped.len());
	let mut chars = escaped.chars();
	while let Some(c) = chars.next() {
		if c != '\\' {
			value.push(c);
			continue;
		}
		match chars.next()? {
			'n' => value.push('\n'),
			'r' => value.push('\r'),
			'\\' => value.push('\\'),
			_ => return None,
		}
	}
	Some(value)
}

pub(crate) async fn process_output_or_exit(
	outcome: tg::process::Outcome,
	process_id: &tg::process::Id,
	label: &str,
) -> tg::Result<tg::Directory> {
	if outcome.exit != 0 {
		if let Some(output) = outcome.output.as_ref()
			&& let Ok(object) = output.clone().try_unwrap_object()
			&& let Ok(output_dir) = object.try_unwrap_directory()
		{
			forward_logs(&output_dir, &[]).await?;
		}
		eprintln!(
			"tgrustc: {label} exited {}. tangram log {process_id}",
			outcome.exit
		);
		std::process::exit(outcome.exit.into());
	}
	let output_dir: tg::Directory = outcome
		.output
		.ok_or_else(|| tg::error!("{label} produced no output (id {process_id})"))?
		.try_unwrap_object()
		.map_err(|_| tg::error!("expected an object output (id {process_id})"))?
		.try_unwrap_directory()
		.map_err(|_| tg::error!("expected a directory output (id {process_id})"))?;
	Ok(output_dir)
}

// Remove each denied variable that holds a host string, before a rewrite can turn a host directory in its value into a template, such as the `PWD` of a root package into the template of its source. Keep a denied variable that already holds a template, which the process received with its type.
fn remove_denied_strings(env: &mut tg::value::Map) {
	env.retain(|key, value| !is_denied_host_env(key) || !matches!(value, tg::Value::String(_)));
}

fn is_allowed_sandbox_env(key: &str, value: &tg::Value) -> bool {
	if key == "OUT_DIR" || key == "PATH" {
		return true;
	}
	if matches!(value, tg::Value::Template(_)) {
		return true;
	}
	if matches!(value, tg::Value::String(_)) {
		return !is_denied_host_env(key);
	}
	false
}

pub(crate) fn is_denied_host_env(key: &str) -> bool {
	if matches!(
		key,
		// Shell / process identity — varies per host, no rustc effect.
		"HOME" | "USER" | "LOGNAME" | "SHELL" | "SHLVL" | "PWD" | "OLDPWD"
		| "MAIL" | "HOSTNAME" | "TMPDIR" | "TMP" | "TEMP"
		// The ID of the systemd unit or scope that runs the process, which differs in every run.
		| "INVOCATION_ID"
		// The sandbox replaces these for each process, and the outer process's values embed its own sandbox id and token.
		| "TANGRAM_CONFIG" | "TANGRAM_DIRECTORY" | "TANGRAM_MODE" | "TANGRAM_OUTPUT"
		| "TANGRAM_TOKEN" | "TANGRAM_TRACING" | "TANGRAM_URL"
		// Jobserver fds — tangram does not propagate them.
		| "CARGO_MAKEFLAGS" | "MAKEFLAGS"
		// Cargo's job limit — it does not affect a single compilation, and the runner's driver sets `NUM_JOBS` for a build script from its own sandbox's CPUs.
		| "CARGO_BUILD_JOBS" | "NUM_JOBS"
		// Host-side cargo / rustup state — host paths absent in the sandbox.
		| "CARGO_HOME" | "CARGO_TARGET_DIR"
		| "RUSTUP_HOME" | "RUSTUP_TOOLCHAIN"
		| "RUSTC" | "RUSTC_BOOTSTRAP" | "RUSTC_WORKSPACE_WRAPPER"
		// Per-invocation paths embedding the outer cargo sandbox's pid.
		| "TARGET_DIR" | "LD_LIBRARY_PATH" | "DYLD_FALLBACK_LIBRARY_PATH"
		// Locale — varies per host, would destabilise the cache key.
		| "LANG" | "LC_ALL" | "LC_CTYPE" | "LC_MESSAGES"
		| "LC_COLLATE" | "LC_NUMERIC" | "LC_TIME" | "LC_MONETARY"
	) {
		return true;
	}
	// Drop variables by prefix, including the ones that nextest sets for the processes that it runs, such as its setup scripts, which hold the run's ID and temporary paths.
	key.starts_with("NEXTEST")
		|| key.starts_with("TANGRAM_ENV_")
		|| key.starts_with("TGRUSTC_")
		|| key.starts_with("SSH_")
		|| key.starts_with("GPG_")
		|| key.starts_with("XDG_")
}

fn override_manifest_env(env: &mut tg::value::Map, source: &source::Source) {
	if env.contains_key("CARGO_MANIFEST_DIR") {
		let template = source.crate_template("");
		env.insert(
			"CARGO_MANIFEST_DIR".to_owned(),
			tg::Value::Template(template),
		);
	}
	if env.contains_key("CARGO_MANIFEST_PATH") {
		let template = source.crate_template("/Cargo.toml");
		env.insert(
			"CARGO_MANIFEST_PATH".to_owned(),
			tg::Value::Template(template),
		);
	}
}

// If the variable `key` is a host-path string pointing at a directory, checkin
// the directory and return an artifact template in place of the value. This
// is how build-script-generated content (cargo writes it to `OUT_DIR`) becomes
// visible to the proxied rustc that consumes it via `env!("OUT_DIR")`.
async fn dir_env_value(key: &str) -> tg::Result<Option<tg::Value>> {
	let Ok(path_str) = std::env::var(key) else {
		return Ok(None);
	};
	let path = Path::new(&path_str);
	if !path.is_absolute() || !path.is_dir() {
		return Ok(Some(path_str.into()));
	}
	let artifact = tg::Artifact::with_referent(checkin(path).await?.artifact);
	let template = tg::Template::with_components([tg::template::Component::Artifact(artifact)]);
	Ok(Some(tg::Value::Template(template)))
}

// Replace a host directory inside the other variables with the template that `env[key]` holds for it, so that a path that a build script exports with `cargo:rustc-env` resolves in the sandbox.
fn rewrite_dir_references(env: &mut tg::value::Map, key: &str, dir: &str) {
	let Some(tg::Value::Template(dir_template)) = env.get(key).cloned() else {
		return;
	};
	for (name, value) in env.iter_mut() {
		if name == key || is_test_executable(name) {
			continue;
		}
		let components = match value {
			tg::Value::String(string) => vec![tg::template::Component::String(string.clone())],
			tg::Value::Template(template) => template.components.clone(),
			_ => continue,
		};
		let mut rewritten = Vec::with_capacity(components.len());
		let mut changed = false;
		for (component_index, component) in components.into_iter().enumerate() {
			let tg::template::Component::String(string) = component else {
				rewritten.push(component);
				continue;
			};
			let mut end = 0;
			for (index, _) in string.match_indices(dir) {
				// Match the original path boundaries, including across artifact components.
				let before = string[..index].chars().next_back();
				let starts_path = before.map_or(component_index == 0, |c| {
					c.is_whitespace() || matches!(c, ':' | '=' | '"' | '\'')
				});
				let after = &string[index + dir.len()..];
				if !starts_path || after.chars().next().is_some_and(|c| c != '/' && c != ':') {
					continue;
				}
				if end < index {
					rewritten.push(tg::template::Component::String(
						string[end..index].to_owned(),
					));
				}
				rewritten.extend(dir_template.components.iter().cloned());
				changed = true;
				end = index + dir.len();
			}
			if end < string.len() {
				rewritten.push(tg::template::Component::String(string[end..].to_owned()));
			}
		}
		if changed {
			*value = tg::Value::Template(tg::Template::with_components(rewritten));
		}
	}
}

// Replace a host path relative to the crate's directory at the start of each string variable with the corresponding sandbox path.
fn rewrite_relative_out_dir(env: &mut tg::value::Map, host: &str, sandbox: &str) {
	let prefix = format!("{host}/");
	for (name, value) in env.iter_mut() {
		if name == "OUT_DIR" {
			continue;
		}
		let tg::Value::String(string) = value else {
			continue;
		};
		if string == host {
			sandbox.clone_into(string);
		} else if let Some(rest) = string.strip_prefix(&prefix) {
			*string = format!("{sandbox}/{rest}");
		}
	}
}

async fn build_spawn_args(
	passthrough: &[String],
	toolchain_artifact: &tg::Artifact,
	source_artifact: &tg::Artifact,
	source_dir: &Path,
	cwd: &Path,
	host_cargo: bool,
	links: bool,
) -> tg::Result<tg::value::Array> {
	let rustc_template = tg::Template::with_components([
		tg::template::Component::Artifact(toolchain_artifact.clone()),
		tg::template::Component::String("/bin/rustc".to_owned()),
	]);
	// Remove the incremental compilation directory, which is a host path that the sandbox cannot create and that would vary the key with the target directory.
	let passthrough = args::without_incremental(passthrough);
	// Rewrite the arguments concurrently, keeping their order.
	let mut futures = Vec::with_capacity(passthrough.len());
	let mut iter = passthrough.iter();
	while let Some(arg) = iter.next() {
		if arg == "--extern" {
			let value = iter
				.next()
				.ok_or_else(|| tg::error!("--extern was the last argument; expected a value"))?;
			futures.push(extern_args(value).boxed_local());
			continue;
		}
		if arg == "-L" {
			let value = iter
				.next()
				.ok_or_else(|| tg::error!("-L was the last argument; expected a value"))?;
			futures.push(search_path_args(value, links).boxed_local());
			continue;
		}
		if let Some(value) = arg.strip_prefix("--extern=") {
			futures.push(extern_args(value).boxed_local());
			continue;
		}
		if let Some(value) = arg.strip_prefix("-L") {
			futures.push(search_path_args(value, links).boxed_local());
			continue;
		}
		if arg == "--sysroot" || arg.starts_with("--sysroot=") {
			let path = match arg.strip_prefix("--sysroot=") {
				Some(path) => path,
				None => iter
					.next()
					.ok_or_else(|| tg::error!("expected a sysroot path"))?,
			};
			let future = async move {
				let value = template_from_path(path).await?.into();
				Ok(vec!["--sysroot".to_owned().into(), value])
			};
			futures.push(future.boxed_local());
			continue;
		}
		let mut raw = Cow::Borrowed(arg.as_str());
		if host_cargo {
			let codegen = match arg.as_str() {
				"-C" | "--codegen" => iter.next().map(|option| ("", option.as_str())),
				_ => ["-C", "--codegen="]
					.into_iter()
					.find_map(|prefix| Some((prefix, arg.strip_prefix(prefix)?))),
			};
			if let Some((prefix, option)) = codegen {
				let Some(value) = host_codegen_option(option)? else {
					continue;
				};
				if prefix.is_empty() {
					futures.push(future::ok(vec![arg.clone().into()]).boxed_local());
					raw = value;
				} else if let Cow::Owned(value) = value {
					raw = Cow::Owned(format!("{prefix}{value}"));
				}
			}
		}
		let future = async move {
			let value = rewrite_arg(&raw, source_artifact, source_dir, cwd);
			let value = if let tg::Value::String(raw) = &value {
				proxy::template_from_string(raw, template_from_path)
					.await?
					.into()
			} else {
				value
			};
			Ok(vec![value])
		};
		futures.push(future.boxed_local());
	}
	let values = future::try_join_all(futures).await?;
	let mut spawn_args: tg::value::Array = Vec::with_capacity(passthrough.len() + 3);
	spawn_args.push(tg::Value::Template(rustc_template));
	spawn_args.extend(values.into_iter().flatten());

	// Link with the SDK's linker, because the toolchain's self-contained lld cannot run in the sandbox. Cargo does not see this option, so the compilations that it runs on the host keep the flags of a plain Cargo build.
	if host_cargo && disables_self_contained_lld(&passthrough) {
		spawn_args.push("-C".to_owned().into());
		spawn_args.push("linker-features=-lld".to_owned().into());
	}

	Ok(spawn_args)
}

// Whether to turn off the self-contained lld for a compilation of a host build. Stable rustc accepts the option only for x86_64 GNU/Linux, so turn it off only for that target, and only when the compilation does not choose its linker features itself.
fn disables_self_contained_lld(args: &[String]) -> bool {
	let mut target = None;
	let mut iter = args.iter();
	while let Some(arg) = iter.next() {
		if arg == "--target" {
			target = iter.next().map(String::as_str);
			continue;
		}
		if let Some(value) = arg.strip_prefix("--target=") {
			target = Some(value);
			continue;
		}
		let option = match arg.as_str() {
			"-C" | "--codegen" => iter.next().map(String::as_str),
			_ => ["-C", "--codegen="]
				.into_iter()
				.find_map(|prefix| arg.strip_prefix(prefix)),
		};
		if option.is_some_and(|option| {
			option.starts_with("linker-features=") || option.starts_with("linker_features=")
		}) {
			return false;
		}
	}
	match target {
		Some(target) => target == "x86_64-unknown-linux-gnu",
		None => cfg!(all(
			target_arch = "x86_64",
			target_os = "linux",
			target_env = "gnu"
		)),
	}
}

// Let the SDK select the linker when Cargo passes a host linker to a sandboxed compilation.
fn host_codegen_option(option: &str) -> tg::Result<Option<Cow<'_, str>>> {
	let Some((name, value)) = option.split_once('=') else {
		return Ok(Some(option.into()));
	};
	let host_link_arg = |arg: &str| -> tg::Result<bool> {
		let Some(linker) = arg.strip_prefix("-fuse-ld=") else {
			return Ok(false);
		};
		Ok(!proxy::is_artifact_path(Path::new(linker))?)
	};
	match name {
		"linker" if !sandbox_has_linker(value)? => return Ok(None),
		"link-arg" | "link_arg" if host_link_arg(value)? => return Ok(None),
		"link-args" | "link_args" => {
			let mut kept = Vec::new();
			let mut removed = false;
			for arg in value.split_whitespace() {
				if host_link_arg(arg)? {
					removed = true;
				} else {
					kept.push(arg);
				}
			}
			if removed {
				return Ok((!kept.is_empty()).then(|| format!("{name}={}", kept.join(" ")).into()));
			}
		},
		_ => {},
	}

	Ok(Some(option.into()))
}

fn sandbox_has_linker(linker: &str) -> tg::Result<bool> {
	if linker.contains('/') {
		return proxy::is_artifact_path(Path::new(linker));
	}
	if let Some(sdk) = std::env::var_os("TGRUSTC_SANDBOX_SDK").filter(|sdk| !sdk.is_empty())
		&& which::which(Path::new(&sdk).join("bin").join(linker)).is_ok()
	{
		return Ok(true);
	}
	if let Ok(executables) = which::which_all_global(linker) {
		for path in executables {
			if proxy::is_artifact_path(&path)? {
				return Ok(true);
			}
		}
	}

	Ok(false)
}

async fn extern_args(value: &str) -> tg::Result<Vec<tg::Value>> {
	let value = rewrite_extern(value).await?;
	Ok(vec!["--extern".to_owned().into(), value])
}

async fn search_path_args(value: &str, links: bool) -> tg::Result<Vec<tg::Value>> {
	let Some(value) = rewrite_search_path(value, links).await? else {
		return Ok(Vec::new());
	};
	Ok(vec!["-L".to_owned().into(), value])
}

// Cargo names every build script's compilation `build_script_build`; mirror
// the `build_script_build(pkg)` form tests use by appending `CARGO_PKG_NAME`.
fn display_crate_name(crate_name: Option<&str>) -> String {
	let crate_name = crate_name.unwrap_or("unknown");
	if !crate_name.starts_with("build_script_") {
		return crate_name.to_owned();
	}
	let Ok(pkg) = std::env::var("CARGO_PKG_NAME") else {
		return crate_name.to_owned();
	};
	format!("{}({})", crate_name, pkg.replace('-', "_"))
}

// The synthesized directory contains only files rustc loads from a search
// path (`.rlib`, `.rmeta`, `.so`, `.dylib`, `.a`). Anything else (notably
// cargo's `.d` depfiles, whose content embeds per-process sandbox paths)
// makes the checkin non-deterministic.
async fn rewrite_search_path(value: &str, links: bool) -> tg::Result<Option<tg::Value>> {
	let (prefix, path) = match value.split_once('=') {
		Some((kind, p)) => (format!("{kind}="), p),
		None => (String::new(), value),
	};
	let p = Path::new(path);
	// For a target unit, Cargo's new build-dir layout passes a host `dependency=` directory that it never creates. Rustc ignores a missing search directory, so drop it rather than let its absolute path vary the command.
	if prefix == "dependency=" && p.is_absolute() && !p.exists() {
		return Ok(None);
	}
	if !p.is_absolute() || !p.is_dir() {
		return Ok(Some(tg::Value::String(value.to_owned())));
	}
	let artifact = checkin_loadable_search_path(p, links).await?;
	let template = tg::Template::with_components([
		tg::template::Component::String(prefix),
		tg::template::Component::Artifact(artifact),
	]);
	Ok(Some(tg::Value::Template(template)))
}

async fn checkin_loadable_search_path(p: &Path, links: bool) -> tg::Result<tg::Artifact> {
	let loadable = |ext: &str| matches!(ext, "rlib" | "rmeta" | "so" | "dylib" | "a");
	let mut dir = tokio::fs::read_dir(p)
		.await
		.map_err(|error| tg::error!("failed to read search-path dir {}: {error}", p.display()))?;
	let mut paths: Vec<(String, PathBuf)> = Vec::new();
	while let Some(entry) = dir
		.next_entry()
		.await
		.map_err(|error| tg::error!("failed to iterate search-path dir: {error}"))?
	{
		let path = entry.path();
		let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
			continue;
		};
		if !loadable(ext) {
			continue;
		}
		let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
			continue;
		};
		let name = name.to_owned();
		paths.push((name, path));
	}
	retain_search_path_entries(&mut paths, links);
	let entries = checkin_entries(paths).await?;
	let directory = tg::directory::Builder::with_entries(entries).build();
	Ok(tg::Artifact::Directory(directory))
}

// Rustc inspects an extern's filename to choose a loader and, given a
// `.rmeta`, looks for a sibling `.rlib`/`.so` in the same directory. Pull
// every sibling with the matching stem into one directory artifact and point
// `--extern` at the named file inside it.
async fn rewrite_extern(value: &str) -> tg::Result<tg::Value> {
	let Some((name, path)) = value.split_once('=') else {
		// `--extern name` with no value is valid syntax (ABI compat without a
		// path). Pass through.
		return Ok(tg::Value::String(value.to_owned()));
	};
	let file_path = Path::new(path);
	let filename = file_path
		.file_name()
		.and_then(|s| s.to_str())
		.ok_or_else(|| tg::error!("--extern path has no filename: {path}"))?
		.to_owned();
	let parent = file_path
		.parent()
		.ok_or_else(|| tg::error!("--extern path has no parent: {path}"))?;
	let stem = file_path
		.file_stem()
		.and_then(|s| s.to_str())
		.ok_or_else(|| tg::error!("--extern path has no stem: {path}"))?;

	let mut paths: Vec<(String, PathBuf)> = Vec::new();
	let mut dir_iter = tokio::fs::read_dir(parent).await.map_err(|error| {
		tg::error!("failed to scan extern parent {}: {error}", parent.display())
	})?;
	while let Some(entry) = dir_iter
		.next_entry()
		.await
		.map_err(|error| tg::error!("failed to iterate {}: {error}", parent.display()))?
	{
		let sibling = entry.file_name();
		let Some(sibling_str) = sibling.to_str() else {
			continue;
		};
		let sibling_stem = Path::new(sibling_str)
			.file_stem()
			.and_then(|s| s.to_str())
			.unwrap_or(sibling_str);
		if sibling_stem != stem || !is_extern_sibling(&filename, sibling_str) {
			continue;
		}
		paths.push((sibling_str.to_owned(), entry.path()));
	}
	let entries = checkin_entries(paths).await?;

	let wrapper = tg::Directory::with_entries(entries);
	let template = tg::Template::with_components([
		tg::template::Component::String(format!("{name}=")),
		tg::template::Component::Artifact(wrapper.into()),
		tg::template::Component::String(format!("/{filename}")),
	]);
	Ok(tg::Value::Template(template))
}

// Keep the entries of a search path that a compilation reads. For a compilation that does not link, leave out each library that has metadata beside it, because Cargo can start the compilation before the library is written, so that the directory does not vary with the order in which the compilations finish.
fn retain_search_path_entries(paths: &mut Vec<(String, PathBuf)>, links: bool) {
	if links {
		return;
	}
	let metadata = paths
		.iter()
		.filter_map(|(name, _)| name.strip_suffix(".rmeta").map(ToOwned::to_owned))
		.collect::<BTreeSet<_>>();
	paths.retain(|(name, _)| {
		name.strip_suffix(".rlib")
			.is_none_or(|stem| !metadata.contains(stem))
	});
}

// Whether to give a compilation a file beside the file that `--extern` names, which has the same stem. Give only the metadata when Cargo names it, for the reason that `retain_search_path_entries` gives.
fn is_extern_sibling(filename: &str, sibling: &str) -> bool {
	let metadata = Path::new(filename)
		.extension()
		.is_some_and(|extension| extension == "rmeta");
	!metadata || sibling == filename
}

// The server calls with which the proxy checks in an output of an earlier compilation, which tests replace.
trait Outputs {
	// Attach a source as the dependency of a file, without storing the result.
	async fn attach(
		&self,
		file: &tg::Artifact,
		source: &tg::artifact::Id,
	) -> tg::Result<tg::Artifact>;

	// Check in a path.
	async fn checkin(&self, path: &Path) -> tg::Result<tg::Artifact>;

	// Create a source from its origin and get its ID.
	async fn create(&self, origin: &source::Origin) -> tg::Result<tg::artifact::Id>;

	// Get whether the server stores an artifact that a file names as its dependency.
	async fn is_stored(&self, path: &Path, id: &tg::artifact::Id) -> tg::Result<bool>;

	// Store an artifact.
	async fn store(&self, artifact: &tg::Artifact) -> tg::Result<()>;
}

// The client through which the proxy checks in an output.
struct Client;

// Check in each path concurrently, and return the artifacts by name.
async fn checkin_entries(
	paths: Vec<(String, PathBuf)>,
) -> tg::Result<BTreeMap<String, tg::Artifact>> {
	let entries = future::try_join_all(paths.into_iter().map(|(name, path)| async move {
		// Use the artifact that an earlier compilation recorded for the file, unless this invocation runs again after using it, and check the file in otherwise.
		let recorded = record::read(&path).filter(|_| !retry::bypasses(&path));
		let artifact = match recorded {
			Some(artifact) => {
				retry::set_used(path);
				artifact
			},
			None => checkin_output(&path, &Client).await?,
		};
		Ok::<_, tg::Error>((name, artifact))
	}))
	.await?;
	Ok(entries.into_iter().collect())
}

// Check in an output of an earlier compilation. For the metadata or library of a crate, use the source that the output's record names: if the check-in fails because the server does not store the source, as after a clean or with another server, create the source again and check the output in once more, and if the check-in lost the source, as when the output was copied without its extended attributes, attach the source again.
async fn checkin_output(path: &Path, client: &impl Outputs) -> tg::Result<tg::Artifact> {
	// Get the record of the output if it is the metadata or library of a crate.
	let name = path
		.file_name()
		.and_then(|name| name.to_str())
		.unwrap_or_default();
	let library = driver::is_library_output(name);
	let record = library.then(|| record::get(path)).flatten();

	// Check in the output, and return the artifact unless the check-in lost the source that the record names.
	let error = match client.checkin(path).await {
		Ok(artifact) => {
			let Some(record) = &record else {
				return Ok(artifact);
			};
			let artifact = checkin_copy(path, artifact, record, client).await?;
			return Ok(artifact);
		},
		Err(error) => error,
	};

	// Return the error for a file other than the metadata or library of a crate, such as a native library, whose dependencies the proxy does not name.
	if !library {
		return Err(error);
	}

	// Get the source that the output's record names, and tell how to compile the crate again if there is none.
	let Some(source) = record.and_then(|record| record.source) else {
		return Err(tg::error!(
			!error,
			path = %path.display(),
			"failed to check in an output of the crate {}, whose record does not name its source, so if the server does not store the source, compile the crate again with `cargo clean -p` and the name of its package",
			crate_name(name),
		));
	};

	// Create the source again if the server does not store it, and check the output in again, which also covers a source that a concurrent check-in created again.
	restore_source(path, &source, error, client).await?;
	let artifact = client.checkin(path).await?;

	Ok(artifact)
}

// Get the artifact of an output whose check-in does not match its record. If the output has the size of the recorded file and has lost its dependencies, and the checked-in file with the source attached is the recorded artifact, as when the output was copied without its extended attributes, return that artifact with its source. Otherwise, return the checked-in artifact, because something other than the proxy, such as Cargo without the proxy, wrote the output, and its record no longer applies.
async fn checkin_copy(
	path: &Path,
	artifact: tg::Artifact,
	record: &record::Record,
	client: &impl Outputs,
) -> tg::Result<tg::Artifact> {
	// Return the checked-in artifact unless the output can be a copy of the recorded file without its dependencies.
	if artifact.id() == record.artifact {
		return Ok(artifact);
	}
	let Some(source) = &record.source else {
		return Ok(artifact);
	};
	let size = std::fs::metadata(path).map(|metadata| metadata.len()).ok();
	let dependencies = tg::file::xattrs::read_dependencies_for_checkin(path)?;
	if size != Some(record.size) || dependencies.is_some() {
		return Ok(artifact);
	}

	// Attach the source to the checked-in file, and return the checked-in artifact unless the result is the recorded artifact.
	let attached = client.attach(&artifact, &source.id).await?;
	if attached.id() != record.artifact {
		return Ok(artifact);
	}

	// Create the source again if the server does not store it, and store the recorded artifact.
	let error = tg::error!(
		id = %artifact.id(),
		path = %path.display(),
		"the output was checked in without the source that its record names"
	);
	restore_source(path, source, error, client).await?;
	client.store(&attached).await?;

	Ok(attached)
}

// Create a source that an output names again if the server does not store it, and fail with the error of the output's check-in if the source is gone from the disk or has changed since the crate was compiled.
async fn restore_source(
	path: &Path,
	source: &record::Source,
	error: tg::Error,
	client: &impl Outputs,
) -> tg::Result<()> {
	if client.is_stored(path, &source.id).await? {
		return Ok(());
	}
	let name = path
		.file_name()
		.and_then(|name| name.to_str())
		.unwrap_or_default();
	let package = source.package.as_deref().unwrap_or(crate_name(name));
	let directory = source.origin.crate_directory.display();
	if !source.origin.exists() {
		return Err(tg::error!(
			!error,
			id = %source.id,
			path = %directory,
			"the source of the crate {package} is gone and the server does not store it, so compile the crate again with `cargo clean -p {package}`"
		));
	}
	let id = client.create(&source.origin).await?;
	if id != source.id {
		return Err(tg::error!(
			!error,
			id = %source.id,
			path = %directory,
			"the source of the crate {package} has changed since the crate was compiled and the server does not store the earlier source, so compile the crate again with `cargo clean -p {package}`"
		));
	}
	Ok(())
}

// Get the tokens with which a file names a dependency by its ID, which authorize reading the dependency.
fn dependency_tokens(path: &Path, id: &tg::artifact::Id) -> tg::authorization::Tokens {
	let references = tg::file::xattrs::read_dependencies_for_checkin(path)
		.ok()
		.flatten()
		.unwrap_or_default();
	references
		.into_iter()
		.find(|reference| match reference.node() {
			tg::reference::Node::Id(node) => {
				tg::artifact::Id::try_from(node.clone()).is_ok_and(|node| node == *id)
			},
			_ => false,
		})
		.map_or_else(tg::authorization::Tokens::default, |reference| {
			reference.options().tokens.clone()
		})
}

// Get the name of the crate of a metadata or library file, which Cargo names `lib<crate>-<hash>`.
fn crate_name(name: &str) -> &str {
	let stem = name.strip_prefix("lib").unwrap_or(name);
	let stem = stem.rsplit_once('.').map_or(stem, |(stem, _)| stem);
	stem.rsplit_once('-')
		.map_or(stem, |(crate_name, _)| crate_name)
}

// Get the package of the crate that Cargo compiles, which `cargo clean -p` takes.
fn package() -> Option<String> {
	std::env::var("CARGO_PKG_NAME")
		.ok()
		.filter(|name| !name.is_empty())
}

impl Outputs for Client {
	async fn attach(
		&self,
		file: &tg::Artifact,
		source: &tg::artifact::Id,
	) -> tg::Result<tg::Artifact> {
		let file = file
			.clone()
			.try_unwrap_file()
			.map_err(|_| tg::error!("expected a file"))?;
		let contents = file.contents().await?;
		let executable = file.executable().await?;
		let source = tg::Artifact::with_id(source.clone());
		let file = driver::with_source(contents, executable, &source)?;
		Ok(file.into())
	}

	async fn checkin(&self, path: &Path) -> tg::Result<tg::Artifact> {
		let output = checkin(path).await?;
		Ok(tg::Artifact::with_referent(output.artifact))
	}

	async fn create(&self, origin: &source::Origin) -> tg::Result<tg::artifact::Id> {
		let source = source::checkin_origin(origin.clone()).await?;
		Ok(source.artifact.id())
	}

	async fn is_stored(&self, path: &Path, id: &tg::artifact::Id) -> tg::Result<bool> {
		let tokens = dependency_tokens(path, id);
		let location = tg::Location::Local(tg::location::Local { region: None });
		let arg = tg::object::get::Arg {
			location: Some(location.into()),
			tokens,
			..Default::default()
		};
		let instance =
			tg::try_instance().ok_or_else(|| tg::error!("the client is not initialized"))?;
		let output = instance.try_get_object(&id.clone().into(), arg).await?;
		Ok(output.is_some())
	}

	async fn store(&self, artifact: &tg::Artifact) -> tg::Result<()> {
		artifact.store().await?;
		Ok(())
	}
}

fn resolve_rustc(rustc: &str) -> tg::Result<PathBuf> {
	let candidate = Path::new(rustc);
	if candidate.is_absolute() {
		return Ok(candidate.to_path_buf());
	}
	which::which(rustc).map_err(|error| tg::error!("could not find {rustc} on PATH: {error}"))
}

// SDK and toolchain variables each name one directory, including after shell overrides.
pub(crate) async fn checkin_env_artifact(name: &str) -> tg::Result<Option<tg::Artifact>> {
	let Some(path) = std::env::var_os(name).filter(|path| !path.is_empty()) else {
		return Ok(None);
	};
	Ok(Some(tg::Artifact::with_referent(
		checkin(Path::new(&path)).await?.artifact,
	)))
}

pub(crate) fn prepend_sdk_to_path(env: &mut tg::value::Map, sdk: tg::Artifact) {
	let mut components: Vec<tg::template::Component> = vec![
		tg::template::Component::Artifact(sdk),
		tg::template::Component::String("/bin".to_owned()),
	];
	match env.remove("PATH") {
		Some(tg::Value::String(p)) => {
			components.push(tg::template::Component::String(format!(":{p}")));
		},
		Some(tg::Value::Template(t)) => {
			components.push(tg::template::Component::String(":".to_owned()));
			components.extend(t.components);
		},
		_ => {},
	}
	env.insert(
		"PATH".to_owned(),
		tg::Value::Template(tg::Template::with_components(components)),
	);
}

pub(crate) async fn checkin(path: &Path) -> tg::Result<tg::checkin::Output> {
	tg::checkin(tg::checkin::Arg {
		options: tg::checkin::Options {
			deterministic: true,
			ignore: true,
			root: true,
			watch: Some(false),
			..Default::default()
		},
		path: std::path::absolute(path)
			.map_err(|error| tg::error!(!error, "invalid checkin path"))?,
		updates: vec![],
	})
	.await
}

// Cargo passes positional `.rs` paths either absolute or relative to its CWD
// (the workspace root). Files outside `source_dir` pass through unchanged.
fn rewrite_arg(
	arg: &str,
	source_artifact: &tg::Artifact,
	source_dir: &Path,
	cwd: &Path,
) -> tg::Value {
	let path = Path::new(arg);
	if path.extension().is_none_or(|ext| ext != "rs") {
		return tg::Value::String(arg.to_owned());
	}
	let absolute = if path.is_absolute() {
		path.to_path_buf()
	} else {
		cwd.join(path)
	};
	let Ok(relative) = absolute.strip_prefix(source_dir) else {
		return tg::Value::String(arg.to_owned());
	};
	let subpath = format!("/{}", relative.display());
	let template = tg::Template::with_components([
		tg::template::Component::Artifact(source_artifact.clone()),
		tg::template::Component::String(subpath),
	]);
	tg::Value::Template(template)
}

// Each `(from, to)` in `substitutions` rewrites every occurrence of `from` to `to`, in order, in stdout before forwarding, which the runner uses to swap the sandbox's `OUT_DIR` placeholders for Cargo's host paths. Stderr is forwarded verbatim.
pub(crate) async fn forward_logs(
	output_dir: &tg::Directory,
	substitutions: &[(String, String)],
) -> tg::Result<()> {
	forward_logs_inner(output_dir, substitutions, false).await
}

// Forward the logs as `forward_logs` does, and leave out of stderr rustc's reports of metadata if `without_metadata` is true.
async fn forward_logs_inner(
	output_dir: &tg::Directory,
	substitutions: &[(String, String)],
	without_metadata: bool,
) -> tg::Result<()> {
	if let Ok(artifact) = output_dir.get("log/stdout").await
		&& let Ok(file) = artifact.try_unwrap_file()
	{
		let bytes = file.bytes().await?;
		let bytes = if substitutions.is_empty() {
			bytes
		} else {
			let mut text = String::from_utf8_lossy(&bytes).into_owned();
			for (from, to) in substitutions {
				text = text.replace(from, to);
			}
			text.into_bytes()
		};
		let mut stdout = tokio::io::stdout();
		stdout
			.write_all(&bytes)
			.await
			.map_err(|error| tg::error!("failed to forward stdout: {error}"))?;
		stdout
			.flush()
			.await
			.map_err(|error| tg::error!(!error, "failed to flush stdout"))?;
	}
	if let Ok(artifact) = output_dir.get("log/stderr").await
		&& let Ok(file) = artifact.try_unwrap_file()
	{
		let bytes = file.bytes().await?;
		let bytes = if without_metadata {
			bytes
				.split_inclusive(|byte| *byte == b'\n')
				.filter(|line| !early::is_metadata_notification(line))
				.flatten()
				.copied()
				.collect()
		} else {
			bytes
		};
		let mut stderr = tokio::io::stderr();
		stderr
			.write_all(&bytes)
			.await
			.map_err(|error| tg::error!("failed to forward stderr: {error}"))?;
		stderr
			.flush()
			.await
			.map_err(|error| tg::error!(!error, "failed to flush stderr"))?;
	}
	Ok(())
}

// These paths have already been separated by the caller's argument/environment grammar.
pub(crate) async fn template_from_path(path: &str) -> tg::Result<tg::Template> {
	let output = checkin(Path::new(path)).await?;
	proxy::template_from_referent(&output.artifact)
}
