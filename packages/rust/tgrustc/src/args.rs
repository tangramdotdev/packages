use {std::path::Path, tangram_client::prelude::*};

#[cfg(test)]
mod tests;

#[derive(Debug)]
pub struct Args {
	pub crate_name: Option<String>,
	pub extra_filename: Option<String>,
	pub out_dir: Option<String>,
	pub passthrough: Vec<String>,
	pub rustc: String,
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
	pub fn parse(mut args: impl Iterator<Item = String>) -> tg::Result<Self> {
		let rustc = args
			.next()
			.ok_or_else(|| tg::error!("expected the path to rustc as the first argument"))?;
		let mut crate_name = None;
		let mut extra_filename = None;
		let mut out_dir = None;
		let mut passthrough = Vec::new();
		let mut linker_features = false;
		let mut self_contained_lld = cfg!(all(
			target_arch = "x86_64",
			target_os = "linux",
			target_env = "gnu"
		));

		// Keep Cargo's arguments in order. Only the output directory changes in the sandbox.
		while let Some(arg) = args.next() {
			let separate = matches!(
				arg.as_str(),
				"--crate-name" | "--out-dir" | "--target" | "-C" | "--codegen"
			);
			let next = if separate {
				let value = args
					.next()
					.ok_or_else(|| tg::error!("expected a value for {arg}"))?;
				Some(value)
			} else {
				None
			};
			let (name, value) = if let Some(value) = &next {
				(arg.as_str(), value.as_str())
			} else if let Some(value) = arg.strip_prefix("-C") {
				("-C", value)
			} else {
				arg.split_once('=').unwrap_or((&arg, ""))
			};
			match name {
				"--crate-name" => crate_name = Some(value.to_owned()),
				"--out-dir" => {
					out_dir = Some(value.to_owned());
					continue;
				},
				"--target" => self_contained_lld = value == "x86_64-unknown-linux-gnu",
				"-C" | "--codegen" => match value.split_once('=') {
					Some(("extra-filename", value)) => extra_filename = Some(value.to_owned()),
					Some(("linker-features" | "linker_features", _)) => linker_features = true,
					_ => {},
				},
				_ => {},
			}
			passthrough.push(arg);
			passthrough.extend(next);
		}

		// Only x86_64 GNU/Linux needs this option to use the SDK linker. Honor project flags.
		if self_contained_lld && !linker_features {
			passthrough.extend(["-C".to_owned(), "linker-features=-lld".to_owned()]);
		}

		Ok(Self {
			crate_name,
			extra_filename,
			out_dir,
			passthrough,
			rustc,
		})
	}

	// Whether Cargo runs rustc through a workspace wrapper, such as `clippy-driver`, which then takes the place of rustc and receives the path of rustc as its first argument. Cargo does so only for the members of the workspace.
	pub fn has_workspace_wrapper(&self) -> bool {
		self.passthrough
			.first()
			.is_some_and(|arg| Path::new(arg).file_name() == Some("rustc".as_ref()))
	}

	// Whether this compiles a build script. A library, or a binary that Cargo names in `CARGO_BIN_NAME`, can have a name with the same prefix.
	pub fn is_build_script(&self) -> bool {
		let name = self
			.crate_name
			.as_deref()
			.is_some_and(|name| name.starts_with("build_script_"));
		name && self.values("--crate-type").contains(&"bin")
			&& std::env::var_os("CARGO_BIN_NAME").is_none()
	}

	// Compiler probes and compilations from stdin have no source path.
	pub fn source(&self) -> Option<&Path> {
		self.passthrough
			.iter()
			.map(Path::new)
			.find(|path| path.extension().is_some_and(|ext| ext == "rs"))
	}

	// Whether rustc writes the dependency information of the compilation to its output directory, where it names the variables that the compilation reads. Rustc writes a `dep-info` output that has a path of its own to that path instead.
	pub fn emits_dep_info(&self) -> bool {
		self.values("--emit").contains(&"dep-info")
	}

	// Whether rustc writes an executable to the output directory.
	pub fn emits_executable(&self) -> bool {
		let emit = self.values("--emit");
		if !emit.is_empty() && !emit.contains(&"link") {
			return false;
		}
		let types = self.values("--crate-type");
		types.is_empty()
			|| types.contains(&"bin")
			|| self.passthrough.iter().any(|arg| arg == "--test")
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

	// Get the comma-separated values of each occurrence of an option, as `OPTION VALUE` or `OPTION=VALUE`.
	fn values(&self, option: &str) -> Vec<&str> {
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
			values.extend(value.split(','));
		}
		values
	}
}
