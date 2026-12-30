use {
	crate::metadata,
	std::{
		collections::BTreeMap,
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
	let (status, mut inputs) = if let Ok(name) = std::env::var(metadata::ENV) {
		run_pipelined(&mut command, &mut stderr_file, &build, &name, &runtime)?
	} else {
		let status = command
			.status()
			.map_err(|error| tg::error!(!error, "failed to run rustc {rustc}"))?;
		(status, None)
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
			let path = entry.path();
			if library {
				let generated = path
					.extension()
					.is_some_and(|ext| ext == "rlib")
					.then(|| command.env.get("OUT_DIR").and_then(output_directory))
					.flatten();
				attach_dependencies(&path, dependency_source(&command.args), generated)?;
			} else {
				let mut generated = runtime.block_on(linked_outputs(&command.args))?;
				generated.extend(command.env.get("OUT_DIR").and_then(output_directory));
				attach_dependencies(&path, None, generated)?;
			}
		}
	}

	let code = status
		.code()
		.unwrap_or_else(|| status.signal().map_or(1, |s| 128 + s));
	std::process::exit(code);
}

type CompilerInputs = (tg::sandbox::Id, std::sync::Arc<tg::command::Object>);

// Keep the complete stderr log, including the notification for later cache hits.
fn run_pipelined(
	command: &mut Command,
	log: &mut File,
	build: &Path,
	name: &str,
	runtime: &tokio::runtime::Runtime,
) -> tg::Result<(ExitStatus, Option<CompilerInputs>)> {
	let mut child = command
		.stderr(Stdio::piped())
		.spawn()
		.map_err(|error| tg::error!(!error, "failed to spawn rustc"))?;
	// Resolve the command while rustc compiles. A failed lookup only skips early
	// publication. Successful compilations still require the inputs below.
	let inputs = runtime.block_on(compiler_inputs()).ok();
	let path = build.join(name);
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
			if let Some((sandbox, command)) = &inputs
				&& matches!(child.try_wait(), Ok(None))
				&& attach_dependencies(&path, dependency_source(&command.args), []).is_ok()
				&& let Ok(file) = runtime.block_on(crate::outer::checkin(&path))
				&& matches!(child.try_wait(), Ok(None))
			{
				let _ = runtime.block_on(metadata::publish(sandbox.clone(), name, file));
			}
			std::io::copy(&mut reader, log)
				.map_err(|error| tg::error!(!error, "failed to log rustc stderr"))?;
			break;
		}
	}
	let status = child
		.wait()
		.map_err(|error| tg::error!(!error, "failed to wait for rustc"))?;
	Ok((status, inputs))
}

// Get the compiler inputs before their paths were rendered.
async fn compiler_inputs() -> tg::Result<CompilerInputs> {
	let process = crate::inputs::current_process()
		.await?
		.ok_or_else(|| tg::error!("expected the compiler process"))?;
	let sandbox = process
		.load()
		.await?
		.sandbox
		.clone()
		.ok_or_else(|| tg::error!("expected a compiler sandbox"))?;
	let command = crate::inputs::command(&process).await?;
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

// A library can export a constant containing its own OUT_DIR. The linked
// executable needs those directories, even when its crate has no build script.
async fn linked_outputs(args: &[tg::command::Value]) -> tg::Result<Vec<tg::Artifact>> {
	use tg::template::Component::{Artifact, String};
	let directories = args.iter().filter_map(|arg| {
		let tg::command::Value::String(tg::Value::Template(template)) = arg else {
			return None;
		};
		match template.components.as_slice() {
			[String(prefix), Artifact(tg::Artifact::Directory(dir))] if prefix == "dependency=" => {
				Some(dir)
			},
			[
				String(_),
				Artifact(tg::Artifact::Directory(dir)),
				String(path),
			] if Path::new(path).extension().is_some_and(|ext| ext == "rlib") => Some(dir),
			_ => None,
		}
	});
	let entries = futures::future::try_join_all(directories.map(tg::Directory::entries)).await?;
	let mut libraries = BTreeMap::new();
	for (name, artifact) in entries.into_iter().flatten() {
		if Path::new(&name)
			.extension()
			.is_some_and(|ext| ext == "rlib")
			&& let tg::Artifact::File(file) = artifact
		{
			libraries.insert(file.id(), file);
		}
	}
	let dependencies =
		futures::future::try_join_all(libraries.values().map(tg::File::dependencies)).await?;
	Ok(dependencies
		.into_iter()
		.flatten()
		.filter_map(|(reference, dep)| {
			if reference.options().name.as_deref() != Some("OUT_DIR") {
				return None;
			}
			dep?.0.node?.try_into().ok()
		})
		.collect())
}

// Append to the file's existing linker dependencies without replacing its inode.
fn attach_dependencies(
	path: &Path,
	source: Option<tg::Artifact>,
	generated: impl IntoIterator<Item = tg::Artifact>,
) -> tg::Result<()> {
	let references = source
		.into_iter()
		.map(|artifact| tg::Reference::with_object(artifact.id().into()))
		.chain(generated.into_iter().map(|artifact| {
			tg::Reference::with_node_and_options(
				tg::reference::Node::Id(tg::object::Id::from(artifact.id()).into()),
				tg::reference::Options {
					name: Some("OUT_DIR".into()),
					..Default::default()
				},
			)
		}));
	if !path.symlink_metadata().is_ok_and(|info| info.is_file()) {
		return Err(tg::error!(path = %path.display(), "expected a regular compiler output"));
	}
	let mut dependencies = tg::file::xattrs::read_dependencies(path)?.unwrap_or_default();
	let initial = dependencies.len();
	for reference in references {
		if !dependencies.contains(&reference) {
			dependencies.push(reference);
		}
	}
	if dependencies.len() != initial {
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
