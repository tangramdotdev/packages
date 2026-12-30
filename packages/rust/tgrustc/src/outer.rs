use {
	crate::{
		args::{self, Args},
		checkout, driver, launcher, metadata, source,
	},
	futures::{FutureExt as _, TryStreamExt as _, future},
	std::{
		borrow::Cow,
		collections::{BTreeMap, BTreeSet},
		io::Write as _,
		path::{Path, PathBuf},
		time::{Duration, Instant},
	},
	tangram_client::prelude::*,
	tokio::io::AsyncWriteExt as _,
};

mod reuse;
#[cfg(test)]
mod tests;

struct DepfilePaths {
	directories: Vec<InputPath>,
	relative_out_dir: Option<(String, String)>,
}

// Keep the original input handle for the command and render its path only when rewriting text.
pub(crate) struct InputPath {
	artifact: tg::Artifact,
	pub(crate) host: PathBuf,
	subpath: String,
}

// A process that the proxy spawned, with the ID of its command and its outcome.
pub(crate) struct Spawned {
	pub(crate) cached: bool,
	pub(crate) command_id: tg::command::Id,
	pub(crate) outcome: tg::process::Outcome,
	pub(crate) process_id: tg::process::Id,
	reported: Option<metadata::Reported>,
}

// The phases of one wrapper invocation. `prepare` is the check-ins and the arg
// and env rewriting before the spawn; `materialize` is the checkout after it.
#[derive(Default)]
struct Timing {
	materialize: Duration,
	prepare: Duration,
	reused: usize,
	spawn: Duration,
}

impl InputPath {
	#[must_use]
	pub(crate) fn new(
		artifact: &tg::Artifact,
		host: impl Into<PathBuf>,
		subpath: impl Into<String>,
	) -> Self {
		Self {
			artifact: artifact.clone(),
			host: host.into(),
			subpath: subpath.into(),
		}
	}

	#[must_use]
	pub(crate) fn sandbox_path(&self, store: &str) -> String {
		format!("{store}/{}{}", self.artifact.id(), self.subpath)
	}
}

fn emit_proxy_complete(
	display_name: &str,
	cached: bool,
	timing: &Timing,
	process_id: &tg::process::Id,
	command_id: &tg::command::Id,
) {
	let prepare_ms = timing.prepare.as_millis();
	let reused = timing.reused;
	let elapsed_ms = timing.spawn.as_millis();
	let materialize_ms = timing.materialize.as_millis();
	eprintln!(
		"proxy_complete crate_name={display_name} cached={cached} prepare_ms={prepare_ms} elapsed_ms={elapsed_ms} materialize_ms={materialize_ms} process_id={process_id} command_id={command_id} reused_dirs={reused}"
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
	let (environment, directories) = future::join(
		build_env(&args.rustc, &source),
		reuse::load(&args, &executable),
	)
	.await;
	let (mut env, toolchain_artifact, files) = environment?;
	let host_dirs = host_dirs(&env, &source, files);

	// Procedural macros can open files relative to the crate when Cargo runs rustc there. Workspace members can have a different working directory.
	if args.source().is_some()
		&& std::env::var_os("CARGO_MANIFEST_DIR").is_some_and(|path| Path::new(&path) == cwd)
	{
		env.insert(
			"TGRUSTC_DRIVER_CWD".to_owned(),
			source.crate_template("").into(),
		);
	}

	// Link the executables that run in the sandbox with the SDK wrapper, including its signature on macOS.
	let build_script =
		std::env::var_os("TGRUSTC_PROXY_BUILD_SCRIPTS").is_some() && args.is_build_script();
	let test = std::env::var_os("TGRUSTC_PROXY_TESTS").is_some() && args.emits_executable();
	if test {
		env.insert("TGRUSTC_DRIVER".to_owned(), "test".to_owned().into());
	}
	if build_script || test {
		env.remove("TANGRAM_LINKER_PASSTHROUGH");
	}

	let spawn_args = build_spawn_args(
		&args,
		&toolchain_artifact,
		&source,
		&cwd,
		&host_dirs.directories,
		crate::host_cargo(),
		directories.as_ref(),
	)
	.await?;

	let name = args
		.crate_name
		.as_deref()
		.map_or_else(|| "rustc".to_owned(), |c| format!("rustc {c}"));
	let early = args.out_dir.as_deref().zip(args.early_metadata());
	if let Some((_, name)) = &early {
		env.insert(metadata::ENV.to_owned(), name.clone().into());
	}
	let process_arg = sandbox(name, executable, spawn_args, env)?;

	// Everything up to here is preparation: the source and driver check-ins,
	// and the arg and env rewriting.
	let mut timing = Timing {
		prepare: run_start.elapsed(),
		reused: directories.as_ref().map_or(0, |dirs| dirs.reused.get()),
		..Timing::default()
	};

	// Get every artifact through the process outcome so the client retains its ancestors.
	let spawn_start = Instant::now();
	let Spawned {
		cached,
		command_id,
		outcome,
		process_id,
		reported,
	} = spawn(process_arg, early).await?;
	timing.spawn = spawn_start.elapsed();
	let display_name = display_crate_name(args.crate_name.as_deref());

	// A failure after Cargo started dependents still fails the build.
	if outcome.exit != 0 {
		emit_proxy_complete(&display_name, cached, &timing, &process_id, &command_id);
	}

	let output_dir = process_output_or_exit(outcome, &process_id, "the sandbox", true).await?;

	// Check out the remaining outputs before forwarding the compiler log.
	let materialize_start = Instant::now();
	let mut metadata = Vec::new();
	if let Some(out_dir) = &args.out_dir {
		metadata =
			materialize_outputs(&output_dir, Path::new(out_dir), &host_dirs, reported).await?;

		reuse::remember(&args, Path::new(out_dir), &process_id);

		// Leave a launcher in place of a build script's executable, so that Cargo runs the build script through the runner.
		if build_script {
			launcher::install(Path::new(out_dir), &args)?;
		}
	}
	timing.materialize = materialize_start.elapsed();

	emit_proxy_complete(&display_name, cached, &timing, &process_id, &command_id);

	forward_logs(&output_dir, Ok, Some(metadata)).await?;

	Ok(())
}

// Compilations, build scripts and tests use the same sandbox and logging settings.
pub(crate) fn sandbox(
	name: String,
	executable: tg::command::Executable,
	args: tg::value::Array,
	env: tg::value::Map,
) -> tg::Result<tg::process::Arg> {
	let memory = match std::env::var_os("TGRUSTC_MEMORY") {
		Some(value) => deser_json::from_slice(value.as_encoded_bytes())
			.map_err(|error| tg::error!(!error, "invalid TGRUSTC_MEMORY"))?,
		None => None,
	};
	Ok(tg::process::Arg {
		args,
		env,
		executable: Some(executable),
		host: Some(tg::host::current().to_owned()),
		memory,
		name: name.into(),
		retry: std::env::var("TGRUSTC_RETRY").is_ok_and(|value| value == "1"),
		sandbox: Some(tg::process::SandboxArg::Bool(true)),
		stderr: tg::process::Stdio::Log,
		stdin: tg::process::Stdio::Null,
		stdout: tg::process::Stdio::Log,
		..Default::default()
	})
}

// Spawn a process and wait for its outcome.
pub(crate) async fn spawn(
	arg: tg::process::Arg,
	early: Option<(&str, String)>,
) -> tg::Result<Spawned> {
	// The server usually includes the command ID in the spawn response.
	// Save it for diagnostics so we need no separate process lookup on a cache hit.
	let mut command_id = None;
	let process: tg::Process = tg::Process::spawn_with_progress(
		arg,
		tg::process::spawn::Options::default(),
		async |mut events| {
			let mut last = None;
			while let Some(event) = events.try_next().await? {
				last = event.try_unwrap_output().ok();
			}
			let output = last.ok_or_else(|| tg::error!("missing process spawn output"))?;
			command_id.clone_from(&output.command);
			Ok(output)
		},
	)
	.boxed()
	.await?;
	let process_id = process.id().unwrap_right().clone();
	let cached = process.cached().unwrap_or(false);
	let wait = process.wait(tg::process::wait::Options::default());
	// Stop watching as soon as the compiler finishes. A cache hit already has all outputs.
	let mut reported = None;
	let outcome = if let Some((dir, name)) = early.filter(|_| !cached) {
		match future::select(Box::pin(wait), Box::pin(metadata::observe(&process, &name))).await {
			future::Either::Left((result, _)) => result?,
			future::Either::Right((result, wait)) => {
				let installation = match result {
					Ok(Some((directory, artifact))) => {
						metadata::Reported::install(&directory, artifact, Path::new(dir), &name)
							.await
							.map(Some)
					},
					_ => Ok(None),
				};
				// Preserve compiler diagnostics and exit status even if installation failed.
				let result = wait.await?;
				if result.exit == 0 {
					reported = installation?;
				}
				result
			},
		}
	} else {
		wait.await?
	};
	let command_id = match command_id {
		Some(id) => id,
		None => match process.command().await? {
			tg::Either::Left(command) => command.id()?,
			tg::Either::Right(command) => command.id(),
		},
	};
	append_spawn_log(&process_id);
	let spawned = Spawned {
		cached,
		command_id,
		outcome,
		process_id,
		reported,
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

// Match the sandbox inputs to their host paths for rustc's path remapping and Cargo's depfiles.
fn host_dirs(env: &tg::value::Map, source: &source::Source, files: Vec<InputPath>) -> DepfilePaths {
	let mut directories = vec![InputPath::new(&source.artifact, &source.directory, "")];
	directories.extend(files);
	if let Some(out_dir) = std::env::var_os("OUT_DIR") {
		let out_dir = PathBuf::from(out_dir);
		if let Some((_, relative)) = &source.relative_out_dir {
			let subpath = format!("/{}", source::OUT_DIR_NAME);
			directories.push(InputPath::new(&source.artifact, &out_dir, subpath));
			if let Some(path) = &source.path {
				let subpath = format!("/{}/{relative}", path.display());
				directories.push(InputPath::new(&source.artifact, &out_dir, subpath));
			}
		}
		if let Some(tg::Value::Template(template)) = env.get("OUT_DIR")
			&& let [tg::template::Component::Artifact(artifact)] = template.components.as_slice()
		{
			directories.push(InputPath::new(artifact, out_dir, ""));
		}
	}

	// Replace the generated directory's aliases before the source root that contains them.
	directories.sort_by_key(|input| std::cmp::Reverse(input.subpath.len()));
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
) -> tg::Result<(tg::value::Map, tg::Artifact, Vec<InputPath>)> {
	let mut env = environment().await?;
	let variables = live_variables(&env);
	let values = future::try_join_all(variables.map(|(name, raw)| async move {
		let value = proxy::environment_value(&name, &raw, template_from_root).await?;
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

	env.insert("TGRUSTC_DRIVER".to_owned(), "1".to_owned().into());
	Ok((env, toolchain_artifact, files))
}

// Check in each file of the Cargo source that a variable names by its host path, such as one that Cargo's configuration sets relative to the workspace, so that the path resolves in the sandbox. Return the path of each file in the sandbox's store and its host path.
pub(crate) async fn checkin_source_files(env: &mut tg::value::Map) -> tg::Result<Vec<InputPath>> {
	let Some(source_dir) = std::env::var_os("TGRUSTC_SOURCE_DIR").map(PathBuf::from) else {
		return Ok(Vec::new());
	};
	let mut files = Vec::new();
	for (name, value) in env.iter_mut() {
		if is_test_executable(name) || name == "CARGO_MANIFEST_PATH" || has_secret(value) {
			continue;
		}
		// A path into a source in the store has already become a template of the entire source.
		// Use the original path to check in only the named file, as for a live workspace.
		let path = match value {
			tg::Value::String(string) => PathBuf::from(&*string),
			tg::Value::Template(_) => {
				let Some(path) = std::env::var_os(name).map(PathBuf::from) else {
					continue;
				};
				if !path.starts_with(&source_dir) {
					continue;
				}
				path
			},
			_ => continue,
		};
		let Some((artifact, subpath)) = source::checkin_file(&path, &source_dir).await? else {
			continue;
		};
		let subpath = format!("/{}", subpath.display());
		files.push(InputPath::new(&artifact, path, &subpath));
		let template = tg::Template::with_components([
			tg::template::Component::Artifact(artifact),
			tg::template::Component::String(subpath),
		]);
		*value = tg::Value::Template(template);
	}

	Ok(files)
}

// Cargo can replace an executable that a test runs without compiling the test again.
pub(crate) fn is_test_executable(name: &str) -> bool {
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
		let _ = writeln!(f, "{process_id}");
	}
}

async fn materialize_outputs(
	output_dir: &tg::Directory,
	out_dir: &Path,
	host_dirs: &DepfilePaths,
	reported: Option<metadata::Reported>,
) -> tg::Result<Vec<PathBuf>> {
	let build = output_dir
		.get("build")
		.await?
		.try_unwrap_directory()
		.map_err(|_| tg::error!("expected build/ to be a directory"))?;

	// Dependents can be reading the reported file. Verify it and leave it in place.
	let mut entries = build.entries().await?;
	let build = if let Some(reported) = &reported {
		reported.reconcile(&mut entries)?;
		let remaining = tg::Directory::with_entries(entries.clone());
		remaining.store().await?;
		remaining
	} else {
		build
	};
	let (producer_store, consumer_store) = future::try_join(
		driver::store(output_dir),
		checkout::entries(&build, out_dir, false),
	)
	.await?;

	// Restore the paths that Cargo checks when deciding whether to rebuild the crate.
	let depfiles = entries
		.keys()
		.filter(|name| {
			Path::new(name)
				.extension()
				.is_some_and(|extension| extension == "d")
		})
		.cloned()
		.collect::<Vec<_>>();
	rewrite_depfile_paths(
		out_dir,
		&depfiles,
		host_dirs,
		&producer_store,
		&consumer_store,
	)
	.await?;

	// Only announce metadata that we installed in Cargo's output directory.
	let metadata = entries
		.into_iter()
		.filter(|(name, artifact)| {
			artifact.is_file()
				&& Path::new(name)
					.extension()
					.is_some_and(|ext| ext == "rmeta")
		})
		.map(|(name, _)| out_dir.join(name))
		.collect();

	if let Some(reported) = reported {
		reported.confirm()?;
	}
	Ok(metadata)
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
		.map(|input| (input.sandbox_path(&sandbox_store), input.host.as_path()))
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
	compiler: bool,
) -> tg::Result<tg::Directory> {
	if outcome.exit != 0 {
		if let Some(output) = outcome.output.as_ref()
			&& let Ok(object) = output.clone().try_unwrap_object()
			&& let Ok(output_dir) = object.try_unwrap_directory()
		{
			// A failed compilation leaves no metadata for Cargo to use.
			forward_logs(&output_dir, Ok, compiler.then(Vec::new)).await?;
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

// Inherit Cargo's environment while letting the sandbox provide its connection, working directory and temporary directory.
pub(crate) async fn environment() -> tg::Result<tg::value::Map> {
	let mut env = tg::process::env::env()?;
	let host = crate::host_cargo();
	env.retain(|name, value| inherited(name, value, host));
	// The serialized environment can be stale after a shell override. Preserve
	// secret references without letting an environment string supply a handle.
	for (name, value) in &mut env {
		if !has_secret(value) {
			*value = std::env::var(name)
				.map_err(|error| tg::error!(!error, "missing live environment variable"))?
				.into();
		} else if let tg::Value::Template(template) = value {
			for component in &mut template.components {
				if let tg::template::Component::Artifact(artifact) = component {
					*artifact = crate::inputs::get(&artifact.id()).await?;
				}
			}
		}
	}
	Ok(env)
}

fn inherited(name: &str, value: &tg::Value, host: bool) -> bool {
	if name.starts_with("TGRUSTC_") || name.starts_with("TANGRAM_ENV_") {
		return false;
	}
	match name {
		"TANGRAM_CONFIG" | "TANGRAM_DIRECTORY" | "TANGRAM_MODE" | "TANGRAM_OUTPUT"
		| "TANGRAM_START" | "TANGRAM_TOKEN" | "TANGRAM_TRACING" | "TANGRAM_URL" | "TMPDIR" => false,
		// A sandbox cannot use the parent process's jobserver file descriptors.
		"CARGO_MAKEFLAGS" | "MAKEFLAGS" => {
			!matches!(value, tg::Value::String(flags) if flags.split_ascii_whitespace().any(|flag| flag.starts_with("--jobserver-auth=") || flag.starts_with("--jobserver-fds=")))
		},
		// The outer sandbox creates these private paths for each build. Keep the caller's paths when Cargo runs on the host.
		"CARGO_HOME" | "CARGO_TARGET_DIR" | "PWD" | "OLDPWD" => host || !value.is_string(),
		_ => true,
	}
}

// Use live shell overrides when recovering artifact paths. Keep Tangram secrets as references so the command does not record their values.
pub(crate) fn live_variables(env: &tg::value::Map) -> impl Iterator<Item = (String, String)> {
	env.iter().filter_map(|(name, value)| {
		if matches!(
			name.as_str(),
			"OUT_DIR" | "CARGO_MANIFEST_DIR" | "CARGO_MANIFEST_PATH"
		) || has_secret(value)
		{
			return None;
		}
		let tg::Value::String(raw) = value else {
			return None;
		};
		Some((name.clone(), raw.clone()))
	})
}

fn has_secret(value: &tg::Value) -> bool {
	match value {
		tg::Value::Secret(_) => true,
		tg::Value::Template(template) => template
			.components
			.iter()
			.any(tg::template::Component::is_secret),
		_ => false,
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
		return proxy::environment_value(key, &path_str, template_from_root)
			.await
			.map(Some);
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
	rewrite_directory(env, dir, &dir_template);
}

// Use the same artifact paths for generated files at compile time and at test time.
pub(crate) fn rewrite_directory(env: &mut tg::value::Map, dir: &str, dir_template: &tg::Template) {
	for (name, value) in env.iter_mut() {
		if is_test_executable(name) || has_secret(value) {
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
	args: &Args,
	toolchain_artifact: &tg::Artifact,
	source: &source::Source,
	cwd: &Path,
	directories: &[InputPath],
	host_cargo: bool,
	reuse: Option<&reuse::Directories>,
) -> tg::Result<tg::value::Array> {
	let rustc_template = tg::Template::builder()
		.artifact(toolchain_artifact.clone())
		.string("/bin/rustc")
		.build();
	// Remove the incremental compilation directory, which is a host path that the sandbox cannot create and that would vary the key with the target directory.
	let passthrough = args::without_incremental(&args.passthrough);
	let links = args.links();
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
			futures.push(search_path_args(value, links, reuse).boxed_local());
			continue;
		}
		if let Some(value) = arg.strip_prefix("--extern=") {
			futures.push(extern_args(value).boxed_local());
			continue;
		}
		if let Some(value) = arg.strip_prefix("-L") {
			futures.push(search_path_args(value, links, reuse).boxed_local());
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
		if arg == "--remap-path-prefix" {
			let value = iter
				.next()
				.ok_or_else(|| tg::error!("expected a path prefix mapping"))?;
			raw = Cow::Owned(format!("--remap-path-prefix={value}"));
		}
		if let Some(value) = raw.strip_prefix("--remap-path-prefix=")
			&& let Some(mappings) = remap_path_prefix(value, directories, args.out_dir.as_deref())
		{
			futures.push(future::ok(mappings).boxed_local());
			continue;
		}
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
				proxy::template_from_string(raw, template_from_root)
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

// Apply Cargo's path prefixes to the checked-in inputs. Leave unrelated mappings to the usual argument handling.
fn remap_path_prefix(
	value: &str,
	directories: &[InputPath],
	out_dir: Option<&str>,
) -> Option<Vec<tg::Value>> {
	let (from, to) = value.rsplit_once('=')?;
	let from = Path::new(from);
	if !from.is_absolute() {
		return None;
	}
	// Cargo passes workspace sources as relative paths without a leading dot.
	let to = if to == "." { "" } else { to };
	let mut mappings = Vec::new();
	// The last matching rule wins, so the more specific sandbox paths come last.
	for input in directories.iter().rev() {
		let Ok(relative) = input.host.strip_prefix(from) else {
			continue;
		};
		let destination = if relative.as_os_str().is_empty() {
			PathBuf::from(to)
		} else {
			Path::new(to).join(relative)
		};
		let mapping = tg::Template::builder()
			.string("--remap-path-prefix=")
			.artifact(input.artifact.clone())
			.string(format!("{}={}", input.subpath, destination.display()))
			.build();
		mappings.push(mapping.into());
	}
	// The driver remaps its own output directory. Only generated inputs need Cargo's build directory mapping.
	let build_dir =
		to == "/cargo/build-dir" && out_dir.is_some_and(|path| Path::new(path).starts_with(from));
	(build_dir || !mappings.is_empty()).then_some(mappings)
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

async fn search_path_args(
	value: &str,
	links: bool,
	reuse: Option<&reuse::Directories>,
) -> tg::Result<Vec<tg::Value>> {
	let Some(value) = rewrite_search_path(value, links, reuse).await? else {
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
async fn rewrite_search_path(
	value: &str,
	links: bool,
	reuse: Option<&reuse::Directories>,
) -> tg::Result<Option<tg::Value>> {
	let (prefix, path) = match value.split_once('=') {
		Some((kind, p)) => (format!("{kind}="), p),
		None => (String::new(), value),
	};
	let p = Path::new(path);
	if proxy::is_artifact_path(p)? {
		let template = proxy::template_from_string(value, template_from_root).await?;
		return Ok(Some(template.into()));
	}
	// For a target unit, Cargo's new build-dir layout passes a host `dependency=` directory that it never creates. Rustc ignores a missing search directory, so drop it rather than let its absolute path vary the command.
	if prefix == "dependency=" && p.is_absolute() && !p.exists() {
		return Ok(None);
	}
	if !p.is_absolute() || !p.is_dir() {
		return Ok(Some(tg::Value::String(value.to_owned())));
	}
	let reuse = reuse.filter(|_| prefix == "dependency=" && !links);
	let artifact = checkin_loadable_search_path(p, links, reuse).await?;
	let template = tg::Template::with_components([
		tg::template::Component::String(prefix),
		tg::template::Component::Artifact(artifact),
	]);
	Ok(Some(tg::Value::Template(template)))
}

async fn checkin_loadable_search_path(
	p: &Path,
	links: bool,
	reuse: Option<&reuse::Directories>,
) -> tg::Result<tg::Artifact> {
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
	if let Some(directories) = reuse
		&& let Some(directory) = reuse::find(directories, &paths)
	{
		return Ok(directory.into());
	}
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
		// Compiler libraries refer directly to their source and generated files.
		// They have no specifiers to lock. Keep all ordinary checkin verification.
		let lock = if library_references(&path).is_some() {
			None
		} else {
			Some(tg::checkin::Lock::default())
		};
		let (artifact, _) = checkin_path(&path, lock).await?;
		Ok::<_, tg::Error>((name, artifact))
	}))
	.await?;
	Ok(entries.into_iter().collect())
}

// Limit the fast path to ordinary Rust library outputs with direct dependencies.
fn library_references(path: &Path) -> Option<Vec<tg::Reference>> {
	if !driver::is_library_output(path.file_name()?.to_str()?)
		|| !path.symlink_metadata().ok()?.is_file()
		|| tg::file::xattrs::read_lock(path).ok()?.is_some()
		|| tg::file::xattrs::read_module(path).ok()?.is_some()
	{
		return None;
	}
	let dependencies = tg::file::xattrs::read(path).ok()?.dependencies?;
	dependencies
		.iter()
		.all(|reference| {
			matches!(reference.node(), tg::reference::Node::Id(_))
				&& reference.export().is_none()
				&& *reference.options()
					== tg::reference::Options {
						name: reference.options().name.clone(),
						..Default::default()
					}
		})
		.then_some(dependencies)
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
	let (artifact, _) = checkin_path(path, Some(tg::checkin::Lock::default())).await?;
	Ok(artifact)
}

async fn checkin_path(
	path: &Path,
	lock: Option<tg::checkin::Lock>,
) -> tg::Result<(tg::Artifact, tg::Template)> {
	let arg = tg::checkin::Arg {
		options: tg::checkin::Options {
			deterministic: true,
			ignore: true,
			lock,
			root: true,
			watch: Some(false),
			..Default::default()
		},
		path: std::path::absolute(path)
			.map_err(|error| tg::error!(!error, "invalid checkin path"))?,
		updates: vec![],
	};
	let output = tg::checkin(arg).await?;
	let (root, path) = match output.source {
		// Only a local checkin creates an artifact. A store checkin can
		// simply echo the ID in the path, even without loading the object.
		tg::checkin::Source::Path { .. } => (tg::Artifact::with_id(output.artifact.clone()), None),
		tg::checkin::Source::Store { id, path } => (crate::inputs::get(&id).await?, path),
	};
	let mut template = tg::Template::builder().artifact(root.clone());
	let artifact = if let Some(path) = path {
		template = template.string(format!("/{}", path.display()));
		let directory = root
			.try_unwrap_directory()
			.map_err(|_| tg::error!("expected a directory input"))?;
		directory.get(path).await?
	} else {
		root
	};
	if artifact.id() != output.artifact {
		return Err(tg::error!("the store path does not match the Cargo input"));
	}
	Ok((artifact, template.build()))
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

// Restore Cargo's paths in the logs, leaving the runner's stderr unchanged.
pub(crate) async fn forward_logs(
	output_dir: &tg::Directory,
	rewrite: impl FnOnce(Vec<u8>) -> tg::Result<Vec<u8>>,
	metadata: Option<Vec<PathBuf>>,
) -> tg::Result<()> {
	if let Ok(artifact) = output_dir.get("log/stdout").await
		&& let Ok(file) = artifact.try_unwrap_file()
	{
		let bytes = rewrite(file.bytes().await?)?;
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
		let bytes = match metadata {
			Some(paths) => compiler_stderr(&bytes, paths)?,
			None => bytes,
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

// Report each installed metadata file once, even if rustc reported it before a later compilation failure.
fn compiler_stderr(bytes: &[u8], mut metadata: Vec<PathBuf>) -> tg::Result<Vec<u8>> {
	let mut output = Vec::with_capacity(bytes.len());
	for line in bytes.split_inclusive(|byte| *byte == b'\n') {
		let Some(mut message) = metadata::notification(line) else {
			output.extend_from_slice(line);
			continue;
		};

		// Skip files that were already reported or never installed.
		let Some(path) = message
			.get("artifact")
			.and_then(|path| path.deserialize::<String>().ok())
		else {
			continue;
		};
		let name = Path::new(&path).file_name();
		let Some(index) = metadata.iter().position(|path| path.file_name() == name) else {
			continue;
		};
		let path = metadata.swap_remove(index);
		let value = deser_json::RawJson::encode(&path.to_string_lossy())
			.map_err(|error| tg::error!(!error, "failed to encode the metadata path"))?;
		message.insert("artifact".to_owned(), value);
		let line = deser_json::to_string(&message)
			.map_err(|error| tg::error!(!error, "failed to encode the metadata notification"))?;
		output.extend_from_slice(line.as_bytes());
		output.push(b'\n');
	}

	Ok(output)
}

// These paths have already been separated by the caller's argument/environment grammar.
pub(crate) async fn template_from_path(path: &str) -> tg::Result<tg::Template> {
	let (_, template) = checkin_path(Path::new(path), Some(tg::checkin::Lock::default())).await?;
	Ok(template)
}

// The shared rewriter passes just the store root, leaving any suffix
// in the template. Select its handle from the declared Cargo inputs.
pub(crate) async fn template_from_root(path: &str) -> tg::Result<tg::Template> {
	let id = Path::new(path)
		.file_name()
		.and_then(|name| name.to_str())
		.and_then(|name| name.parse().ok())
		.ok_or_else(|| tg::error!("expected a store root"))?;
	let artifact = crate::inputs::get(&id).await?;
	Ok(tg::Template::builder().artifact(artifact).build())
}
