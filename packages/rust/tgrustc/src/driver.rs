use {
	crate::checkout,
	std::{
		ffi::OsString,
		fs::{self, File},
		os::unix::{
			ffi::{OsStrExt as _, OsStringExt as _},
			process::ExitStatusExt as _,
		},
		path::{Path, PathBuf},
		process::Command,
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
	let stderr_file = File::create(log.join("stderr"))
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
	let status = command
		.args(&rest)
		.arg("--out-dir")
		.arg(&build)
		.arg("--remap-path-prefix")
		.arg(&remap)
		.status()
		.map_err(|error| tg::error!(!error, "failed to run rustc {rustc}"))?;

	// Remove the sandbox process ID from the depfile targets.
	rewrite_depfiles(&build)?;

	// Name the source as a dependency of the completed libraries and metadata.
	if status.success() {
		attach_sources(&build, &rest);
	}

	let code = status
		.code()
		.unwrap_or_else(|| status.signal().map_or(1, |s| 128 + s));
	std::process::exit(code);
}

// Get the source of a crate from the path of one of its Rust files in the store.
pub(crate) fn dependency_source(args: &[String], store: &Path) -> Option<tg::artifact::Id> {
	args.iter()
		.filter(|arg| {
			Path::new(arg)
				.extension()
				.is_some_and(|extension| extension == "rs")
		})
		.find_map(|arg| {
			let path = Path::new(arg).strip_prefix(store).ok()?;
			let component = path.components().next()?;
			component.as_os_str().to_str()?.parse().ok()
		})
}

// Whether an output is metadata or a library.
pub(crate) fn is_library_output(name: &str) -> bool {
	Path::new(name)
		.extension()
		.is_some_and(|extension| extension == "rmeta" || extension == "rlib")
}

// Keep the original compiler outputs if the source or the replacement files are unavailable.
fn attach_sources(build: &Path, args: &[String]) {
	let Ok(store) = checkout::executable_store() else {
		return;
	};
	let Some(id) = dependency_source(args, &store) else {
		return;
	};
	let Ok(entries) = fs::read_dir(build) else {
		return;
	};
	let paths = entries
		.flatten()
		.filter(|entry| entry.file_name().to_str().is_some_and(is_library_output))
		.map(|entry| entry.path())
		.collect::<Vec<_>>();
	if paths.is_empty() || tg::init().is_err() {
		return;
	}
	let Ok(runtime) = crate::runtime() else {
		return;
	};
	let Ok(source) = runtime.block_on(crate::outer::checkin(&store.join(id.to_string()))) else {
		return;
	};
	for path in paths {
		let _ = runtime.block_on(attach_source(&path, &source));
	}
}

// Replace the file with a copy that names the source as its dependency.
async fn attach_source(path: &Path, source: &tg::Artifact) -> tg::Result<()> {
	// Check in the file.
	let file = crate::outer::checkin(path)
		.await?
		.try_unwrap_file()
		.map_err(|_| tg::error!(path = %path.display(), "expected a file"))?;

	// Create the file with the source as its dependency, and store it.
	let contents = file.contents().await?;
	let executable = file.executable().await?;
	let reference = tg::Reference::with_object(source.id().into());
	let object = tg::Object::from(source.clone());
	let dependency = tg::file::Dependency(tg::Referent::with_node(Some(object)));
	let file = tg::File::builder()
		.contents(contents)
		.executable(executable)
		.dependencies([(reference, Some(dependency))])
		.build()?;
	file.store().await?;

	// Keep the original file in place until the checkout succeeds.
	let temporary = tempfile::NamedTempFile::new_in(path.parent().unwrap())
		.map_err(|error| tg::error!(!error, "failed to create a temporary file"))?
		.into_temp_path();
	let artifact = tg::Artifact::from(file);
	let arg = tg::checkout::Arg {
		dependencies: false,
		extension: None,
		force: true,
		lock: Some(tg::checkout::Lock::Attr),
		nodes: vec![proxy::checkout_node(&artifact)],
		path: Some(temporary.to_path_buf()),
	};
	tg::checkout(arg).await?;
	temporary
		.persist(path)
		.map_err(|error| tg::error!(!error, "failed to replace the compiler output"))?;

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
