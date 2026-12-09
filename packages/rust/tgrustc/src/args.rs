use std::path::Path;
use tangram_client::prelude::*;

#[cfg(test)]
mod tests;

#[derive(Debug)]
pub struct Args {
	pub rustc: String,
	pub out_dir: Option<String>,
	pub crate_name: Option<String>,
	pub extra_filename: Option<String>,
	pub passthrough: Vec<String>,
}

// Remove the codegen option that names the incremental compilation directory from rustc's arguments, in each form that rustc accepts, keeping the other arguments in order.
pub fn without_incremental(args: &[String]) -> Vec<String> {
	let prefixes = ["--codegen=incremental=", "-Cincremental="];
	let mut kept = Vec::with_capacity(args.len());
	let mut iter = args.iter();
	while let Some(arg) = iter.next() {
		if matches!(arg.as_str(), "-C" | "--codegen")
			&& let Some(option) = iter.next()
		{
			if !option.starts_with("incremental=") {
				kept.push(arg.clone());
				kept.push(option.clone());
			}
			continue;
		}
		if prefixes.iter().any(|prefix| arg.starts_with(prefix)) {
			continue;
		}
		kept.push(arg.clone());
	}
	kept
}

impl Args {
	pub fn parse() -> tg::Result<Self> {
		let mut all = std::env::args().skip(1);
		let rustc = all
			.next()
			.ok_or_else(|| tg::error!("expected rustc binary as first argument"))?;

		let mut out_dir = None;
		let mut crate_name = None;
		let mut extra_filename = None;
		let mut passthrough = Vec::new();
		while let Some(arg) = all.next() {
			if arg == "--out-dir" {
				out_dir = all.next();
				continue;
			}
			if let Some(rest) = arg.strip_prefix("--out-dir=") {
				out_dir = Some(rest.to_owned());
				continue;
			}
			if arg == "--crate-name" {
				let value = all
					.next()
					.ok_or_else(|| tg::error!("--crate-name was the last argument"))?;
				crate_name = Some(value.clone());
				passthrough.push(arg);
				passthrough.push(value);
				continue;
			}
			if let Some(rest) = arg.strip_prefix("--crate-name=") {
				crate_name = Some(rest.to_owned());
				passthrough.push(arg);
				continue;
			}
			if arg == "-C"
				&& let Some(next) = all.next()
			{
				if let Some(rest) = next.strip_prefix("extra-filename=") {
					extra_filename = Some(rest.to_owned());
				}
				passthrough.push(arg);
				passthrough.push(next);
				continue;
			}
			passthrough.push(arg);
		}

		Ok(Self {
			rustc,
			out_dir,
			crate_name,
			extra_filename,
			passthrough,
		})
	}

	// Whether this compiles a build script. A library, or a binary that Cargo names in `CARGO_BIN_NAME`, can have a name with the same prefix.
	pub fn is_build_script(&self) -> bool {
		let name = self
			.crate_name
			.as_deref()
			.is_some_and(|name| name.starts_with("build_script_"));
		let executable = self
			.passthrough
			.windows(2)
			.any(|args| args[0] == "--crate-type" && args[1] == "bin");
		name && executable && std::env::var_os("CARGO_BIN_NAME").is_none()
	}

	// Whether the compilation reads a source file, which rustc takes as an argument with the `.rs` extension. A probe of the compiler, such as `rustc -vV`, and a compilation of the standard input read none.
	pub fn reads_source(&self) -> bool {
		self.passthrough.iter().any(|arg| {
			Path::new(arg)
				.extension()
				.is_some_and(|extension| extension == "rs")
		})
	}

	// Whether rustc writes the dependency information of the compilation to its output directory, where it names the variables that the compilation reads. Rustc writes a `dep-info` output that has a path of its own to that path instead.
	pub fn emits_dep_info(&self) -> bool {
		self.values("--emit").contains(&"dep-info")
	}

	// Whether rustc writes the metadata of the compilation, which Cargo reads to start the crate's dependents before rustc generates code.
	pub fn emits_metadata(&self) -> bool {
		self.values("--emit").contains(&"metadata")
	}

	// Whether the compilation links its dependencies, which then must have their libraries rather than only their metadata. A compilation of a library that does not link, which is an `rlib`, needs only the metadata of its dependencies.
	pub fn links(&self) -> bool {
		let crate_types = self.values("--crate-type");
		self.passthrough.iter().any(|arg| arg == "--test")
			|| crate_types.is_empty()
			|| crate_types
				.iter()
				.any(|crate_type| !matches!(*crate_type, "lib" | "rlib"))
	}

	// Get the value of each `--extern` option, which is a crate's name and the path of its file, or only its name, and can start with options. A value is not a list, so a comma in a path does not separate it.
	pub fn externs(&self) -> Vec<&str> {
		self.occurrences("--extern")
	}

	// Whether the compilation caps the crate's lints, which Cargo does for a crate that is not a workspace member or a path dependency.
	pub fn caps_lints(&self) -> bool {
		!self.occurrences("--cap-lints").is_empty()
	}

	// Whether the compilation writes a library that another compilation can name with `--extern`.
	pub fn is_library(&self) -> bool {
		let test = self.passthrough.iter().any(|arg| arg == "--test");
		let library = self
			.values("--crate-type")
			.iter()
			.any(|crate_type| matches!(*crate_type, "dylib" | "lib" | "proc-macro" | "rlib"));
		library && !test
	}

	// Whether the compilation writes a procedural macro.
	pub fn is_proc_macro(&self) -> bool {
		self.values("--crate-type").contains(&"proc-macro")
	}

	// Get the stem of the files that the compilation writes for a library, such as `libfoo-0123abcd`.
	pub fn library_stem(&self) -> Option<String> {
		let name = self.crate_name.as_deref()?;
		let extra = self.extra_filename.as_deref().unwrap_or_default();
		Some(format!("lib{name}{extra}"))
	}

	// Get the comma-separated values of each occurrence of an option, as `OPTION VALUE` or `OPTION=VALUE`.
	fn values(&self, option: &str) -> Vec<&str> {
		self.occurrences(option)
			.into_iter()
			.flat_map(|value| value.split(','))
			.collect()
	}

	// Get the value of each occurrence of an option, as `OPTION VALUE` or `OPTION=VALUE`.
	fn occurrences(&self, option: &str) -> Vec<&str> {
		let mut values = Vec::new();
		let mut iter = self.passthrough.iter();
		while let Some(arg) = iter.next() {
			let value = if arg == option {
				let Some(value) = iter.next() else {
					break;
				};
				value.as_str()
			} else if let Some(value) = arg
				.strip_prefix(option)
				.and_then(|value| value.strip_prefix('='))
			{
				value
			} else {
				continue;
			};
			values.push(value);
		}
		values
	}
}
