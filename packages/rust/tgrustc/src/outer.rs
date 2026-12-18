use crate::{
	args::{self, Args},
	caller, checkout, driver, early, launcher, record, source,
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

pub async fn run(args: Args) -> tg::Result<()> {
	let run_start = Instant::now();
	let mut cwd =
		std::env::current_dir().map_err(|error| tg::error!("failed to read cwd: {error}"))?;
	// Spell the workspace's directory as Cargo does in the manifest directories, because the current directory has no symbolic links.
	if let Some(source_dir) = std::env::var_os("TGRUSTC_SOURCE_DIR").map(PathBuf::from)
		&& std::fs::canonicalize(&source_dir).is_ok_and(|path| path == cwd)
	{
		cwd = source_dir;
	}

	// Prepare the compiler, source, and environment for the sandbox.
	let (source, executable) = future::try_join(source::checkin(&args, &cwd), driver()).await?;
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
		&source,
		&cwd,
		crate::host_cargo(),
		args.links(),
	)
	.await?;

	// Only a compilation that writes a depfile can report which variables it reads.
	let excluded = if args.emits_dep_info() {
		let out_dir = std::env::var_os("OUT_DIR").map(PathBuf::from);
		caller::exclude_env(&mut env, out_dir.as_deref())?
	} else {
		tg::value::Map::new()
	};

	let name = args
		.crate_name
		.as_deref()
		.map_or_else(|| "rustc".to_owned(), |c| format!("rustc {c}"));
	let process_arg = sandbox(name, executable, spawn_args, env);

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
		.map(|out_dir| Early::new(PathBuf::from(out_dir)));

	let spawn_start = Instant::now();
	let Spawned {
		cached,
		command_id,
		outcome,
		process_id,
	} = spawn_excluding(process_arg, excluded, env_deps, early.as_ref()).await?;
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
		)
		.await?;
		// Leave a launcher in place of a build script's executable, so that Cargo runs the build script through the runner.
		if build_script {
			launcher::install(Path::new(out_dir), &args)?;
		}
	}
	timing.materialize = materialize_start.elapsed();

	emit_proxy_complete(&display_name, cached, &timing, &process_id, &command_id);

	// Leave out rustc's report of the metadata if the proxy already reported it, so that Cargo receives it once.
	forward_logs(&output_dir, &[], reported.is_some()).await
}

// The metadata of a compilation that the proxy materializes and reports to Cargo while the compilation runs.
pub(crate) struct Early {
	out_dir: PathBuf,
	reported: Mutex<Option<(String, tg::Artifact)>>,
}

impl Early {
	fn new(out_dir: PathBuf) -> Self {
		Self {
			out_dir,
			reported: Mutex::new(None),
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
		record::write(&path, &artifact)?;
		self.reported
			.lock()
			.unwrap()
			.replace((report.name, artifact));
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

// Compilations and build scripts use the same sandbox and logging settings.
pub(crate) fn sandbox(
	name: String,
	executable: tg::command::Executable,
	args: tg::value::Array,
	env: tg::value::Map,
) -> tg::process::Arg {
	tg::process::Arg {
		args,
		env,
		executable: Some(executable),
		host: Some(tg::host::current().to_owned()),
		name: Some(name),
		retry: std::env::var("TGRUSTC_RETRY").is_ok_and(|value| value == "1"),
		sandbox: Some(tg::process::SandboxArg::Bool(true)),
		stderr: tg::process::Stdio::Log,
		stdin: tg::process::Stdio::Null,
		stdout: tg::process::Stdio::Log,
		..Default::default()
	}
}

// Spawn again with any excluded variables the process reports reading.
// Count a cache hit only when every spawn was cached.
pub(crate) async fn spawn_excluding(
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
	let driver_artifact = checkin(&self_exe).await?;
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
	// Preserve typed inputs, but use the live values so shell overrides take effect.
	let mut env = tg::process::env::env()?;
	remove_denied_strings(&mut env);
	let variables = env
		.keys()
		.filter(|name| *name != "OUT_DIR" && !name.starts_with("CARGO_MANIFEST_"))
		.filter_map(|name| Some((name.clone(), std::env::var(name).ok()?)));
	let values = future::try_join_all(variables.map(|(name, raw)| async move {
		let value = proxy::environment_value(&name, &raw, template_from_path).await?;
		Ok::<_, tg::Error>((name, value))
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
	// Anchor Cargo's paths on the crate so sibling edits do not change the cache key.
	for (key, suffix) in [
		("CARGO_MANIFEST_DIR", ""),
		("CARGO_MANIFEST_PATH", "/Cargo.toml"),
	] {
		if let Some(value) = env.get_mut(key) {
			*value = source.crate_template(suffix).into();
		}
	}
	if let Ok(manifest_dir) = std::env::var("CARGO_MANIFEST_DIR") {
		rewrite_dir_references(&mut env, "CARGO_MANIFEST_DIR", &manifest_dir);
	}
	// Macros can also resolve paths relative to the manifest directory.
	if let Some((host, sandbox)) = &source.relative_out_dir {
		rewrite_relative_out_dir(&mut env, host, sandbox);
	}
	let files = checkin_source_files(&mut env).await?;

	if let Some(sdk) = sdk {
		prepend_sdk_to_path(&mut env, sdk);
	}

	// A shell override can replace an artifact with a host path.
	env.retain(|key, value| value.is_template() || (value.is_string() && !is_denied_host_env(key)));
	env.insert("TGRUSTC_DRIVER".to_owned(), "1".to_owned().into());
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
	// A standalone invocation can also derive the toolchain from the compiler path.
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
	checkin(&toolchain_dir).await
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

	// Record the artifact of each output file other than the depfiles, whose contents no longer match their artifacts.
	for (name, artifact) in materialized.entries().await? {
		if artifact.is_file() && !depfiles.contains(&name) {
			record::write(&out_dir.join(name), &artifact)?;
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
			forward_logs(&output_dir, &[], false).await?;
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

// Proxy settings belong to this invocation. Typed tool paths can cross into the sandbox.
fn remove_denied_strings(env: &mut tg::value::Map) {
	env.retain(|key, value| {
		!is_denied_host_env(key) || (value.is_template() && !key.starts_with("TGRUSTC_"))
	});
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
	// Exclude nextest's per-run variables, but keep the values its build script exports to rustc.
	(key.starts_with("NEXTEST") && !key.starts_with("NEXTEST_BUILD_"))
		|| key.starts_with("TANGRAM_ENV_")
		|| key.starts_with("TGRUSTC_")
		|| key.starts_with("SSH_")
		|| key.starts_with("GPG_")
		|| key.starts_with("XDG_")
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
	let artifact = checkin(path).await?;
	let template = tg::Template::builder().artifact(artifact).build();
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
	source: &source::Source,
	cwd: &Path,
	host_cargo: bool,
	links: bool,
) -> tg::Result<tg::value::Array> {
	let rustc_template = tg::Template::builder()
		.artifact(toolchain_artifact.clone())
		.string("/bin/rustc")
		.build();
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
			let value = rewrite_arg(&raw, source, cwd);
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

	Ok(spawn_args)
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

// Check in each path concurrently, and return the artifacts by name.
async fn checkin_entries(
	paths: Vec<(String, PathBuf)>,
) -> tg::Result<BTreeMap<String, tg::Artifact>> {
	let entries = future::try_join_all(paths.into_iter().map(|(name, path)| async move {
		// Use the artifact that an earlier compilation recorded for the file, and check the file in otherwise.
		let artifact = match record::read(&path) {
			Some(artifact) => artifact,
			None => checkin(&path).await?,
		};
		Ok::<_, tg::Error>((name, artifact))
	}))
	.await?;
	Ok(entries.into_iter().collect())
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
	Ok(Some(checkin(Path::new(&path)).await?))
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

pub(crate) async fn checkin(path: &Path) -> tg::Result<tg::Artifact> {
	Ok(tg::Artifact::with_referent(checkin_referent(path).await?))
}

pub(crate) async fn checkin_referent(path: &Path) -> tg::Result<tg::Referent<tg::artifact::Id>> {
	let arg = tg::checkin::Arg {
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
	};
	Ok(tg::checkin(arg).await?.artifact)
}

// Resolve relative Rust source paths from Cargo's working directory.
fn rewrite_arg(arg: &str, source: &source::Source, cwd: &Path) -> tg::Value {
	let path = Path::new(arg);
	if path.extension().is_none_or(|ext| ext != "rs") {
		return arg.to_owned().into();
	}
	let absolute = cwd.join(path);
	let Ok(relative) = absolute.strip_prefix(&source.directory) else {
		return arg.to_owned().into();
	};
	tg::Template::builder()
		.artifact(source.artifact.clone())
		.string(format!("/{}", relative.display()))
		.build()
		.into()
}

// Restore Cargo's paths in the logs and skip metadata already reported to Cargo.
pub(crate) async fn forward_logs(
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
	proxy::template_from_referent(&checkin_referent(Path::new(path)).await?)
}
