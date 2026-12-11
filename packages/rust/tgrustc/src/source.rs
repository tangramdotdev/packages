use crate::{
	args::{self, Args},
	outer,
};
use futures::future;
use std::{
	collections::{BTreeMap, BTreeSet},
	path::{Component, Path, PathBuf},
	process::Stdio,
};
use tangram_client::prelude::*;

#[cfg(test)]
mod tests;

// The macros that read a file at a path relative to the file that invokes them.
const INCLUDE_MACROS: [&str; 3] = ["include!", "include_bytes!", "include_str!"];

// The name of `OUT_DIR` in a source that holds it beside the crate's directory.
pub const OUT_DIR_NAME: &str = ".tgrustc-out-dir";

// The source that a compilation reads. It is the crate's directory, unless the crate includes files from outside of its directory or a variable holds a path into `OUT_DIR` relative to the crate's directory, in which case it is a skeleton that holds the crate's directory, only those files, and `OUT_DIR`. A build script's source can instead hold only the files in the crate's directory that rustc reads to compile it.
pub struct Source {
	pub artifact: tg::Artifact,
	pub directory: PathBuf,
	pub origin: Option<Origin>,
	pub path: Option<PathBuf>,
	pub relative_out_dir: Option<(String, String)>,
}

// The paths from which `checkin` creates the source of a crate, which are the crate's directory, the `OUT_DIR` that the source holds, if any, and the Cargo source, so that a later compilation can create the same source again while its files are unchanged.
#[derive(Clone, Debug, PartialEq)]
pub struct Origin {
	pub crate_directory: PathBuf,
	pub out_dir: Option<PathBuf>,
	pub source_directory: Option<PathBuf>,
}

// A directory tree under construction, whose leaves are artifacts.
enum Node {
	Artifact(tg::Artifact),
	Directory(BTreeMap<String, Node>),
}

// The dependency information that rustc writes for a compilation: the files that it reads, and each environment variable that the code reads at compile time, with its value if the variable is set.
#[derive(Debug, PartialEq)]
pub(crate) struct DepInfo {
	pub(crate) env: Vec<(String, Option<String>)>,
	files: Vec<PathBuf>,
}

// Check in the source of the crate in `crate_directory`, which holds `OUT_DIR` if a variable holds a path into it relative to the crate's directory.
pub async fn checkin(crate_directory: &Path) -> tg::Result<Source> {
	let origin = Origin {
		crate_directory: crate_directory.to_owned(),
		out_dir: relative_out_dir(crate_directory).map(|(out_dir, _)| out_dir),
		source_directory: std::env::var_os("TGRUSTC_SOURCE_DIR").map(PathBuf::from),
	};
	checkin_origin(origin).await
}

// Check in the source of a crate from its origin.
pub async fn checkin_origin(origin: Origin) -> tg::Result<Source> {
	// Check in the crate's directory.
	let crate_directory = origin.crate_directory.as_path();
	let crate_artifact =
		tg::Artifact::with_referent(outer::checkin(crate_directory).await?.artifact);

	// Find the files that the crate includes from elsewhere in the Cargo source.
	let files = match &origin.source_directory {
		Some(source_directory) => external_files(crate_directory, source_directory)?,
		None => BTreeSet::new(),
	};
	if files.is_empty() && origin.out_dir.is_none() {
		let source = Source {
			artifact: crate_artifact,
			directory: crate_directory.to_owned(),
			origin: Some(origin),
			path: None,
			relative_out_dir: None,
		};
		return Ok(source);
	}

	// Place the crate's directory in a new root.
	let (directory, crate_path) = placement(crate_directory, origin.source_directory.as_deref())?;
	let mut root = BTreeMap::new();
	insert(&mut root, &crate_path, crate_artifact)?;

	// Place each included file at its path in the Cargo source.
	for file in files {
		let artifact = tg::Artifact::with_referent(outer::checkin(&file).await?.artifact);
		let path = file
			.strip_prefix(&directory)
			.map_err(|_| tg::error!("expected an included file to be in the Cargo source"))?;
		insert(&mut root, path, artifact)?;
	}

	// Place `OUT_DIR` beside the crate's directory, so that the path to it relative to the crate's directory is the same in every sandbox.
	let relative_out_dir = match &origin.out_dir {
		Some(out_dir) => {
			let artifact = tg::Artifact::with_referent(outer::checkin(out_dir).await?.artifact);
			insert(&mut root, Path::new(OUT_DIR_NAME), artifact)?;
			let host = relative_path(crate_directory, out_dir)
				.display()
				.to_string();
			let sandbox = relative_path(&crate_path, Path::new(OUT_DIR_NAME));
			Some((host, sandbox.display().to_string()))
		},
		None => None,
	};
	let artifact = build(root);
	artifact.store().await?;

	let source = Source {
		artifact,
		directory,
		origin: Some(origin),
		path: Some(crate_path),
		relative_out_dir,
	};

	Ok(source)
}

// Create an empty source for a compilation that reads no source file and runs in `directory`, so that the directory is not checked in.
pub async fn empty(directory: &Path) -> tg::Result<Source> {
	let artifact = build(BTreeMap::new());
	artifact.store().await?;
	let source = Source {
		artifact,
		directory: directory.to_owned(),
		origin: None,
		path: None,
		relative_out_dir: None,
	};

	Ok(source)
}

// Check in the source of a build script in `crate_directory`. When rustc's dependency information names every file that the compilation reads, the source holds only those files at their paths in the crate's directory, so that an edit to another file in the crate's directory does not change the compilation's key. Otherwise, it is the source that `checkin` returns.
pub async fn checkin_build_script(
	crate_directory: &Path,
	args: &Args,
	cwd: &Path,
) -> tg::Result<Source> {
	// Find the files that rustc reads to compile the build script, unless a variable holds a path into `OUT_DIR` that the source must hold.
	let files = if relative_out_dir(crate_directory).is_none() {
		dep_info(args, cwd)
			.await
			.and_then(|dep_info| build_script_files(&dep_info, crate_directory, cwd))
	} else {
		None
	};
	let Some(files) = files else {
		return checkin(crate_directory).await;
	};

	// Place each file at its path in the crate's directory.
	let artifacts = future::try_join_all(files.into_iter().map(|(path, file)| async move {
		let artifact = tg::Artifact::with_referent(outer::checkin(&file).await?.artifact);
		Ok::<_, tg::Error>((path, artifact))
	}))
	.await?;
	let mut root = BTreeMap::new();
	for (path, artifact) in artifacts {
		insert(&mut root, &path, artifact)?;
	}
	let artifact = build(root);
	artifact.store().await?;

	let source = Source {
		artifact,
		directory: crate_directory.to_owned(),
		origin: None,
		path: None,
		relative_out_dir: None,
	};

	Ok(source)
}

// Check in a file of the Cargo source as the only file of a directory that stands for the Cargo source, so that the file keeps its name and files with the same contents have different paths. Return the directory and the file's path in it, or nothing if the path is not that of a file of the Cargo source.
pub async fn checkin_file(
	path: &Path,
	source_directory: &Path,
) -> tg::Result<Option<(tg::Artifact, PathBuf)>> {
	let Some(subpath) = file_path(path, source_directory) else {
		return Ok(None);
	};

	// Check in the target of a symbolic link, because the directory does not hold the target.
	let file = std::fs::canonicalize(path).map_err(
		|source| tg::error!(!source, path = %path.display(), "failed to canonicalize the path"),
	)?;
	let artifact = tg::Artifact::with_referent(outer::checkin(&file).await?.artifact);
	let directory = place(&subpath, artifact)?;
	directory.store().await?;

	Ok(Some((directory, subpath)))
}

// Get the path to `to` relative to `from`, from their components alone, as a build script computes it.
pub fn relative_path(from: &Path, to: &Path) -> PathBuf {
	let common = from
		.components()
		.zip(to.components())
		.take_while(|(left, right)| left == right)
		.count();
	let mut path = PathBuf::new();
	for _ in from.components().skip(common) {
		path.push("..");
	}
	for component in to.components().skip(common) {
		path.push(component);
	}
	path
}

impl Source {
	// Get the template for a path in the crate's directory in the sandbox, which has no string component for the crate's directory itself when the source is the crate's directory.
	#[must_use]
	pub fn crate_template(&self, suffix: &str) -> tg::Template {
		let path = self
			.path
			.as_ref()
			.map_or_else(String::new, |path| format!("/{}", path.display()));
		let path = format!("{path}{suffix}");
		let mut components = vec![tg::template::Component::Artifact(self.artifact.clone())];
		if !path.is_empty() {
			components.push(tg::template::Component::String(path));
		}
		tg::Template::with_components(components)
	}
}

impl Origin {
	// Whether the directories from which the source is created are on the disk.
	#[must_use]
	pub fn exists(&self) -> bool {
		self.crate_directory.is_dir()
			&& self.out_dir.as_ref().is_none_or(|out_dir| out_dir.is_dir())
	}
}

// Get the host directory that a new root stands for and the crate's path in it, which is the crate's path in the Cargo source, or its name in its parent directory if it is not inside the Cargo source.
fn placement(
	crate_directory: &Path,
	source_directory: Option<&Path>,
) -> tg::Result<(PathBuf, PathBuf)> {
	if let Some(source_directory) = source_directory
		&& let Ok(path) = crate_directory.strip_prefix(source_directory)
		&& !path.as_os_str().is_empty()
	{
		return Ok((source_directory.to_owned(), path.to_owned()));
	}
	let parent = crate_directory
		.parent()
		.ok_or_else(|| tg::error!("expected the crate's directory to have a parent"))?;
	let name = crate_directory
		.file_name()
		.ok_or_else(|| tg::error!("expected the crate's directory to have a name"))?;
	Ok((parent.to_owned(), PathBuf::from(name)))
}

// Get `OUT_DIR` and its path relative to the crate's directory if a variable other than `OUT_DIR` holds a path that starts with that relative path, as a build script prints for a macro that resolves paths against the manifest directory.
fn relative_out_dir(crate_directory: &Path) -> Option<(PathBuf, String)> {
	let out_dir = PathBuf::from(std::env::var_os("OUT_DIR")?);
	if !out_dir.is_absolute() || !out_dir.is_dir() {
		return None;
	}
	let relative = relative_path(crate_directory, &out_dir)
		.to_str()?
		.to_owned();
	let prefix = format!("{relative}/");
	let found = std::env::vars().any(|(name, value)| {
		name != "OUT_DIR" && (value == relative || value.starts_with(&prefix))
	});
	found.then_some((out_dir, relative))
}

// Find the files outside of the crate's directory and inside the Cargo source that the crate's Rust files include with a literal path, following included Rust files.
fn external_files(
	crate_directory: &Path,
	source_directory: &Path,
) -> tg::Result<BTreeSet<PathBuf>> {
	// A crate at the root of the Cargo source has nothing outside of it to include.
	if !crate_directory.starts_with(source_directory) || crate_directory == source_directory {
		return Ok(BTreeSet::new());
	}

	// Scan the crate's Rust files, and each Rust file that they include, for paths.
	let mut pending = rust_files(crate_directory)?;
	let mut scanned = BTreeSet::new();
	let mut files = BTreeSet::new();
	while let Some(file) = pending.pop() {
		if !scanned.insert(file.clone()) {
			continue;
		}
		let Ok(text) = std::fs::read_to_string(&file) else {
			continue;
		};
		let Some(parent) = file.parent() else {
			continue;
		};
		for path in included_paths(&text) {
			let path = normalize(&parent.join(path));
			if !path.starts_with(source_directory) || !path.is_file() {
				continue;
			}
			if path.extension().is_some_and(|extension| extension == "rs") {
				pending.push(path.clone());
			}
			if !path.starts_with(crate_directory) {
				files.insert(path);
			}
		}
	}

	Ok(files)
}

// List the Rust files in a crate's directory recursively, skipping hidden directories and Cargo's target directory.
fn rust_files(crate_directory: &Path) -> tg::Result<Vec<PathBuf>> {
	let target_directory = crate_directory.join("target");
	let mut files = Vec::new();
	let mut pending = vec![crate_directory.to_owned()];
	while let Some(directory) = pending.pop() {
		let entries = std::fs::read_dir(&directory).map_err(
			|source| tg::error!(!source, path = %directory.display(), "failed to read the directory"),
		)?;
		for entry in entries {
			let entry =
				entry.map_err(|source| tg::error!(!source, "failed to read a directory entry"))?;
			let path = entry.path();
			let file_type = entry
				.file_type()
				.map_err(|source| tg::error!(!source, "failed to get the file type"))?;
			let name = entry.file_name();
			if file_type.is_dir() {
				if path != target_directory && !name.to_string_lossy().starts_with('.') {
					pending.push(path);
				}
			} else if file_type.is_file()
				&& path.extension().is_some_and(|extension| extension == "rs")
			{
				files.push(path);
			}
		}
	}
	Ok(files)
}

// Get the literal paths in the invocations of the include macros in Rust source text.
fn included_paths(text: &str) -> Vec<String> {
	let mut paths = Vec::new();
	for name in INCLUDE_MACROS {
		for (index, _) in text.match_indices(name) {
			// Skip a longer identifier that ends with the macro's name.
			let before = text[..index].chars().next_back();
			if before.is_some_and(|c| c.is_alphanumeric() || c == '_') {
				continue;
			}
			let rest = text[index + name.len()..].trim_start();
			let Some(rest) = rest.strip_prefix(['(', '[', '{']) else {
				continue;
			};
			if let Some(path) = string_literal(rest.trim_start()) {
				paths.push(path);
			}
		}
	}
	paths
}

// Parse a string literal without escapes, or a raw string literal, at the start of the text.
fn string_literal(text: &str) -> Option<String> {
	if let Some(rest) = text.strip_prefix('r') {
		let hashes = rest.len() - rest.trim_start_matches('#').len();
		let rest = rest[hashes..].strip_prefix('"')?;
		let terminator = format!("\"{}", "#".repeat(hashes));
		let end = rest.find(&terminator)?;
		return Some(rest[..end].to_owned());
	}
	let rest = text.strip_prefix('"')?;
	let end = rest.find('"')?;
	let literal = &rest[..end];
	if literal.contains('\\') {
		return None;
	}
	Some(literal.to_owned())
}

// Run rustc on the host in `cwd` to write only the dependency information of a compilation, discarding its diagnostics, and parse it. Return nothing if rustc fails.
async fn dep_info(args: &Args, cwd: &Path) -> Option<DepInfo> {
	let rustc = args.rustc.clone();
	let passthrough = args.passthrough.clone();
	let cwd = cwd.to_owned();
	tokio::task::spawn_blocking(move || {
		let directory = tempfile::tempdir().ok()?;
		let path = directory.path().join("dep-info.d");
		let arguments = dep_info_args(&passthrough, &path)?;
		let status = std::process::Command::new(&rustc)
			.args(&arguments)
			.current_dir(&cwd)
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null())
			.status()
			.ok()?;
		if !status.success() {
			return None;
		}
		let text = std::fs::read_to_string(&path).ok()?;
		parse_dep_info(&text)
	})
	.await
	.ok()
	.flatten()
}

// Get the arguments that make rustc write only the dependency information of a compilation to `path`, by removing the options that select its outputs, its output directory, its incremental directory, and the format of its diagnostics. Return nothing if an argument names a file of more arguments, which cannot be rewritten.
fn dep_info_args(passthrough: &[String], path: &Path) -> Option<Vec<String>> {
	let prefixes = ["--emit=", "--error-format=", "--json=", "--out-dir="];
	let mut arguments = Vec::with_capacity(passthrough.len() + 1);
	let mut iter = args::without_incremental(passthrough).into_iter();
	while let Some(arg) = iter.next() {
		if arg.starts_with('@') {
			return None;
		}
		if matches!(
			arg.as_str(),
			"--emit" | "--error-format" | "--json" | "--out-dir" | "-o"
		) {
			iter.next();
			continue;
		}
		if prefixes.iter().any(|prefix| arg.starts_with(prefix)) {
			continue;
		}
		arguments.push(arg);
	}
	arguments.push(format!("--emit=dep-info={}", path.display()));
	Some(arguments)
}

// Parse the dependency information that rustc writes: the prerequisites of its first rule, whose paths escape spaces with a backslash, and its `# env-dep:` lines, which escape backslashes, newlines, and carriage returns in names and values. Return nothing if an `# env-dep:` line holds an escape that rustc does not write.
pub(crate) fn parse_dep_info(text: &str) -> Option<DepInfo> {
	// Split the prerequisites of the first rule at the spaces that are not escaped.
	let rule = text
		.lines()
		.find(|line| !line.is_empty() && !line.starts_with('#'))?;
	let (_, prerequisites) = rule.split_once(": ")?;
	let mut files = Vec::new();
	let mut file = String::new();
	let mut chars = prerequisites.chars().peekable();
	while let Some(c) = chars.next() {
		if c == '\\' && chars.peek() == Some(&' ') {
			file.push(' ');
			chars.next();
		} else if c == ' ' {
			if !file.is_empty() {
				files.push(PathBuf::from(std::mem::take(&mut file)));
			}
		} else {
			file.push(c);
		}
	}
	if !file.is_empty() {
		files.push(PathBuf::from(file));
	}

	// Read each variable and its value, if it is set, undoing the escapes with which rustc writes them.
	let env = text
		.lines()
		.filter_map(|line| line.strip_prefix("# env-dep:"))
		.map(|variable| {
			let entry = match variable.split_once('=') {
				Some((name, value)) => (
					outer::unescape_depfile_env_value(name)?,
					Some(outer::unescape_depfile_env_value(value)?),
				),
				None => (outer::unescape_depfile_env_value(variable)?, None),
			};
			Some(entry)
		})
		.collect::<Option<_>>()?;

	let dep_info = DepInfo { env, files };
	Some(dep_info)
}

// Get the files of a build script's source from rustc's dependency information, each by its path in the crate's directory and the host file that it names. Return nothing if a file is outside of the crate's directory or missing, or if the build script reads a variable at compile time whose value names the crate's directory, because that value would name the narrowed source in the sandbox and the build script runs against another source.
fn build_script_files(
	dep_info: &DepInfo,
	crate_directory: &Path,
	cwd: &Path,
) -> Option<BTreeMap<PathBuf, PathBuf>> {
	// Check the variables that the build script reads.
	let directory = crate_directory.display().to_string();
	let reads_directory = dep_info.env.iter().any(|(name, value)| {
		matches!(name.as_str(), "CARGO_MANIFEST_DIR" | "CARGO_MANIFEST_PATH")
			|| value
				.as_ref()
				.is_some_and(|value| value.contains(&directory))
	});
	if reads_directory || dep_info.files.is_empty() {
		return None;
	}

	// Find each file's path in the crate's directory, without a `..` component, and the regular file that it names, following symbolic links.
	let mut files = BTreeMap::new();
	for path in &dep_info.files {
		let path = cwd.join(path);
		let subpath = path.strip_prefix(crate_directory).ok()?;
		let normal = subpath
			.components()
			.all(|component| matches!(component, Component::Normal(_)));
		if !normal {
			return None;
		}
		let file = std::fs::canonicalize(&path)
			.ok()
			.filter(|file| file.is_file())?;
		files.insert(subpath.to_owned(), file);
	}

	Some(files)
}

// Resolve the `.` and `..` components of an absolute path without reading the file system.
fn normalize(path: &Path) -> PathBuf {
	let mut normalized = PathBuf::new();
	for component in path.components() {
		match component {
			Component::CurDir => {},
			Component::Normal(_) | Component::Prefix(_) | Component::RootDir => {
				normalized.push(component);
			},
			Component::ParentDir => {
				normalized.pop();
			},
		}
	}
	normalized
}

// Get the path in the Cargo source of the file at an absolute path.
fn file_path(path: &Path, source_directory: &Path) -> Option<PathBuf> {
	if !path.is_absolute() || !path.is_file() {
		return None;
	}
	let path = normalize(path);
	let path = path.strip_prefix(source_directory).ok()?;
	Some(path.to_owned())
}

// Place an artifact at a relative path in a new directory.
fn place(path: &Path, artifact: tg::Artifact) -> tg::Result<tg::Artifact> {
	let mut root = BTreeMap::new();
	insert(&mut root, path, artifact)?;
	Ok(build(root))
}

// Insert an artifact into a directory tree at a relative path.
fn insert(
	root: &mut BTreeMap<String, Node>,
	path: &Path,
	artifact: tg::Artifact,
) -> tg::Result<()> {
	let names = path
		.components()
		.map(|component| component.as_os_str().to_string_lossy().into_owned())
		.collect::<Vec<_>>();
	let Some((last, parents)) = names.split_last() else {
		return Err(tg::error!("expected a non-empty path"));
	};
	let mut entries = root;
	for name in parents {
		let node = entries
			.entry(name.clone())
			.or_insert_with(|| Node::Directory(BTreeMap::new()));
		let Node::Directory(children) = node else {
			return Err(tg::error!(%name, "expected a directory in the source"));
		};
		entries = children;
	}
	entries.insert(last.clone(), Node::Artifact(artifact));
	Ok(())
}

// Build a directory artifact from a directory tree.
fn build(entries: BTreeMap<String, Node>) -> tg::Artifact {
	let entries = entries
		.into_iter()
		.map(|(name, node)| {
			let artifact = match node {
				Node::Artifact(artifact) => artifact,
				Node::Directory(children) => build(children),
			};
			(name, artifact)
		})
		.collect::<BTreeMap<_, _>>();
	tg::Directory::with_entries(entries).into()
}
