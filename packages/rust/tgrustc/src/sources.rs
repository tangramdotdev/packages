use std::{
	collections::BTreeMap,
	fs,
	path::{Path, PathBuf},
};
use tangram_client::prelude::*;

#[cfg(test)]
mod tests;

// The directory beside a compilation's outputs that holds a record of the sources behind each crate.
const DIRECTORY: &str = ".tangram-sources";

// The prefix of the variables that name the sources of a compilation's dependencies in its sandbox.
const VARIABLE: &str = "TGRUSTC_DEPENDENCY_SOURCES";

// The number of sources that one variable names, which keeps each variable below the size that the kernel allows for one.
const CHUNK: usize = 1024;

// The sources of the crates from outside of the workspace that a crate depends on, by ID. Rustc records the path of each source file of a crate in the crate's metadata, and when it compiles a dependent it reads the files that define the macros that the dependent uses, so a sandboxed compilation needs the sources of its dependencies at those paths. The source of such a crate never changes for one version of it, so naming it does not make a dependent compile again. The source of a crate in the workspace is left out, because it changes with every edit, including one that does not change the crate's metadata.
pub type Sources = BTreeMap<String, tg::Artifact>;

// Get the sources that the crates that a compilation names with `--extern` recorded. A procedural macro is left out, because rustc does not read the metadata of its dependencies.
pub fn dependencies<'a>(externs: impl IntoIterator<Item = &'a str>) -> Sources {
	let mut sources = Sources::new();
	for value in externs {
		let path = Path::new(value.split_once('=').map_or(value, |(_, path)| path));
		let library = path
			.extension()
			.is_some_and(|extension| extension == "rmeta" || extension == "rlib");
		if !library {
			continue;
		}
		sources.extend(read(path));
	}
	sources
}

// Record the sources behind the crate that a compilation writes to `out_dir` with the file stem `stem`, which are the sources of its dependencies and its own source if it is from outside of the workspace.
pub fn write(out_dir: &Path, stem: &str, sources: &Sources) -> tg::Result<()> {
	let directory = out_dir.join(DIRECTORY);
	fs::create_dir_all(&directory)
		.map_err(|error| tg::error!(!error, "failed to create the sources directory"))?;
	let mut contents = String::new();
	for artifact in sources.values() {
		contents.push_str(&artifact.to_referent().to_string());
		contents.push('\n');
	}

	// Replace the record atomically, because another compilation can read it at any time.
	let temporary = tempfile::NamedTempFile::new_in(&directory)
		.map_err(|error| tg::error!(!error, "failed to create the record's temporary file"))?;
	fs::write(temporary.path(), contents)
		.map_err(|error| tg::error!(!error, "failed to write the record"))?;
	temporary
		.persist(directory.join(stem))
		.map_err(|error| tg::error!(!error, "failed to install the record"))?;

	Ok(())
}

// Name the sources in the environment of a sandboxed compilation, so that the compilation can read them.
pub fn insert_env(env: &mut tg::value::Map, sources: &Sources) {
	let artifacts = sources.values().collect::<Vec<_>>();
	for (index, chunk) in artifacts.chunks(CHUNK).enumerate() {
		let mut components = Vec::with_capacity(chunk.len() * 2);
		for artifact in chunk {
			if !components.is_empty() {
				components.push(tg::template::Component::String(":".to_owned()));
			}
			components.push(tg::template::Component::Artifact((*artifact).clone()));
		}
		let template = tg::Template::with_components(components);
		env.insert(format!("{VARIABLE}_{index}"), tg::Value::Template(template));
	}
}

// Read the sources that the compilation of the crate in the file at a path recorded.
fn read(path: &Path) -> Sources {
	let Some(record) = record_path(path) else {
		return Sources::new();
	};
	let Ok(contents) = fs::read_to_string(record) else {
		return Sources::new();
	};
	contents
		.lines()
		.filter_map(|line| line.parse().ok())
		.map(|referent| {
			let artifact = tg::Artifact::with_referent(referent);
			(artifact.id().to_string(), artifact)
		})
		.collect()
}

fn record_path(path: &Path) -> Option<PathBuf> {
	let record = path.parent()?.join(DIRECTORY).join(path.file_stem()?);
	Some(record)
}
