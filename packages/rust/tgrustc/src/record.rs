use {
	std::{
		fs,
		os::unix::fs::MetadataExt as _,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
};

#[cfg(test)]
mod tests;

// The directory beside a compilation's outputs that holds a record for each of them.
const DIRECTORY: &str = ".tangram-outputs";

// Record the artifact that the file at a path was materialized from, with the state of the file, so that a later compilation that reads the file can name the artifact without checking the file in again.
pub fn write(path: &Path, artifact: &tg::Artifact) -> tg::Result<fs::File> {
	let record = record_path(path)?;
	let state = state(path).ok_or_else(
		|| tg::error!(path = %path.display(), "failed to read the output's metadata"),
	)?;
	let directory = record.parent().unwrap();
	fs::create_dir_all(directory)
		.map_err(|error| tg::error!(!error, "failed to create the record directory"))?;

	// Record the ancestors so a later compilation can access the nested artifact.
	let arg = tg::node::Arg::new(artifact.id(), artifact.state().ancestors());
	let arg = deser_json::to_string(&arg)
		.map_err(|error| tg::error!(!error, "failed to serialize the output artifact"))?;
	let contents = format!("{state}\n{arg}\n");

	// Replace the record atomically, because another compilation can read it at any time.
	let temporary = tempfile::NamedTempFile::new_in(directory)
		.map_err(|error| tg::error!(!error, "failed to create the record's temporary file"))?;
	fs::write(temporary.path(), contents)
		.map_err(|error| tg::error!(!error, "failed to write the record"))?;
	let installed = temporary
		.persist(&record)
		.map_err(|error| tg::error!(!error, "failed to install the record"))?;

	Ok(installed)
}

// Get the artifact that the file at a path was materialized from, if the file has a record and has not changed since.
pub fn read(path: &Path) -> Option<tg::Artifact> {
	let contents = fs::read_to_string(record_path(path).ok()?).ok()?;
	let (recorded, arg) = contents.split_once('\n')?;
	if state(path)? != recorded {
		return None;
	}
	let arg: tg::node::Arg<tg::artifact::Id> = deser_json::from_str(arg).ok()?;
	let artifact = tg::Artifact::with_id_and_ancestors(arg.node, &arg.ancestors);
	Some(artifact)
}

// Remove only the record this invocation installed.
pub fn discard(path: &Path, installed: &fs::File) {
	if let Ok(record) = record_path(path)
		&& let Ok(current) = record.symlink_metadata()
		&& let Ok(previous) = installed.metadata()
		&& (current.dev(), current.ino()) == (previous.dev(), previous.ino())
	{
		let _ = fs::remove_file(record);
	}
}

fn record_path(path: &Path) -> tg::Result<PathBuf> {
	let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
		return Err(tg::error!(path = %path.display(), "expected an output file"));
	};
	Ok(parent.join(DIRECTORY).join(name))
}

// Get the state of a file that changes when its contents do, which is its inode, its size, and its modification time.
pub fn state(path: &Path) -> Option<String> {
	let metadata = fs::symlink_metadata(path).ok()?;
	if !metadata.is_file() {
		return None;
	}
	let state = format!(
		"{} {} {} {}",
		metadata.ino(),
		metadata.len(),
		metadata.mtime(),
		metadata.mtime_nsec(),
	);
	Some(state)
}
