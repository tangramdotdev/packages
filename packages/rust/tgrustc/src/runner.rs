use {
	crate::{checkout, driver, outer, source},
	futures::future,
	std::{
		collections::BTreeSet,
		fs::{self, File},
		os::unix::process::CommandExt as _,
		path::{Path, PathBuf},
		process::Command,
		time::Instant,
	},
	tangram_client::prelude::*,
};

#[cfg(test)]
mod tests;

// Literal name used as `OUT_DIR` inside the runner sandbox. The driver
// writes the build script's outputs under `$TANGRAM_OUTPUT/<placeholder>/`;
// the outer rewrites every occurrence in stdout to cargo's real `OUT_DIR`
// before forwarding, so cached stdout stays sandbox-agnostic.
const OUT_DIR_PLACEHOLDER: &str = "@@TGRUSTC_OUT_DIR@@";

// The placeholder for the directory of the build script's source, which the outer replaces with the host's directory.
const SOURCE_PLACEHOLDER: &str = "@@TGRUSTC_SOURCE@@";

// The placeholder for the path to `OUT_DIR` relative to the manifest directory, which the outer replaces with the path to Cargo's `OUT_DIR` relative to Cargo's manifest directory.
const RELATIVE_OUT_DIR_PLACEHOLDER: &str = "@@TGRUSTC_RELATIVE_OUT_DIR@@";

#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Kind {
	BuildScript,
	Test,
}

pub async fn run(kind: Kind) -> tg::Result<()> {
	let start = Instant::now();

	// Read the executable and the arguments that Cargo passed to the runner.
	let binary = std::env::args()
		.nth(2)
		.ok_or_else(|| tg::error!("expected the path to an executable"))?;
	let extra_args = std::env::args().skip(3);
	let crate_name = std::env::var("CARGO_PKG_NAME").unwrap_or_else(|_| "unknown".into());

	// Run the build script directly if it cannot run in a sandbox.
	if kind == Kind::BuildScript && passthrough(&crate_name) {
		let error = Command::new(&binary).args(extra_args).exec();
		return Err(tg::error!("failed to exec the build script: {error}"));
	}

	// Keep the linked executable and its dependencies together.
	let path = Path::new(&binary);
	let mut artifact = outer::checkin(path)
		.await?
		.try_unwrap_file()
		.map_err(|_| tg::error!("expected the executable to be a file"))?;

	// Support a build script without an executable bit.
	if !artifact.executable().await? {
		artifact = tg::File::builder()
			.contents(artifact.contents().await?)
			.dependencies(artifact.dependencies().await?)
			.executable(true)
			.build()?;
	}
	let binary_template = tg::Template::builder().artifact(artifact).build();

	// Give a test the same crate directory that rustc used for CARGO_MANIFEST_DIR.
	let manifest_dir = std::env::var("CARGO_MANIFEST_DIR")
		.map_err(|_| tg::error!("CARGO_MANIFEST_DIR is not set"))?;
	let manifest = Path::new(&manifest_dir);
	let (source_artifact, source_dir) = match kind {
		Kind::BuildScript => source(manifest).await?,
		Kind::Test => {
			let source = source::checkin_crate(manifest).await?;
			(source.artifact, source.directory)
		},
	};
	let manifest_subpath = manifest
		.strip_prefix(&source_dir)
		.map_err(|error| tg::error!(!error, "expected the crate to be in its source"))?
		.to_string_lossy()
		.into_owned();
	let source_template = tg::Template::builder().artifact(source_artifact).build();

	// Run the executable once for these inputs.
	let (executable, (env, files)) = future::try_join(
		outer::driver(),
		build_env(kind, path, source_template, &manifest_subpath),
	)
	.await?;
	let mut args = vec![tg::Value::Template(binary_template)];
	for arg in extra_args {
		args.push(
			proxy::template_from_string(&arg, outer::template_from_path)
				.await?
				.into(),
		);
	}
	// A path in the script's stdout can refer to an input of this invocation.
	let inputs = args
		.iter()
		.chain(env.values())
		.flat_map(tg::Value::objects)
		.filter_map(|object| tg::Artifact::try_from(object).ok())
		.map(|artifact| artifact.id())
		.collect::<BTreeSet<_>>();
	let (name, event) = match kind {
		Kind::BuildScript => (format!("build-script {crate_name}"), "runner_complete"),
		Kind::Test => {
			let filename = path.file_name().unwrap_or_default().to_string_lossy();
			(format!("test {filename}"), "test_complete")
		},
	};
	let outer::Spawned {
		cached,
		command_id,
		outcome,
		process_id,
		..
	} = outer::spawn(outer::sandbox(name, executable, args, env)?, None).await?;
	let elapsed_ms = start.elapsed().as_millis();
	eprintln!(
		"{event} crate_name={crate_name} cached={cached} elapsed_ms={elapsed_ms} process_id={process_id} command_id={command_id}"
	);

	// Replay test output verbatim, including on failure.
	let output_dir =
		outer::process_output_or_exit(outcome, &process_id, "the runner", false).await?;
	if kind == Kind::Test {
		return outer::forward_logs(&output_dir, Ok, None).await;
	}

	replay(
		&output_dir,
		&process_id,
		&manifest_dir,
		&source_dir,
		&files,
		&inputs,
	)
	.await
}

async fn replay(
	output_dir: &tg::Directory,
	process_id: &tg::process::Id,
	manifest_dir: &str,
	source_dir: &Path,
	files: &[outer::InputPath],
	inputs: &BTreeSet<tg::artifact::Id>,
) -> tg::Result<()> {
	let cargo_out_dir = std::env::var("OUT_DIR").map_err(|_| {
		tg::error!("OUT_DIR is not set; cargo did not provide a build-script out dir")
	})?;
	let build_dir = output_dir
		.get(OUT_DIR_PLACEHOLDER)
		.await?
		.try_unwrap_directory()
		.map_err(|_| {
			tg::error!(
				"expected '{OUT_DIR_PLACEHOLDER}' directory in runner output (id {process_id})"
			)
		})?;
	let (producer_store, consumer_store) = future::try_join(
		driver::store(output_dir),
		checkout::entries(&build_dir, Path::new(&cargo_out_dir), true),
	)
	.await?;

	// Forward the build script's logs with Cargo's paths in place of the placeholders, and the host's store in place of the sandbox's.
	let substitutions = substitutions(
		manifest_dir,
		&cargo_out_dir,
		source_dir,
		&producer_store,
		&consumer_store,
		files,
	);
	outer::forward_logs(
		output_dir,
		|bytes| {
			let mut text = String::from_utf8_lossy(&bytes).into_owned();
			for (from, to) in substitutions {
				text = text.replace(&from, &to);
			}
			validate_directives(&text, &consumer_store, inputs)?;
			Ok(text.into_bytes())
		},
		None,
	)
	.await
}

// Check before writing any directives to Cargo, including on a cache hit.
// The driver's generated files are already mapped to Cargo's local OUT_DIR.
fn validate_directives(
	text: &str,
	store: &Path,
	inputs: &BTreeSet<tg::artifact::Id>,
) -> tg::Result<()> {
	let prefix = format!("{}/", store.display());
	for line in text.lines() {
		let Some(directive) = line.trim_start().strip_prefix("cargo:") else {
			continue;
		};
		let directive = directive.strip_prefix(':').unwrap_or(directive);
		if directive.starts_with("warning=") || directive.starts_with("error=") {
			continue;
		}
		for prefix in [prefix.as_str(), "/store/", "/checkouts/"] {
			for path in directive.split(prefix).skip(1) {
				let root = path
					.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
					.next()
					.unwrap();
				if let Ok(id) = root.parse::<tg::artifact::Id>()
					&& !inputs.contains(&id)
				{
					return Err(
						tg::error!(%id, "build script directive refers to an undeclared artifact"),
					);
				}
			}
		}
	}
	Ok(())
}

// Get the replacements for the paths in the build script's logs. Name each file of the Cargo source by its host path before the store, so that Cargo watches the caller's file.
fn substitutions(
	manifest_dir: &str,
	out_dir: &str,
	source_dir: &Path,
	sandbox_store: &Path,
	store: &Path,
	files: &[outer::InputPath],
) -> Vec<(String, String)> {
	let relative_out_dir = source::relative_path(Path::new(manifest_dir), Path::new(out_dir));
	let sandbox_store = sandbox_store.display().to_string();
	let files = files.iter().map(|input| {
		let sandbox = input.sandbox_path(&sandbox_store);
		(sandbox, input.host.display().to_string())
	});
	files
		.chain([
			(sandbox_store.clone(), store.display().to_string()),
			(
				RELATIVE_OUT_DIR_PLACEHOLDER.to_owned(),
				relative_out_dir.display().to_string(),
			),
			(OUT_DIR_PLACEHOLDER.to_owned(), out_dir.to_owned()),
			(
				SOURCE_PLACEHOLDER.to_owned(),
				source_dir.display().to_string(),
			),
		])
		.collect()
}

// Only a nested workspace crate needs files outside its own directory.
async fn source(manifest_dir: &Path) -> tg::Result<(tg::Artifact, PathBuf)> {
	let root = std::env::var_os("TGRUSTC_SOURCE_DIR").map(PathBuf::from);
	let root = root.as_deref().unwrap_or(manifest_dir);
	let path = manifest_dir.strip_prefix(root).unwrap_or(Path::new(""));
	if path.as_os_str().is_empty() {
		return Ok((outer::checkin(manifest_dir).await?, manifest_dir.to_owned()));
	}

	// Only a filtered workspace needs the current crate's sources restored.
	let Some(workspace) = outer::checkin_env_artifact("TGRUSTC_RUNNER_WORKSPACE").await? else {
		return Ok((outer::checkin(root).await?, root.to_owned()));
	};
	let crate_artifact = outer::checkin(manifest_dir).await?;
	let workspace = workspace
		.try_unwrap_directory()
		.map_err(|_| tg::error!("expected the workspace to be a directory"))?
		.to_builder()
		.await?
		.add(path, crate_artifact)
		.await?
		.build();
	workspace.store().await?;
	Ok((workspace.into(), root.to_owned()))
}

// Read the live environment so shell exports reach the sandbox.
async fn build_env(
	kind: Kind,
	path: &Path,
	source_template: tg::Template,
	manifest_subpath: &str,
) -> tg::Result<(tg::value::Map, Vec<outer::InputPath>)> {
	// The driver sets these paths relative to its own sandbox.
	let mut env = outer::environment().await?;
	for name in ["OUT_DIR", "CARGO_MANIFEST_DIR", "CARGO_MANIFEST_PATH"] {
		env.remove(name);
	}
	let variables = outer::live_variables(&env);
	let values = future::try_join_all(variables.map(|(name, raw)| async move {
		// Check in a path that a dependency's build script exported from outside of the store, such as an include directory in its `OUT_DIR`.
		let value = if is_exported_path(&name, &raw).await? {
			tg::Value::Template(outer::template_from_path(&raw).await?)
		} else {
			proxy::environment_value(&name, &raw, outer::template_from_path).await?
		};
		Ok::<_, tg::Error>((name, value))
	}));

	// Check in the artifacts that the variables name, the toolchain, and the SDK concurrently.
	let (values, toolchain_artifact, sdk_artifact) = future::try_join3(
		values,
		outer::checkin_env_artifact("TGRUSTC_SANDBOX_TOOLCHAIN"),
		outer::checkin_env_artifact("TGRUSTC_SANDBOX_SDK"),
	)
	.await?;
	env.extend(values);

	let files = outer::checkin_source_files(&mut env).await?;

	if kind == Kind::Test {
		add_test_env(&mut env, path).await?;
	}

	if let Some(sdk) = sdk_artifact {
		outer::prepend_sdk_to_path(&mut env, sdk);
	}

	// Give the executable access to rustc and Cargo in the sandbox.
	if let Some(toolchain) = toolchain_artifact {
		for (key, path) in [("CARGO", "/bin/cargo"), ("RUSTC", "/bin/rustc")] {
			let template = tg::Template::builder()
				.artifact(toolchain.clone())
				.string(path)
				.build();
			env.insert(key.to_owned(), template.into());
		}
		outer::prepend_sdk_to_path(&mut env, toolchain);
	}

	let driver = match kind {
		Kind::BuildScript => "build-script",
		Kind::Test => "test",
	};
	env.insert("TGRUSTC_RUNNER_DRIVER".to_owned(), driver.to_owned().into());
	env.insert(
		"TGRUSTC_RUNNER_SOURCE".to_owned(),
		tg::Value::Template(source_template),
	);
	if !manifest_subpath.is_empty() {
		env.insert(
			"TGRUSTC_RUNNER_MANIFEST_SUBPATH".to_owned(),
			tg::Value::String(manifest_subpath.to_owned()),
		);
	}
	Ok((env, files))
}

// Add the inputs that a test finds through the paths that Cargo and rustc gave it.
async fn add_test_env(env: &mut tg::value::Map, path: &Path) -> tg::Result<()> {
	// Cargo sets CARGO_BIN_EXE_* even for a binary that its required features disabled.
	for (name, path) in std::env::vars().filter(|(name, _)| outer::is_test_executable(name)) {
		if !test_input_exists(Path::new(&path)).await? {
			continue;
		}
		let executable = outer::template_from_path(&path).await?;
		env.insert(format!("TGRUSTC_{name}"), executable.into());
	}

	// Cargo passes a build script's rustc-env values to tests without setting OUT_DIR itself.
	let mut directories = BTreeSet::new();
	for (name, value) in env.iter() {
		let tg::Value::String(value) = value else {
			continue;
		};
		if !outer::is_test_executable(name) && name != "LD_LIBRARY_PATH" {
			directories.extend(value.split(':').filter_map(output_directory));
		}
	}
	for directory in directories {
		if !test_input_exists(&directory).await? {
			continue;
		}
		let artifact = outer::checkin(&directory).await?;
		let template = tg::Template::builder().artifact(artifact).build();
		outer::rewrite_directory(env, &directory.to_string_lossy(), &template);
	}

	// Include the shared libraries that Cargo lets the test load by name.
	if let Ok(value) = std::env::var("LD_LIBRARY_PATH") {
		let value = library_path(&value).await?;
		env.insert("LD_LIBRARY_PATH".to_owned(), value.into());
	}

	// Name the directory that Cargo passed to `env!` as `CARGO_TARGET_TMPDIR`, which it does not set when it runs the test.
	if let Some(directory) = target_tmpdir(path) {
		let directory = directory.display().to_string();
		env.insert("TGRUSTC_RUNNER_TMPDIR".to_owned(), directory.into());
	}

	Ok(())
}

// Only a missing input may be omitted from the cache key.
async fn test_input_exists(path: &Path) -> tg::Result<bool> {
	tokio::fs::try_exists(path).await.map_err(
		|source| tg::error!(!source, path = %path.display(), "failed to inspect the test input"),
	)
}

// Find the Cargo output directory containing a generated file, including with a separate build directory.
fn output_directory(value: &str) -> Option<PathBuf> {
	let path = Path::new(value);
	if !path.is_absolute() {
		return None;
	}
	let directory = path.ancestors().find(|directory| {
		directory.ends_with("out") && checkout::profile_directory(directory).is_some()
	})?;

	Some(directory.to_owned())
}

// Replace each of Cargo's directories in a library search path with an artifact that holds the directory's shared libraries.
async fn library_path(value: &str) -> tg::Result<tg::Template> {
	let mut template = tg::Template::builder();
	for (index, entry) in value.split(':').enumerate() {
		if index > 0 {
			template = template.string(":");
		}
		let path = Path::new(entry);
		if !path.is_absolute() || !path.is_dir() || proxy::is_artifact_path(path)? {
			let entry = proxy::template_from_string(entry, outer::template_from_path).await?;
			template = template.components(entry.components);
			continue;
		}
		let mut libraries = tg::Directory::builder();
		for name in shared_libraries(path)? {
			let artifact = outer::checkin(&path.join(&name)).await?;
			libraries = libraries.entry(name, artifact);
		}
		let libraries = libraries.build();
		libraries.store().await?;
		template = template.artifact(libraries);
	}
	let template = template.build();

	Ok(template)
}

// List the names of the shared libraries in a directory.
fn shared_libraries(directory: &Path) -> tg::Result<Vec<String>> {
	let entries = fs::read_dir(directory).map_err(
		|source| tg::error!(!source, path = %directory.display(), "failed to read the library directory"),
	)?;
	let mut names = Vec::new();
	for entry in entries {
		let entry =
			entry.map_err(|source| tg::error!(!source, "failed to read a directory entry"))?;
		let Ok(name) = entry.file_name().into_string() else {
			continue;
		};
		if format!("{name}.").contains(".so.") && entry.path().is_file() {
			names.push(name);
		}
	}
	names.sort();
	Ok(names)
}

// Get the temporary directory that Cargo creates for integration tests beside the profile directory that contains a test's executable.
fn target_tmpdir(executable: &Path) -> Option<PathBuf> {
	let profile = checkout::profile_directory(executable.parent()?)?;
	Some(profile.parent()?.join("tmp"))
}

pub fn run_driver() -> tg::Result<()> {
	let tangram_output =
		std::env::var("TANGRAM_OUTPUT").map_err(|_| tg::error!("TANGRAM_OUTPUT is not set"))?;
	let source_dir = std::env::var("TGRUSTC_RUNNER_SOURCE")
		.map_err(|_| tg::error!("TGRUSTC_RUNNER_SOURCE is not set"))?;

	let mut manifest_dir = PathBuf::from(&source_dir);
	if let Some(subpath) = std::env::var_os("TGRUSTC_RUNNER_MANIFEST_SUBPATH") {
		manifest_dir.push(subpath);
	}

	let binary = std::env::args()
		.nth(1)
		.ok_or_else(|| tg::error!("expected the path to an executable"))?;
	let mut command = Command::new(&binary);
	command
		.args(std::env::args().skip(2))
		.current_dir(&manifest_dir)
		.env("CARGO_MANIFEST_DIR", &manifest_dir)
		.env("CARGO_MANIFEST_PATH", manifest_dir.join("Cargo.toml"))
		.env_remove("TGRUSTC_RUNNER_DRIVER")
		.env_remove("TGRUSTC_RUNNER_SOURCE")
		.env_remove("TGRUSTC_RUNNER_MANIFEST_SUBPATH");
	if std::env::var("TGRUSTC_RUNNER_DRIVER").as_deref() == Ok("test") {
		return run_test(command, Path::new(&tangram_output));
	}

	let out_dir_path = format!("{tangram_output}/{OUT_DIR_PLACEHOLDER}");
	let log_path = format!("{tangram_output}/log");
	let tmp_dir_path = format!("{tangram_output}/tmp");
	for dir in [&out_dir_path, &log_path, &tmp_dir_path] {
		std::fs::create_dir_all(dir)
			.map_err(|error| tg::error!("failed to create {dir}: {error}"))?;
	}
	driver::write_store(Path::new(&tangram_output))?;

	// Respect Cargo's job limit up to the number of CPUs available in this sandbox.
	let cpus = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
	let jobs = std::env::var("NUM_JOBS")
		.ok()
		.and_then(|jobs| jobs.parse::<usize>().ok())
		.map_or(cpus, |jobs| jobs.min(cpus));

	let output = command
		.env("NUM_JOBS", jobs.to_string())
		.env("OUT_DIR", &out_dir_path)
		.env("TMPDIR", &tmp_dir_path)
		.output()
		.map_err(|error| tg::error!(!error, "failed to spawn the build script {binary}"))?;

	// Strip the sandbox prefix so captured stdout becomes sandbox-agnostic.
	// The placeholder it leaves behind gets substituted by the outer with
	// cargo's real OUT_DIR. Replace the path to `OUT_DIR` relative to the manifest directory, which a build script prints for a macro that resolves paths against the manifest directory, with its own placeholder, so that the outer substitutes Cargo's relative path for it.
	let sandbox_prefix = format!("{tangram_output}/");
	let relative_out_dir = format!(
		"{}/{OUT_DIR_PLACEHOLDER}",
		source::relative_path(&manifest_dir, Path::new(&tangram_output)).display()
	);
	let stdout_text = String::from_utf8_lossy(&output.stdout);
	let stdout_cleaned = stdout_text
		.replace(&sandbox_prefix, "")
		.replace(&relative_out_dir, RELATIVE_OUT_DIR_PLACEHOLDER);
	let stdout_cleaned = replace_rerun_paths(&stdout_cleaned, &source_dir);

	// tmp is never part of the output artifact.
	let _ = std::fs::remove_dir_all(&tmp_dir_path);

	std::fs::write(format!("{log_path}/stdout"), stdout_cleaned.as_bytes())
		.map_err(|error| tg::error!("failed to write stdout log: {error}"))?;
	std::fs::write(format!("{log_path}/stderr"), &output.stderr)
		.map_err(|error| tg::error!("failed to write stderr log: {error}"))?;

	if !output.status.success() {
		std::process::exit(output.status.code().unwrap_or(1));
	}
	Ok(())
}

fn run_test(mut command: Command, output: &Path) -> tg::Result<()> {
	// Recreate Cargo's paths in the private /tmp on Linux. An explicit runner on macOS already sees those paths.
	if cfg!(target_os = "linux")
		&& let Some(directory) = std::env::var_os("TGRUSTC_RUNNER_TMPDIR")
	{
		fs::create_dir_all(directory).map_err(|error| {
			tg::error!(!error, "failed to create the test's temporary directory")
		})?;
	}
	for (name, path) in std::env::vars().filter(|(name, _)| outer::is_test_executable(name)) {
		let key = format!("TGRUSTC_{name}");
		command.env_remove(&key);
		if !cfg!(target_os = "linux") {
			continue;
		}
		let Some(executable) = std::env::var_os(&key) else {
			continue;
		};
		let parent = Path::new(&path)
			.parent()
			.ok_or_else(|| tg::error!("expected the executable to have a parent"))?;
		fs::create_dir_all(parent)
			.and_then(|()| std::os::unix::fs::symlink(executable, &path))
			.map_err(|error| tg::error!(!error, "failed to link the test executable"))?;
	}
	command.env_remove("TGRUSTC_RUNNER_TMPDIR");

	// Save both streams in the output artifact and let the test determine the process's exit status.
	let log = output.join("log");
	fs::create_dir_all(&log)
		.map_err(|error| tg::error!(!error, "failed to create the test log directory"))?;
	let stdout = File::create(log.join("stdout"))
		.map_err(|error| tg::error!(!error, "failed to create the test's stdout log"))?;
	let stderr = File::create(log.join("stderr"))
		.map_err(|error| tg::error!(!error, "failed to create the test's stderr log"))?;
	let error = command.stdout(stdout).stderr(stderr).exec();

	Err(tg::error!(!error, "failed to run the test binary"))
}

// Replace the source's directory with its placeholder in the paths that a build script tells Cargo to watch, so that Cargo watches the files in the host's directory. A path in any other instruction names the source's artifact.
fn replace_rerun_paths(stdout: &str, source_dir: &str) -> String {
	stdout
		.split_inclusive('\n')
		.map(|line| {
			let path = line
				.strip_prefix("cargo:")
				.map(|line| line.strip_prefix(':').unwrap_or(line))
				.and_then(|line| line.strip_prefix("rerun-if-changed="));
			if path.is_some_and(|path| path.starts_with(source_dir)) {
				line.replacen(source_dir, SOURCE_PLACEHOLDER, 1)
			} else {
				line.to_owned()
			}
		})
		.collect()
}

// Whether a build script runs directly because its package is named in `TGRUSTC_RUNNER_PASSTHROUGH`, for a build script that writes outside of `OUT_DIR`.
fn passthrough(crate_name: &str) -> bool {
	std::env::var("TGRUSTC_RUNNER_PASSTHROUGH")
		.is_ok_and(|names| names.split(',').any(|name| name == crate_name))
}

// Whether a variable holds a path that a dependency's build script exported from outside of the store. Cargo passes a dependency's `cargo::metadata` values in `DEP_` variables.
async fn is_exported_path(name: &str, raw: &str) -> tg::Result<bool> {
	let path = Path::new(raw);
	if !name.starts_with("DEP_") || !path.is_absolute() || proxy::is_artifact_path(path)? {
		return Ok(false);
	}
	// A store lookup can block the current-thread runtime while other checkins are in flight.
	Ok(tokio::fs::try_exists(path).await.unwrap_or(false))
}
