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

// The source that a crate's metadata and library name as their dependency, which their records hold with the paths from which the proxy creates it and the crate's package, so that a later compilation can create the source again if the server no longer stores it, or tell how to compile the crate again.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
	pub id: tg::artifact::Id,
	pub origin: Origin,
	pub package: Option<String>,
}

// Record the artifact that the file at a path was materialized from, with the state of the file, so that a later compilation that reads the file can name the artifact without checking the file in again, and the source that the file names as its dependency, if any.
pub fn write(path: &Path, artifact: &tg::Artifact, source: Option<&Source>) -> tg::Result<()> {
	let record = self::path(path)?;
	let state = state(path).ok_or_else(
		|| tg::error!(path = %path.display(), "failed to read the output's metadata"),
	)?;
	let directory = record.parent().unwrap();
	fs::create_dir_all(directory)
		.map_err(|error| tg::error!(!error, "failed to create the record directory"))?;
	let mut contents = format!("{state}\n{}\n", artifact.to_referent());
	if let Some(source) = source.and_then(encode_source) {
		contents.push_str(&source);
	}
	replace(&record, &contents)?;
	Ok(())
}

// Get the artifact that the file at a path was materialized from, if the file has a record and has not changed since.
pub fn read(path: &Path) -> Option<tg::Artifact> {
	let contents = fs::read_to_string(self::path(path).ok()?).ok()?;
	let mut lines = contents.lines();
	let recorded = lines.next()?;
	let referent = lines.next()?;
	if state(path)? != recorded {
		return None;
	}
	let referent = referent.parse().ok()?;
	Some(tg::Artifact::with_referent(referent))
}

// Get the source that the record of the file at a path names, whether or not the file has changed since.
pub fn source(path: &Path) -> Option<Source> {
	let contents = fs::read_to_string(self::path(path).ok()?).ok()?;
	decode_source(contents.lines().skip(2))
}

// Forget the state and the artifact of a record, so that a later compilation checks the file in again, and keep the source that the record names. Remove a record that names no source.
pub fn forget(record: &Path) {
	let source = fs::read_to_string(record)
		.ok()
		.map(|contents| {
			contents
				.lines()
				.skip(2)
				.fold(String::new(), |mut source, line| {
					source.push_str(line);
					source.push('\n');
					source
				})
		})
		.filter(|source| !source.is_empty());
	let forgotten = source.is_some_and(|source| replace(record, &format!("\n\n{source}")).is_ok());
	if !forgotten {
		fs::remove_file(record).ok();
	}
}

// Get the path of the record of the file at a path.
pub fn path(path: &Path) -> tg::Result<PathBuf> {
	let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
		return Err(tg::error!(path = %path.display(), "expected an output file"));
	};
	Ok(parent.join(DIRECTORY).join(name))
}

// Replace a record atomically, because another compilation can read it at any time.
fn replace(record: &Path, contents: &str) -> tg::Result<()> {
	let directory = record
		.parent()
		.ok_or_else(|| tg::error!("expected the record to have a parent"))?;
	let temporary = tempfile::NamedTempFile::new_in(directory)
		.map_err(|error| tg::error!(!error, "failed to create the record's temporary file"))?;
	fs::write(temporary.path(), contents)
		.map_err(|error| tg::error!(!error, "failed to write the record"))?;
	temporary
		.persist(record)
		.map_err(|error| tg::error!(!error, "failed to install the record"))?;
	Ok(())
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

// Encode a source as a line for each of its fields, unless a value is not UTF-8 or holds a newline.
fn encode_source(source: &Source) -> Option<String> {
	let origin = &source.origin;
	let mut lines = vec![("source", source.id.to_string())];
	if let Some(package) = &source.package {
		lines.push(("package", package.clone()));
	}
	lines.push((
		"crate_directory",
		origin.crate_directory.to_str()?.to_owned(),
	));
	if let Some(out_dir) = &origin.out_dir {
		lines.push(("out_dir", out_dir.to_str()?.to_owned()));
	}
	if let Some(source_directory) = &origin.source_directory {
		lines.push(("source_directory", source_directory.to_str()?.to_owned()));
	}
	let contents = lines
		.into_iter()
		.map(|(name, value)| {
			let value = Some(value).filter(|value| !value.contains('\n'))?;
			Some(format!("{name} {value}\n"))
		})
		.collect::<Option<String>>()?;
	Some(contents)
}

// Decode the lines of a source.
fn decode_source<'a>(lines: impl Iterator<Item = &'a str>) -> Option<Source> {
	let mut id = None;
	let mut package = None;
	let mut crate_directory = None;
	let mut out_dir = None;
	let mut source_directory = None;
	for line in lines {
		let (name, value) = line.split_once(' ')?;
		match name {
			"crate_directory" => crate_directory = Some(PathBuf::from(value)),
			"out_dir" => out_dir = Some(PathBuf::from(value)),
			"package" => package = Some(value.to_owned()),
			"source" => id = Some(value.parse().ok()?),
			"source_directory" => source_directory = Some(PathBuf::from(value)),
			_ => return None,
		}
	}
	let origin = Origin {
		crate_directory: crate_directory?,
		out_dir,
		source_directory,
	};
	let source = Source {
		id: id?,
		origin,
		package,
	};
	Some(source)
}
