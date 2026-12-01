use std::{
	ffi::OsString,
	fs::{self, File},
	os::unix::{
		ffi::{OsStrExt as _, OsStringExt as _},
		process::ExitStatusExt as _,
	},
	path::{Path, PathBuf},
	process::Command,
};
use tangram_client::prelude::*;

// The name of the file in the output of a sandboxed process that holds the path at which the process saw the store.
const STORE: &str = "store";

pub(crate) struct Stores {
	pub consumer: PathBuf,
	pub producer: PathBuf,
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

	let remap = format!("{}=/build", build.display());
	let status = Command::new(&rustc)
		.args(&rest)
		.arg("--out-dir")
		.arg(&build)
		.arg("--remap-path-prefix")
		.arg(&remap)
		.status()
		.map_err(|error| tg::error!("failed to spawn rustc {rustc}: {error}"))?;

	// Without this rewrite the leading depfile target embeds the sandbox pid
	// and the output artifact id varies across runs.
	rewrite_depfiles(&build)?;

	let code = status
		.code()
		.unwrap_or_else(|| status.signal().map_or(1, |s| 128 + s));
	std::process::exit(code);
}

// Write the path at which this sandboxed process sees the store to its output, so that the outer process can replace it in the paths that the output names. The server runs the driver from the path of its artifact in the store.
pub(crate) fn write_store(output: &Path) -> tg::Result<()> {
	let executable = std::env::current_exe()
		.map_err(|error| tg::error!(!error, "failed to get the path of the driver"))?;
	let store = crate::checkout::store(&executable).ok_or_else(
		|| tg::error!(path = %executable.display(), "expected the driver to be in the store"),
	)?;
	fs::write(output.join(STORE), store.as_os_str().as_bytes())
		.map_err(|error| tg::error!(!error, "failed to write the path of the store"))?;
	Ok(())
}

// The file contains the producer's store path. Checking it out by itself puts it directly in the consumer's store, even when each sandbox has its own mount.
pub(crate) async fn stores(output: &tg::Directory) -> tg::Result<Stores> {
	let file = output
		.get(STORE)
		.await?
		.try_unwrap_file()
		.map_err(|_| tg::error!("expected the path of the store to be a file"))?;
	let path = crate::checkout::in_store(&file.into()).await?;
	let consumer = path
		.parent()
		.ok_or_else(|| tg::error!("expected the store file to have a parent"))?
		.to_owned();
	let bytes = tokio::fs::read(&path).await.map_err(
		|error| tg::error!(!error, path = %path.display(), "failed to read the producer's store path"),
	)?;
	let producer = PathBuf::from(OsString::from_vec(bytes));
	Ok(Stores { consumer, producer })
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
