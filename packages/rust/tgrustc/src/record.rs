use crate::source::Origin;
use std::{
	fs,
	os::unix::fs::MetadataExt as _,
	path::{Path, PathBuf},
};
use tangram_client::prelude::*;

#[cfg(test)]
mod tests;

// The directory beside a compilation's outputs that holds a record for each of them.
const DIRECTORY: &str = ".tangram-outputs";

// Record the artifact that the file at a path was materialized from, with the state of the file, so that a later compilation that reads the file can name the artifact without checking the file in again, and the origin of the source that the compilation read, so that a later compilation can create the source again if the server no longer has it.
pub fn write(path: &Path, artifact: &tg::Artifact, origin: Option<&Origin>) -> tg::Result<()> {
	let record = record_path(path)?;
	let state = state(path).ok_or_else(
		|| tg::error!(path = %path.display(), "failed to read the output's metadata"),
	)?;
	let directory = record.parent().unwrap();
	fs::create_dir_all(directory)
		.map_err(|error| tg::error!(!error, "failed to create the record directory"))?;
	let mut contents = format!("{state}\n{}\n", artifact.to_referent());
	if let Some(origin) = origin.and_then(encode_origin) {
		contents.push_str(&origin);
	}

	// Replace the record atomically, because another compilation can read it at any time.
	let temporary = tempfile::NamedTempFile::new_in(directory)
		.map_err(|error| tg::error!(!error, "failed to create the record's temporary file"))?;
	fs::write(temporary.path(), contents)
		.map_err(|error| tg::error!(!error, "failed to write the record"))?;
	temporary
		.persist(&record)
		.map_err(|error| tg::error!(!error, "failed to install the record"))?;

	Ok(())
}

// Get the artifact that the file at a path was materialized from, if the file has a record and has not changed since.
pub fn read(path: &Path) -> Option<tg::Artifact> {
	let contents = fs::read_to_string(record_path(path).ok()?).ok()?;
	let mut lines = contents.lines();
	let recorded = lines.next()?;
	let referent = lines.next()?;
	if state(path)? != recorded {
		return None;
	}
	let referent = referent.parse().ok()?;
	Some(tg::Artifact::with_referent(referent))
}

// Get the origin of the source of the compilation that wrote the file at a path, if the file has a record, whether or not the file has changed since.
pub fn origin(path: &Path) -> Option<Origin> {
	let contents = fs::read_to_string(record_path(path).ok()?).ok()?;
	decode_origin(contents.lines().skip(2))
}

fn record_path(path: &Path) -> tg::Result<PathBuf> {
	let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
		return Err(tg::error!(path = %path.display(), "expected an output file"));
	};
	Ok(parent.join(DIRECTORY).join(name))
}

// Get the state of a file that changes when its contents do, which is its inode, its size, and its modification time.
fn state(path: &Path) -> Option<String> {
	let metadata = fs::metadata(path).ok()?;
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

// Encode an origin as a line for each of its paths, unless a path is not UTF-8 or holds a newline.
fn encode_origin(origin: &Origin) -> Option<String> {
	let mut lines = vec![("crate_directory", origin.crate_directory.as_path())];
	if let Some(out_dir) = &origin.out_dir {
		lines.push(("out_dir", out_dir));
	}
	if let Some(source_directory) = &origin.source_directory {
		lines.push(("source_directory", source_directory));
	}
	let contents = lines
		.into_iter()
		.map(|(name, path)| {
			let path = path.to_str().filter(|path| !path.contains('\n'))?;
			Some(format!("{name} {path}\n"))
		})
		.collect::<Option<String>>()?;
	Some(contents)
}

// Decode the lines of an origin.
fn decode_origin<'a>(lines: impl Iterator<Item = &'a str>) -> Option<Origin> {
	let mut crate_directory = None;
	let mut out_dir = None;
	let mut source_directory = None;
	for line in lines {
		let (name, path) = line.split_once(' ')?;
		let path = Some(PathBuf::from(path));
		match name {
			"crate_directory" => crate_directory = path,
			"out_dir" => out_dir = path,
			"source_directory" => source_directory = path,
			_ => return None,
		}
	}
	let origin = Origin {
		crate_directory: crate_directory?,
		out_dir,
		source_directory,
	};
	Some(origin)
}
