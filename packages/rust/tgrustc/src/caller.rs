use {
	std::{
		collections::{BTreeMap, BTreeSet},
		ffi::{OsStr, OsString},
		io::Write as _,
		os::unix::ffi::OsStrExt as _,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
};

#[cfg(test)]
mod tests;

// The length in bytes of the longest record of a caller's environment that the proxy prints. Linux fails every `exec` whose environment holds a string longer than 131072 bytes.
const LIMIT: usize = 65_536;

// Print the record of the caller's environment that a host build's script exports in `TGRUSTC_CALLER_ENV` before it sets any variable, in the directory where Cargo runs. The record holds the name and a digest of the value of each variable of this process other than the named variables, which the build sets, the variables that Cargo's configuration sets, and the record of an enclosing build. Print nothing and fail if the record is longer than `LIMIT`.
pub fn print(names: &[String]) -> tg::Result<()> {
	// Leave out the variables in the `[env]` tables of Cargo's configuration, because Cargo can give a compilation one of them with the caller's value.
	let directory = std::env::current_dir()
		.map_err(|source| tg::error!(!source, "failed to get the current directory"))?;
	let home = cargo_home(&directory);
	let mut names = names.to_vec();
	names.extend(config_env_names(&directory, home.as_deref()));

	// Print the record.
	let record = record(std::env::vars_os(), &names)
		.ok_or_else(|| tg::error!("the record of the caller's environment is too long"))?;
	std::io::stdout()
		.write_all(record.as_bytes())
		.map_err(|source| {
			tg::error!(
				!source,
				"failed to print the record of the caller's environment"
			)
		})?;
	Ok(())
}

// Read the record of the environment that the caller of a host build had before the build's script set any variable of its own. A sandboxed build has no caller, and neither does a host build whose script exported no record or a record that does not parse, so that its compilations keep every variable.
pub fn read() -> Option<BTreeMap<String, tg::Checksum>> {
	let record = std::env::var("TGRUSTC_CALLER_ENV").ok()?;
	parse(&record)
}

// Remove the caller's variables and the entries of `PATH` that are not artifacts from a compilation's environment, and return the values that it held for them. A variable is the caller's when the digest of the value that `current` gives it is the digest in the caller's record, because Cargo, a build script, or the build itself can set a variable of the same name. The variables that rustc, the linker, and the SDK's tools read without rustc naming them in the dependency information stay, and so do the variables that Cargo sets for each compilation.
pub fn exclude(
	env: &mut tg::value::Map,
	caller: &BTreeMap<String, tg::Checksum>,
	current: impl Fn(&str) -> Option<OsString>,
) -> tg::Result<tg::value::Map> {
	// Remove the caller's variables.
	let names = env
		.keys()
		.filter(|name| {
			name.as_str() != "PATH"
				&& !is_kept(name)
				&& caller.get(name.as_str()).is_some_and(|caller| {
					current(name).is_some_and(|value| digest(&value) == *caller)
				})
		})
		.cloned()
		.collect::<Vec<_>>();
	let mut excluded = tg::value::Map::new();
	for name in names {
		if let Some(value) = env.remove(&name) {
			excluded.insert(name, value);
		}
	}

	// Keep only the entries of `PATH` that are artifacts, also when the build adds the other entries in `env` or `pre`. The other entries can vary with the caller's shell, and they name directories outside of the sandbox.
	if let Some(path) = env.get("PATH")
		&& let Some(filtered) = artifact_entries(path)?
		&& let Some(path) = env.insert("PATH".to_owned(), filtered)
	{
		excluded.insert("PATH".to_owned(), path);
	}

	Ok(excluded)
}

// Get the names of the variables that the build tracks, which its code reads only with `env!` and `option_env!`, from `TGRUSTC_TRACKED_ENV`, which separates them with spaces.
pub fn tracked() -> BTreeSet<String> {
	std::env::var("TGRUSTC_TRACKED_ENV")
		.unwrap_or_default()
		.split_whitespace()
		.map(str::to_owned)
		.collect()
}

// Remove the tracked variables from the environment of a compilation or of a build script's run, and return the values that it held for them. Keep `PATH`, because every process needs it to find its tools. A listed name is removed even if it is one that the caller's filter always keeps, because the declaration says that it is read only where rustc records it.
pub fn exclude_tracked(env: &mut tg::value::Map, tracked: &BTreeSet<String>) -> tg::value::Map {
	tracked
		.iter()
		.filter(|name| name.as_str() != "PATH")
		.filter_map(|name| Some((name.clone(), env.remove(name)?)))
		.collect()
}

// Get the names of the excluded variables that the next spawn of a compilation needs. These are the variables that the compilation reads, as its dependency information names them, or all of them if it wrote none. A failed compilation whose dependency information names none of them needs all of them, because a variable that it reads without naming it can cause the failure.
pub fn needed(
	excluded: &tg::value::Map,
	read: Option<&BTreeSet<String>>,
	failed: bool,
) -> Vec<String> {
	let names = excluded
		.keys()
		.filter(|name| read.is_none_or(|read| read.contains(*name)))
		.cloned()
		.collect::<Vec<_>>();
	if names.is_empty() && failed {
		return excluded.keys().cloned().collect();
	}
	names
}

// Get the names of the variables that a package's build script sets for the package's compilations with `cargo::rustc-env`, from the build script's output, which Cargo keeps beside `OUT_DIR` in `run/stdout`.
pub fn build_script_env(out_dir: &Path) -> BTreeSet<String> {
	let Some(directory) = out_dir.parent() else {
		return BTreeSet::new();
	};
	let output = std::fs::read(directory.join("run/stdout")).unwrap_or_default();
	rustc_env_names(&output)
}

// Get the names of the variables that a build script's output reports that the build script reads, with `cargo::rerun-if-env-changed=NAME` or `cargo:rerun-if-env-changed=NAME`.
pub fn rerun_env_names(output: &[u8]) -> BTreeSet<String> {
	directives(output, "rerun-if-env-changed")
		.map(str::to_owned)
		.collect()
}

// Get the record of the variables other than the named ones, each as `NAME=DIGEST`, separated by spaces, or nothing if the record is longer than `LIMIT`. Leave out a variable whose name the record cannot hold, which then keeps its value in every compilation.
fn record(
	variables: impl IntoIterator<Item = (OsString, OsString)>,
	names: &[String],
) -> Option<String> {
	let mut digests = BTreeMap::new();
	for (name, value) in variables {
		let Some(name) = name.to_str() else {
			continue;
		};
		let skipped = name == "TGRUSTC_CALLER_ENV" || names.iter().any(|skipped| skipped == name);
		if skipped || name.is_empty() || name.contains(char::is_whitespace) {
			continue;
		}
		digests.insert(name.to_owned(), digest(&value));
	}
	let record = digests
		.iter()
		.map(|(name, digest)| format!("{name}={digest}"))
		.collect::<Vec<_>>()
		.join(" ");
	if record.len() > LIMIT {
		return None;
	}
	Some(record)
}

// Get Cargo's home directory, as Cargo finds it from the directory where it runs.
fn cargo_home(directory: &Path) -> Option<PathBuf> {
	if let Some(home) = std::env::var_os("CARGO_HOME").filter(|home| !home.is_empty()) {
		return Some(directory.join(home));
	}
	let home = std::env::var_os("HOME").filter(|home| !home.is_empty())?;
	Some(Path::new(&home).join(".cargo"))
}

// Get the names of the variables in the `[env]` tables of the configuration files that Cargo reads when it runs in a directory, which are `.cargo/config.toml` and `.cargo/config` in the directory and in each of its ancestors, and `config.toml` and `config` in Cargo's home directory. Skip a file that does not exist or does not parse, because Cargo fails to load a configuration that does not parse.
fn config_env_names(directory: &Path, home: Option<&Path>) -> BTreeSet<String> {
	let directories = directory
		.ancestors()
		.map(|ancestor| ancestor.join(".cargo"))
		.chain(home.map(Path::to_owned));
	let mut names = BTreeSet::new();
	for directory in directories {
		for file in ["config", "config.toml"] {
			let Ok(text) = std::fs::read_to_string(directory.join(file)) else {
				continue;
			};
			let Ok(config) = toml::from_str::<toml::Table>(&text) else {
				continue;
			};
			if let Some(toml::Value::Table(env)) = config.get("env") {
				names.extend(env.keys().cloned());
			}
		}
	}
	names
}

// Parse a record of the caller's environment, or return nothing if any entry does not parse.
fn parse(record: &str) -> Option<BTreeMap<String, tg::Checksum>> {
	record
		.split_whitespace()
		.map(|entry| {
			let (name, digest) = entry.split_once('=')?;
			let digest = digest.parse().ok()?;
			Some((name.to_owned(), digest))
		})
		.collect()
}

// Get the digest of a variable's value.
fn digest(value: &OsStr) -> tg::Checksum {
	let mut writer = tg::checksum::Writer::new(tg::checksum::Algorithm::Blake3);
	writer.update(value.as_bytes());
	writer.finalize()
}

// Get the names of the variables that a build script's output sets with `cargo::rustc-env=NAME=VALUE` or `cargo:rustc-env=NAME=VALUE`.
fn rustc_env_names(output: &[u8]) -> BTreeSet<String> {
	directives(output, "rustc-env")
		.filter_map(|directive| Some(directive.split_once('=')?.0.to_owned()))
		.collect()
}

// Get the value of each of a build script's instructions with a key, as `cargo::KEY=VALUE` or `cargo:KEY=VALUE`, reading each line of its output as Cargo does.
fn directives<'a>(output: &'a [u8], key: &'a str) -> impl Iterator<Item = &'a str> {
	output.split(|byte| *byte == b'\n').filter_map(move |line| {
		let line = std::str::from_utf8(line).ok()?.trim();
		let directive = line
			.strip_prefix("cargo::")
			.or_else(|| line.strip_prefix("cargo:"))?;
		directive.strip_prefix(key)?.strip_prefix('=')
	})
}

// Whether every compilation keeps a variable, whatever its value, because rustc, the linker, or a tool of the SDK reads it without rustc naming it in the dependency information, or because Cargo sets it. Rustc reads variables whose names start with `RUSTC_` or `RUST_` without naming them, such as `RUSTC_FORCE_RUSTC_VERSION`, which changes a library's metadata, and it reads the deployment target and the SDK of an Apple target. The GCC and Clang drivers that rustc runs to link search the directories in `LIBRARY_PATH` for libraries after those of `-L`, and those in `COMPILER_PATH` for the linker, and the GCC driver finds the linker and the startup files under `GCC_EXEC_PREFIX`. GNU ld writes `LD_RUN_PATH` as the run path of an output that has none, and searches it and `LD_LIBRARY_PATH` for the libraries that a shared library needs. The SDK's linker, strip, and wrapper read their options from variables with the `TANGRAM_` prefix. Cargo sets the variables that its documentation lists for crates for each compilation of a unit, and a caller that runs inside Cargo for the same package can hold the same values.
fn is_kept(name: &str) -> bool {
	matches!(
		name,
		"CARGO"
			| "CARGO_BIN_NAME"
			| "CARGO_CRATE_NAME"
			| "CARGO_MANIFEST_DIR"
			| "CARGO_MANIFEST_PATH"
			| "CARGO_PRIMARY_PACKAGE"
			| "CARGO_TARGET_TMPDIR"
			| "COMPILER_PATH"
			| "DEVELOPER_DIR"
			| "GCC_EXEC_PREFIX"
			| "LD_LIBRARY_PATH"
			| "LD_RUN_PATH"
			| "LIBRARY_PATH"
			| "OUT_DIR"
			| "SDKROOT"
	) || name.ends_with("_DEPLOYMENT_TARGET")
		|| name.starts_with("CARGO_BIN_EXE_")
		|| name.starts_with("CARGO_PKG_")
		|| name.starts_with("RUSTC_")
		|| name.starts_with("RUST_")
		|| name.starts_with("TANGRAM_")
}

// Get the entries of a `PATH` that start at an artifact, or nothing if every entry does.
fn artifact_entries(path: &tg::Value) -> tg::Result<Option<tg::Value>> {
	let components = match path {
		tg::Value::String(string) => vec![tg::template::Component::String(string.clone())],
		tg::Value::Template(template) => template.components.clone(),
		_ => return Ok(None),
	};

	// Split the components into entries at each colon in a string component.
	let mut entries = vec![Vec::new()];
	for component in components {
		let tg::template::Component::String(string) = component else {
			entries.last_mut().unwrap().push(component);
			continue;
		};
		for (index, part) in string.split(':').enumerate() {
			if index > 0 {
				entries.push(Vec::new());
			}
			if !part.is_empty() {
				let component = tg::template::Component::String(part.to_owned());
				entries.last_mut().unwrap().push(component);
			}
		}
	}

	// Keep each entry that starts with an artifact, or whose path is in an artifact.
	let count = entries.len();
	let mut kept = Vec::with_capacity(count);
	for entry in entries {
		let artifact = match entry.first() {
			Some(tg::template::Component::Artifact(_)) => true,
			Some(tg::template::Component::String(_))
				if entry.iter().all(tg::template::Component::is_string) =>
			{
				let path = entry
					.iter()
					.filter_map(|component| component.try_unwrap_string_ref().ok())
					.map(String::as_str)
					.collect::<String>();
				proxy::is_artifact_path(Path::new(&path))?
			},
			_ => false,
		};
		if artifact {
			kept.push(entry);
		}
	}
	if kept.len() == count {
		return Ok(None);
	}

	// Join the entries, merging adjacent strings.
	let mut components: Vec<tg::template::Component> = Vec::new();
	for (index, entry) in kept.into_iter().enumerate() {
		let separator = (index > 0).then(|| tg::template::Component::String(":".to_owned()));
		for component in separator.into_iter().chain(entry) {
			match (components.last_mut(), component) {
				(
					Some(tg::template::Component::String(last)),
					tg::template::Component::String(string),
				) => last.push_str(&string),
				(_, component) => components.push(component),
			}
		}
	}
	let path = tg::Value::Template(tg::Template::with_components(components));

	Ok(Some(path))
}
