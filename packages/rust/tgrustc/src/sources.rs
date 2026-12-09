use {
	futures::{StreamExt as _, TryStreamExt as _, stream},
	std::{
		collections::{BTreeMap, BTreeSet},
		fs,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
};

#[cfg(test)]
mod tests;

// The directory beside a compilation's outputs that holds a record of the sources behind each crate.
const DIRECTORY: &str = ".tangram-sources";

// The prefix of the variables that name the sources of a compilation's dependencies in its sandbox.
pub const VARIABLE: &str = "TGRUSTC_DEPENDENCY_SOURCES";

// The length that the kernel allows for one variable, with its name.
const VARIABLE_LENGTH: usize = 131_072;

// The length that one variable's name and its terminator can take.
const NAME_LENGTH: usize = 64;

// The longest path that the store can have in a sandbox, which is the longest path that the kernel allows.
const STORE_LENGTH: usize = 4096;

// The number of sources that the proxy asks the server about at once.
const CONCURRENCY: usize = 64;

// The sources of the crates from outside of the workspace that a crate depends on, by ID. Rustc records the path of each source file of a crate in the crate's metadata, and when it compiles a dependent it reads the files that define the macros that the dependent uses, so a sandboxed compilation needs the sources of its dependencies at those paths. The source of such a crate never changes for one version of it, so naming it does not make a dependent compile again. The source of a crate in the workspace is left out, because it changes with every edit, including one that does not change the crate's metadata.
pub type Sources = BTreeMap<String, tg::Artifact>;

// The sources that the dependencies of a compilation recorded.
#[derive(Debug, Default)]
pub struct Dependencies {
	// The path of each record that the sources came from.
	records: Vec<PathBuf>,

	// The sources.
	pub sources: Sources,

	// The name of each dependency that has no record, which a compilation that did not run through this proxy wrote.
	pub unrecorded: Vec<String>,
}

// Whether a crate is from outside of the workspace, such as one from a registry, so that its source does not change for one version of it. Cargo caps the lints of such a crate, and its directory is outside of the Cargo source. A crate whose lints only the caller's flags cap is inside of the Cargo source. A crate is not from outside of the workspace when either directory is unknown.
pub fn is_upstream(
	caps_lints: bool,
	manifest_directory: Option<&Path>,
	source_directory: Option<&Path>,
) -> bool {
	let (Some(manifest_directory), Some(source_directory)) = (manifest_directory, source_directory)
	else {
		return false;
	};
	caps_lints && !manifest_directory.starts_with(source_directory)
}

// Get the sources that the crates that a compilation names with `--extern` recorded. A procedural macro records none, because rustc does not read the metadata of its dependencies.
pub fn dependencies<'a>(externs: impl IntoIterator<Item = &'a str>) -> tg::Result<Dependencies> {
	let mut dependencies = Dependencies::default();
	for value in externs {
		// Skip a crate that the compilation names without a path, which rustc finds in the toolchain.
		let Some((name, path)) = value.split_once('=') else {
			continue;
		};
		let Some(record) = record_path(Path::new(path)) else {
			continue;
		};
		if let Some(sources) = read(&record)? {
			dependencies.sources.extend(sources);
			dependencies.records.push(record);
		} else {
			let name = name.rsplit_once(':').map_or(name, |(_, name)| name);
			dependencies.unrecorded.push(name.to_owned());
		}
	}
	Ok(dependencies)
}

// Get the sources that a crate records for its dependents, which are the sources of its dependencies and its own source if there is one to record. A procedural macro records none.
pub fn recorded(dependencies: &Sources, own: Option<&tg::Artifact>, proc_macro: bool) -> Sources {
	if proc_macro {
		return Sources::new();
	}
	let mut sources = dependencies.clone();
	if let Some(own) = own {
		sources.insert(own.id().to_string(), own.clone());
	}
	sources
}

// Record the sources behind the crate that a compilation writes to `out_dir` with the file stem `stem`.
pub fn write(out_dir: &Path, stem: &str, sources: &Sources) -> tg::Result<()> {
	write_record(&out_dir.join(DIRECTORY).join(stem), sources)
}

// Name the sources in the environment of a sandboxed compilation in place of the ones that it names, so that the compilation can read them. Each variable holds as many sources as fit in the length that the kernel allows for one variable, whatever the path of the store in the sandbox is.
pub fn insert_env(env: &mut tg::value::Map, sources: &Sources) {
	env.retain(|name, _| !name.starts_with(VARIABLE));
	let mut variables = Vec::new();
	let mut components = Vec::new();
	let mut length = 0;
	for (id, artifact) in sources {
		let entry = STORE_LENGTH + 1 + id.len() + 1;
		if !components.is_empty() && length + entry > VARIABLE_LENGTH - NAME_LENGTH {
			variables.push(std::mem::take(&mut components));
			length = 0;
		}
		if !components.is_empty() {
			components.push(tg::template::Component::String(":".to_owned()));
		}
		components.push(tg::template::Component::Artifact(artifact.clone()));
		length += entry;
	}
	if !components.is_empty() {
		variables.push(components);
	}
	for (index, components) in variables.into_iter().enumerate() {
		let template = tg::Template::with_components(components);
		env.insert(format!("{VARIABLE}_{index}"), tg::Value::Template(template));
	}
}

// Remove the sources that the server does not have from the sources and from the records that they came from, so that a later compilation does not name them. A record outlives the server's objects when the server's data is cleared, or when a target directory moves to another server. Return whether a source was removed.
pub async fn remove_missing(dependencies: &mut Dependencies) -> tg::Result<bool> {
	// Find the sources that the server does not have.
	let missing = stream::iter(dependencies.sources.iter())
		.map(|(id, artifact)| async move {
			let metadata = tg::Object::from(artifact.clone())
				.try_get_metadata(tg::object::metadata::Options::default())
				.await?;
			Ok::<_, tg::Error>(metadata.is_none().then(|| id.clone()))
		})
		.buffer_unordered(CONCURRENCY)
		.try_filter_map(|id| async move { Ok(id) })
		.try_collect::<BTreeSet<_>>()
		.await?;
	if missing.is_empty() {
		return Ok(false);
	}

	// Remove them from the sources and from each record.
	dependencies.sources.retain(|id, _| !missing.contains(id));
	for record in &dependencies.records {
		let Some(mut sources) = read(record)? else {
			continue;
		};
		let length = sources.len();
		sources.retain(|id, _| !missing.contains(id));
		if sources.len() != length {
			write_record(record, &sources)?;
		}
	}

	Ok(true)
}

// Write a record of sources.
fn write_record(record: &Path, sources: &Sources) -> tg::Result<()> {
	let directory = record
		.parent()
		.ok_or_else(|| tg::error!("expected the record to have a parent"))?;
	fs::create_dir_all(directory)
		.map_err(|error| tg::error!(!error, "failed to create the sources directory"))?;
	let mut contents = String::new();
	for artifact in sources.values() {
		contents.push_str(&artifact.to_referent().to_string());
		contents.push('\n');
	}

	// Replace the record atomically, because another compilation can read it at any time.
	let temporary = tempfile::NamedTempFile::new_in(directory)
		.map_err(|error| tg::error!(!error, "failed to create the record's temporary file"))?;
	fs::write(temporary.path(), contents)
		.map_err(|error| tg::error!(!error, "failed to write the record"))?;
	temporary
		.persist(record)
		.map_err(|error| tg::error!(!error, "failed to install the record"))?;

	Ok(())
}

// Read a record of sources, or nothing if there is no record.
fn read(record: &Path) -> tg::Result<Option<Sources>> {
	let contents = match fs::read_to_string(record) {
		Ok(contents) => contents,
		Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
		Err(error) => {
			return Err(
				tg::error!(!error, path = %record.display(), "failed to read the record of sources"),
			);
		},
	};
	let mut sources = Sources::new();
	for line in contents.lines() {
		let referent = line.parse().map_err(
			|error| tg::error!(!error, path = %record.display(), "failed to parse the record of sources"),
		)?;
		let artifact = tg::Artifact::with_referent(referent);
		sources.insert(artifact.id().to_string(), artifact);
	}
	Ok(Some(sources))
}

// Get the path of the record for the crate in the file at a path.
fn record_path(path: &Path) -> Option<PathBuf> {
	let record = path.parent()?.join(DIRECTORY).join(path.file_stem()?);
	Some(record)
}
