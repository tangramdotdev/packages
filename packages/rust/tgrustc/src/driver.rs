use {
	crate::metadata,
	std::{
		ffi::OsString,
		fs::{self, File},
		io::{BufRead as _, BufReader, Write as _},
		os::unix::{
			ffi::{OsStrExt as _, OsStringExt as _},
			fs::PermissionsExt as _,
			process::ExitStatusExt as _,
		},
		path::{Path, PathBuf},
		process::{Command, ExitStatus, Stdio},
	},
	tangram_client::prelude::*,
};

#[cfg(test)]
mod tests;

// The name of the file in the output of a sandboxed process that holds the path at which the process saw the store.
const STORE: &str = "store";

pub fn run() -> tg::Result<()> {
	let output =
		std::env::var("TANGRAM_OUTPUT").map_err(|_| tg::error!("TANGRAM_OUTPUT is not set"))?;
	let output = PathBuf::from(output);

	let build = output.join("build");
	let log = output.join("log");
	fs::create_dir_all(&build)
		.map_err(|error| tg::error!("failed to create build dir: {error}"))?;
	fs::create_dir_all(&log).map_err(|error| tg::error!("failed to create log dir: {error}"))?;
	write_store(&output)?;

	let stdout_file = File::create(log.join("stdout"))
		.map_err(|error| tg::error!("failed to create stdout log: {error}"))?;
	let mut stderr_file = File::create(log.join("stderr"))
		.map_err(|error| tg::error!("failed to create stderr log: {error}"))?;

	rustix::stdio::dup2_stdout(&stdout_file)
		.map_err(|error| tg::error!("failed to redirect stdout: {error}"))?;
	rustix::stdio::dup2_stderr(&stderr_file)
		.map_err(|error| tg::error!("failed to redirect stderr: {error}"))?;

	let mut argv = std::env::args().skip(1);
	let rustc = argv
		.next()
		.ok_or_else(|| tg::error!("driver: expected rustc path as first argument"))?;
	let rest: Vec<String> = argv.collect();

	// Capture the compiler's output in the process outcome.
	let remap = format!("{}=/build", build.display());
	let mut command = Command::new(&rustc);
	if let Some(cwd) = std::env::var_os("TGRUSTC_DRIVER_CWD") {
		command.current_dir(cwd).env_remove("TGRUSTC_DRIVER_CWD");
	}
	command
		.args(&rest)
		.arg("--out-dir")
		.arg(&build)
		.arg("--remap-path-prefix")
		.arg(&remap)
		.env_remove(metadata::ENV);
	let runtime = crate::runtime()?;
	let mut inputs = None;
	let status = if let Ok(name) = std::env::var(metadata::ENV) {
		let path = build.join(&name);
		run_pipelined(&mut command, &mut stderr_file, &path, || {
			// Publication is optional. The compiler outcome is always authoritative.
			let Ok(context) = runtime.block_on(compiler_inputs()) else {
				return;
			};
			let (sandbox, command) = inputs.insert(context);
			if path.symlink_metadata().is_ok_and(|info| info.is_file())
				&& attach_dependency(&path, dependency_source(&command.args).as_ref()).is_ok()
			{
				let _ = runtime.block_on(metadata::publish(sandbox.clone(), &name, &path));
			}
		})?
	} else {
		command
			.status()
			.map_err(|error| tg::error!(!error, "failed to run rustc {rustc}"))?
	};

	// Remove the sandbox process ID from the depfile targets.
	rewrite_depfiles(&build)?;

	// Include the source in both outputs even if rustc replaced the early file.
	if status.success() {
		let test = std::env::var("TGRUSTC_DRIVER").is_ok_and(|mode| mode == "test");
		for entry in fs::read_dir(&build)
			.map_err(|error| tg::error!(!error, "failed to read the build directory"))?
		{
			let entry =
				entry.map_err(|error| tg::error!(!error, "failed to read a compiler output"))?;
			let library = entry.file_name().to_str().is_some_and(is_library_output);
			let executable = test
				&& entry
					.path()
					.symlink_metadata()
					.is_ok_and(|info| info.is_file() && info.permissions().mode() & 0o111 != 0);
			if !library && !executable {
				continue;
			}
			let (_, command) = match &mut inputs {
				Some(inputs) => inputs,
				None => inputs.insert(runtime.block_on(compiler_inputs())?),
			};
			// Cargo does not pass OUT_DIR when it runs the test. Keep the
			// directory that rustc saw with the executable that can open it.
			let dependency = if library {
				dependency_source(&command.args)
			} else {
				command.env.get("OUT_DIR").and_then(output_directory)
			};
			attach_dependency(&entry.path(), dependency.as_ref())?;
		}
	}

	let code = status
		.code()
		.unwrap_or_else(|| status.signal().map_or(1, |s| 128 + s));
	std::process::exit(code);
}

// Keep the complete stderr log, including the notification for later cache hits.
fn run_pipelined(
	command: &mut Command,
	log: &mut File,
	path: &Path,
	publish: impl FnOnce(),
) -> tg::Result<ExitStatus> {
	let mut child = command
		.stderr(Stdio::piped())
		.spawn()
		.map_err(|error| tg::error!(!error, "failed to spawn rustc"))?;
	let mut reader = BufReader::new(child.stderr.take().unwrap());
	let mut line = Vec::new();
	loop {
		line.clear();
		if reader
			.read_until(b'\n', &mut line)
			.map_err(|error| tg::error!(!error, "failed to read rustc stderr"))?
			== 0
		{
			break;
		}
		log.write_all(&line)
			.map_err(|error| tg::error!(!error, "failed to log rustc stderr"))?;
		if let Some(message) = metadata::notification(&line)
			&& let Some(artifact) = message.get("artifact")
			&& let Ok(reported) = artifact.deserialize::<String>()
			&& Path::new(&reported) == path
		{
			publish();
			std::io::copy(&mut reader, log)
				.map_err(|error| tg::error!(!error, "failed to log rustc stderr"))?;
			break;
		}
	}
	child
		.wait()
		.map_err(|error| tg::error!(!error, "failed to wait for rustc"))
}

// Get the compiler inputs before their paths were rendered.
async fn compiler_inputs() -> tg::Result<(tg::sandbox::Id, std::sync::Arc<tg::command::Object>)> {
	let principal = tg::init()?
		.whoami(tg::whoami::Arg {
			location: Some(tg::Location::Local(tg::location::Local::default()).into()),
		})
		.await?;
	let tg::Principal::Process(id) = principal else {
		return Err(tg::error!("expected the compiler process"));
	};
	let process: tg::Process = tg::Process::new(id, tg::process::Options::default());
	let sandbox = process
		.load()
		.await?
		.sandbox
		.clone()
		.ok_or_else(|| tg::error!("expected a compiler sandbox"))?;
	let command = match process.command().await? {
		tg::Either::Left(data) => tg::command::Object::try_from_data(data)?.into(),
		tg::Either::Right(command) => command.object().await?,
	};
	Ok((sandbox, command))
}

fn output_directory(value: &tg::command::Value) -> Option<tg::Artifact> {
	let tg::command::Value::String(tg::Value::Template(template)) = value else {
		return None;
	};
	let [tg::template::Component::Artifact(artifact)] = template.components.as_slice() else {
		return None;
	};
	Some(artifact.clone())
}

fn dependency_source(args: &[tg::command::Value]) -> Option<tg::Artifact> {
	args.iter().find_map(|arg| {
		let tg::command::Value::String(tg::Value::Template(template)) = arg else {
			return None;
		};
		match template.components.as_slice() {
			[
				tg::template::Component::Artifact(source),
				tg::template::Component::String(path),
			] if Path::new(path).extension().is_some_and(|ext| ext == "rs") => Some(source.clone()),
			_ => None,
		}
	})
}

// Whether an output is metadata or a library.
pub(crate) fn is_library_output(name: &str) -> bool {
	Path::new(name)
		.extension()
		.is_some_and(|extension| extension == "rmeta" || extension == "rlib")
}

// Record the dependency on the local file for Tangram's output checkin. Never
// replace the file while rustc may still be writing it.
fn attach_dependency(path: &Path, dependency: Option<&tg::Artifact>) -> tg::Result<()> {
	let Some(dependency) = dependency else {
		return Ok(());
	};
	if !path.symlink_metadata().is_ok_and(|info| info.is_file()) {
		return Err(tg::error!(path = %path.display(), "expected a regular compiler output"));
	}
	let mut dependencies = tg::file::xattrs::read_dependencies(path)?.unwrap_or_default();
	let reference = tg::Reference::with_object(dependency.id().into());
	if !dependencies.contains(&reference) {
		dependencies.push(reference);
		tg::file::xattrs::write_dependencies(
			path,
			&dependencies,
			tg::file::xattrs::Options::default(),
		)?;
	}

	Ok(())
}

// Write the path at which this sandboxed process sees the store to its output, so that the outer process can replace it in the paths that the output names. The server runs the driver from the path of its artifact in the store.
pub(crate) fn write_store(output: &Path) -> tg::Result<()> {
	let store = crate::checkout::executable_store()?;
	fs::write(output.join(STORE), store.as_os_str().as_bytes())
		.map_err(|error| tg::error!(!error, "failed to write the path of the store"))?;
	Ok(())
}

// Read the path at which the sandboxed process that produced an output saw the store. Read the file through the client, so that the read does not depend on the files that this process can see.
pub(crate) async fn store(output: &tg::Directory) -> tg::Result<PathBuf> {
	let file = output
		.get(STORE)
		.await?
		.try_unwrap_file()
		.map_err(|_| tg::error!("expected the path of the store to be a file"))?;
	let bytes = file.bytes().await?;
	let store = PathBuf::from(OsString::from_vec(bytes));
	Ok(store)
}

fn rewrite_depfiles(build: &Path) -> tg::Result<()> {
	let Ok(entries) = fs::read_dir(build) else {
		return Ok(());
	};
	let build_prefix = format!("{}/", build.display());
	for entry in entries {
		let entry = entry.map_err(|error| tg::error!("failed to read build entry: {error}"))?;
		let path = entry.path();
		if path.extension().and_then(|s| s.to_str()) != Some("d") {
			continue;
		}
		let contents = fs::read_to_string(&path)
			.map_err(|error| tg::error!("failed to read depfile {}: {error}", path.display()))?;
		let rewritten = contents.replace(&build_prefix, "/build/");
		if rewritten != contents {
			fs::write(&path, rewritten).map_err(|error| {
				tg::error!("failed to write depfile {}: {error}", path.display())
			})?;
		}
	}
	Ok(())
}
