use crate::{checkout, early, source};
use std::{
	collections::BTreeSet,
	ffi::OsString,
	fs::{self, File},
	io::{BufRead as _, BufReader, Write as _},
	os::{
		fd::AsFd as _,
		unix::{
			ffi::{OsStrExt as _, OsStringExt as _},
			process::ExitStatusExt as _,
		},
	},
	path::{Path, PathBuf},
	process::{Command, Stdio},
};
use tangram_client::prelude::*;

#[cfg(test)]
mod tests;

// The name of the file in the output of a sandboxed process that holds the path at which the process saw the store.
const STORE: &str = "store";

// The source of a crate from outside of the workspace, at its path in the store, which the driver checks in when it first needs it.
struct Source {
	artifact: Option<tg::Artifact>,
	path: PathBuf,
}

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

	// Keep the process's own stdout, on which the driver reports the metadata while rustc runs.
	let report = std::io::stdout()
		.as_fd()
		.try_clone_to_owned()
		.map(File::from)
		.ok();

	rustix::stdio::dup2_stdout(&stdout_file)
		.map_err(|error| tg::error!("failed to redirect stdout: {error}"))?;
	rustix::stdio::dup2_stderr(&stderr_file)
		.map_err(|error| tg::error!("failed to redirect stderr: {error}"))?;

	let mut argv = std::env::args().skip(1);
	let rustc = argv
		.next()
		.ok_or_else(|| tg::error!("driver: expected rustc path as first argument"))?;
	let rest: Vec<String> = argv.collect();

	// Find the source of a crate from outside of the workspace, which its metadata and library name as a dependency.
	let mut source = checkout::executable_store().ok().and_then(|store| {
		let id = dependency_source(&rest, &store)?;
		let path = store.join(id.to_string());
		Some(Source {
			artifact: None,
			path,
		})
	});
	let mut attached = BTreeSet::new();

	// Create the runtime on which the driver calls the server.
	let runtime = crate::runtime()?;

	let remap = format!("{}=/build", build.display());
	let mut child = Command::new(&rustc)
		.args(&rest)
		.arg("--out-dir")
		.arg(&build)
		.arg("--remap-path-prefix")
		.arg(&remap)
		.stderr(Stdio::piped())
		.spawn()
		.map_err(|error| tg::error!("failed to spawn rustc {rustc}: {error}"))?;

	// Copy rustc's stderr to the log, and report the metadata when rustc reports that it wrote it.
	let pipe = child.stderr.take().unwrap();
	let mut reader = BufReader::new(pipe);
	let mut line = Vec::new();
	let mut dep_info = None;
	let mut report = report;
	loop {
		line.clear();
		let read = reader
			.read_until(b'\n', &mut line)
			.map_err(|error| tg::error!(!error, "failed to read the output of rustc"))?;
		if read == 0 {
			break;
		}
		stderr_file
			.write_all(&line)
			.map_err(|error| tg::error!(!error, "failed to write the stderr log"))?;
		match early::notification(&line) {
			Some((path, "dep-info")) => dep_info = Some(path),
			Some((path, "metadata")) => {
				let Some(mut file) = report.take() else {
					continue;
				};

				// Replace the metadata with the file that names the source as its dependency, and report that file, so that the reported metadata is the metadata of the output. Report nothing if either fails, so that the proxy materializes the metadata with the other outputs.
				let artifact = match &mut source {
					Some(source) => {
						let result = source.attach(&runtime, &path);
						if result.is_ok() {
							attached.insert(path.clone());
						}
						result.map(Some)
					},
					None => Ok(None),
				};
				if let Ok(artifact) = artifact {
					let _ =
						report_metadata(&runtime, &mut file, &path, artifact, dep_info.as_deref());
				}
			},
			_ => {},
		}
	}
	let status = child
		.wait()
		.map_err(|error| tg::error!("failed to wait for rustc {rustc}: {error}"))?;

	// Without this rewrite the leading depfile target embeds the sandbox pid
	// and the output artifact id varies across runs.
	rewrite_depfiles(&build)?;

	// Name the source as a dependency of the libraries and of the metadata that was not reported.
	if let Some(source) = &mut source {
		source.attach_all(&runtime, &build, &attached);
	}

	let code = status
		.code()
		.unwrap_or_else(|| status.signal().map_or(1, |s| 128 + s));
	std::process::exit(code);
}

// Get the source of a compilation of a crate from outside of the workspace, which Cargo marks with `--cap-lints`, from the path of a Rust file of the crate in the store. The metadata of the crate records the paths of its files in the source, and a dependent compilation reads the files that define the macros that it expands, so a file dependency on the source lets the dependent read them by store path.
pub(crate) fn dependency_source(args: &[String], store: &Path) -> Option<tg::artifact::Id> {
	let external = args
		.iter()
		.any(|arg| arg == "--cap-lints" || arg.starts_with("--cap-lints="));
	if !external {
		return None;
	}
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

// Whether a compilation's output is metadata or a library that a dependent compilation reads.
pub(crate) fn is_library_output(name: &str) -> bool {
	Path::new(name)
		.extension()
		.is_some_and(|extension| extension == "rmeta" || extension == "rlib")
}

impl Source {
	// Replace the file at a path with the same file that names the source as its dependency, and return the file.
	fn attach(
		&mut self,
		runtime: &tokio::runtime::Runtime,
		path: &Path,
	) -> tg::Result<tg::Referent<tg::artifact::Id>> {
		tg::init()?;
		runtime.block_on(async {
			let source = self.artifact().await?;
			attach_source(path, &source).await
		})
	}

	// Replace each library and metadata in the build directory that does not name the source yet. Leave a file as it is if the replacement fails, because the output is still correct, and a dependent compilation then only fails to read the source.
	fn attach_all(
		&mut self,
		runtime: &tokio::runtime::Runtime,
		build: &Path,
		attached: &BTreeSet<PathBuf>,
	) {
		let Ok(entries) = fs::read_dir(build) else {
			return;
		};
		for entry in entries.flatten() {
			let path = entry.path();
			let library = path
				.file_name()
				.and_then(|name| name.to_str())
				.is_some_and(is_library_output);
			if library && !attached.contains(&path) {
				self.attach(runtime, &path).ok();
			}
		}
	}

	// Get the source, which the driver checks in from its path in the store once, so that the server gives the source with the token of the sandbox, which the sandbox holds because the command names the source.
	async fn artifact(&mut self) -> tg::Result<tg::Artifact> {
		if let Some(artifact) = &self.artifact {
			return Ok(artifact.clone());
		}
		let referent = crate::outer::checkin(&self.path).await?.artifact;
		let artifact = tg::Artifact::with_referent(referent);
		self.artifact = Some(artifact.clone());
		Ok(artifact)
	}
}

// Replace the file at a path with the same file that names the source as its dependency, through the server, so that the server writes the dependency with the token that authorizes it, and return the file with its token.
async fn attach_source(
	path: &Path,
	source: &tg::Artifact,
) -> tg::Result<tg::Referent<tg::artifact::Id>> {
	// Check in the file.
	let referent = crate::outer::checkin(path).await?.artifact;
	let file = tg::Artifact::with_referent(referent)
		.try_unwrap_file()
		.map_err(|_| tg::error!(path = %path.display(), "expected a file"))?;

	// Create the file with the source as its dependency, and store it.
	let contents = file.contents().await?;
	let executable = file.executable().await?;
	let reference = tg::Reference::with_object(source.id().into());
	let object = tg::Object::from(source.clone());
	let dependency = tg::file::Dependency(tg::Referent::new(
		Some(object),
		tg::referent::Options::default(),
	));
	let file = tg::File::builder()
		.contents(contents)
		.executable(executable)
		.dependencies([(reference, Some(dependency))])
		.build()?;
	file.store().await?;

	// Check out the file over the path.
	let artifact = tg::Artifact::from(file);
	let referent = artifact.to_referent();
	let arg = tg::checkout::Arg {
		dependencies: false,
		extension: None,
		force: true,
		lock: Some(tg::checkout::Lock::Attr),
		nodes: vec![referent.clone().map(Into::into)],
		path: Some(path.to_owned()),
	};
	tg::checkout(arg).await?;

	Ok(referent)
}

// Report the metadata that rustc wrote, with the variables that the compilation reads, which rustc wrote to the dependency information before it wrote the metadata. Check in the metadata unless it is given.
fn report_metadata(
	runtime: &tokio::runtime::Runtime,
	output: &mut File,
	path: &Path,
	artifact: Option<tg::Referent<tg::artifact::Id>>,
	dep_info: Option<&Path>,
) -> tg::Result<()> {
	let name = path
		.file_name()
		.and_then(|name| name.to_str())
		.ok_or_else(|| tg::error!("expected the metadata to have a name"))?
		.to_owned();
	let env = dep_info
		.and_then(|path| fs::read_to_string(path).ok())
		.and_then(|text| source::parse_dep_info(&text))
		.map(|dep_info| dep_info.env.into_iter().map(|(name, _)| name).collect());
	let artifact = if let Some(artifact) = artifact {
		artifact
	} else {
		tg::init()?;
		runtime.block_on(crate::outer::checkin(path))?.artifact
	};
	let report = early::Report {
		artifact,
		env,
		name,
	};
	let line = report
		.line()
		.ok_or_else(|| tg::error!("failed to format the report"))?;
	output
		.write_all(line.as_bytes())
		.and_then(|()| output.flush())
		.map_err(|error| tg::error!(!error, "failed to write the report"))?;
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
