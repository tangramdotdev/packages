use crate::{early, source, sources};
use std::{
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

	// Leave the variables that name the sources of the crate's dependencies out of rustc's environment, because they only make the sandbox hold the sources, and rustc gives its environment to the procedural macros and the linker that it runs.
	let variables = std::env::vars_os()
		.map(|(name, _)| name)
		.filter(|name| name.as_bytes().starts_with(sources::VARIABLE.as_bytes()))
		.collect::<Vec<_>>();

	let remap = format!("{}=/build", build.display());
	let mut command = Command::new(&rustc);
	for variable in variables {
		command.env_remove(variable);
	}
	let mut child = command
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
				if let Some(mut file) = report.take() {
					// Report nothing if the report fails, so that the proxy materializes the metadata with the other outputs.
					let _ = report_metadata(&mut file, &path, dep_info.as_deref());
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

	let code = status
		.code()
		.unwrap_or_else(|| status.signal().map_or(1, |s| 128 + s));
	std::process::exit(code);
}

// Check in the metadata that rustc wrote and report it, with the variables that the compilation reads, which rustc wrote to the dependency information before it wrote the metadata.
fn report_metadata(output: &mut File, path: &Path, dep_info: Option<&Path>) -> tg::Result<()> {
	let name = path
		.file_name()
		.and_then(|name| name.to_str())
		.ok_or_else(|| tg::error!("expected the metadata to have a name"))?
		.to_owned();
	let env = dep_info
		.and_then(|path| fs::read_to_string(path).ok())
		.and_then(|text| source::parse_dep_info(&text))
		.map(|dep_info| dep_info.env.into_iter().map(|(name, _)| name).collect());
	tg::init()?;
	let artifact = crate::runtime()?
		.block_on(crate::outer::checkin(path))?
		.artifact;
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
