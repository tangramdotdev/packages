use crate::{checkout, early, source};
use std::{
	collections::BTreeSet,
	ffi::OsString,
	fs::{self, File},
	io::{BufRead as _, BufReader, Read as _, Write as _},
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

// The status with which the driver exits without running rustc when an input of the compilation in the store cannot be read, as when the server does not store an artifact that the record of an output named.
pub(crate) const UNAVAILABLE: u8 = 75;

// An input of a compilation in the store, which is a file that `--extern` names or a directory that `-L` names.
#[derive(Debug, PartialEq)]
enum Input {
	Directory(PathBuf),
	File(PathBuf),
}

// The source of a crate, at its path in the store.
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

	// Exit without running rustc if an input in the store cannot be read, so that the proxy runs the compilation again instead of reporting the error that rustc would report.
	exit_if_unavailable(&rest, &mut stderr_file);

	// Find the source of the crate.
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

				// Name the source as a dependency of the metadata and report that file, or report nothing if either fails.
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

	// Name the source as a dependency of the libraries and of the unreported metadata.
	if let Some(source) = &mut source {
		source.attach_all(&runtime, &build, &attached);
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

// Exit with the status for an unavailable input if an input of a compilation in the store cannot be read, after writing the input and the error to the stderr log.
fn exit_if_unavailable(args: &[String], stderr: &mut File) {
	let Ok(store) = checkout::executable_store() else {
		return;
	};
	let Some((path, error)) = unavailable_input(&inputs(args, &store)) else {
		return;
	};
	writeln!(
		stderr,
		"tgrustc: an input of the compilation is unavailable: {}: {error}",
		path.display()
	)
	.ok();
	std::process::exit(UNAVAILABLE.into());
}

// Get the inputs of a compilation in the store, which are the files that `--extern` names and the directories that `-L` names.
fn inputs(args: &[String], store: &Path) -> Vec<Input> {
	let mut inputs = Vec::new();
	let mut args = args.iter();
	while let Some(arg) = args.next() {
		let (value, directory) = if arg == "--extern" || arg == "-L" {
			let Some(value) = args.next() else {
				break;
			};
			(value.as_str(), arg == "-L")
		} else if let Some(value) = arg.strip_prefix("--extern=") {
			(value, false)
		} else if let Some(value) = arg.strip_prefix("-L") {
			(value, true)
		} else {
			continue;
		};

		// Get the path from `name=path` for `--extern`, and from `kind=path` or `path` for `-L`.
		let path = match value.split_once('=') {
			Some((_, path)) => path,
			None if directory => value,
			None => continue,
		};
		let path = PathBuf::from(path);
		if !path.starts_with(store) {
			continue;
		}
		let input = if directory {
			Input::Directory(path)
		} else {
			Input::File(path)
		};
		inputs.push(input);
	}
	inputs
}

// Get the first input that cannot be read, with the error, by listing each directory and reading the first byte of each file. Through the VFS, an artifact that the server does not store fails when the directory that holds it is listed or when it is opened.
fn unavailable_input(inputs: &[Input]) -> Option<(PathBuf, std::io::Error)> {
	for input in inputs {
		match input {
			Input::Directory(path) => {
				let entries = match fs::read_dir(path) {
					Ok(entries) => entries,
					Err(error) => return Some((path.clone(), error)),
				};
				for entry in entries {
					let entry = match entry {
						Ok(entry) => entry,
						Err(error) => return Some((path.clone(), error)),
					};
					if entry.file_type().is_ok_and(|file_type| file_type.is_dir()) {
						continue;
					}
					if let Err(error) = read_first_byte(&entry.path()) {
						return Some((entry.path(), error));
					}
				}
			},
			Input::File(path) => {
				if let Err(error) = read_first_byte(path) {
					return Some((path.clone(), error));
				}
			},
		}
	}
	None
}

// Read the first byte of a file.
fn read_first_byte(path: &Path) -> std::io::Result<()> {
	let mut file = File::open(path)?;
	let mut byte = [0; 1];
	let _ = file.read(&mut byte)?;
	Ok(())
}

// Whether an output is metadata or a library.
pub(crate) fn is_library_output(name: &str) -> bool {
	Path::new(name)
		.extension()
		.is_some_and(|extension| extension == "rmeta" || extension == "rlib")
}

impl Source {
	// Replace the file at a path with the same file that names the source as its dependency.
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

	// Replace each library and metadata in the build directory that does not name the source yet, leaving a file as it is if the replacement fails.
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

	// Check in the source from its path in the store once.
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

// Replace the file at a path, through the server, with the same file that names the source as its dependency.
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
	let file = with_source(contents, executable, source)?;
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

// Create a file with its contents, whether it is executable, and a source as its dependency, as the driver names the source of a crate in its metadata and library.
pub(crate) fn with_source(
	contents: tg::Blob,
	executable: bool,
	source: &tg::Artifact,
) -> tg::Result<tg::File> {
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
	Ok(file)
}

// Report the metadata that rustc wrote with the variables that the compilation reads, checking in the metadata unless it is given.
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
