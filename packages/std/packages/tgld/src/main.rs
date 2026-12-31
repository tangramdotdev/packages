use {
	itertools::Itertools as _,
	std::{
		collections::{BTreeMap, HashMap, HashSet},
		ffi::OsString,
		hash::BuildHasher,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
	tokio::io::AsyncReadExt as _,
};

mod controls;

type Hasher = fnv::FnvBuildHasher;

const LIBC: &str = "libc.so.6";

fn main() {
	if let Err(e) = main_inner() {
		common::error::print_error(e);
		std::process::exit(1);
	}
}

fn main_inner() -> tg::Result<()> {
	// Setup tracing.
	common::tracing::setup("TANGRAM_LINKER_TRACING");

	tg::init()?;
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.unwrap();

	// Read the options from the environment and arguments.
	let mut options = read_options()?;
	tracing::debug!(
		passthrough = options.controls.passthrough,
		embed = options.controls.embed,
		"parsed the controls"
	);

	// Resolve only the winning controls, before the native linker can leave an
	// unwrapped executable behind on a missing input.
	let controls = &mut options.controls;
	let inline = if !controls.passthrough
		&& (controls.wrapper_arg_value.is_some() || controls.wrapper_env_value.is_some())
	{
		runtime.block_on(common::linker::bind(
			controls
				.wrapper_arg_value
				.as_deref_mut()
				.unwrap_or_default(),
			controls.wrapper_env_value.as_mut(),
		))?
	} else {
		Vec::new()
	};

	// Run the command.
	let status = std::process::Command::new(&options.command_path)
		.args(&options.command_args)
		.status()
		.map_err(|error| tg::error!(source = error, "failed to run the command"))?;

	// If the command did not exit successfully, then exit with its code.
	if !status.success() {
		let code = status.code().unwrap_or(1);
		std::process::exit(code);
	}

	// If passthrough mode is enabled, then exit.
	if options.controls.passthrough {
		tracing::info!("Passthrough mode enabled. Exiting.");
		return Ok(());
	}

	// If there is no file with the output path name, then exit.
	if !options.output_path.exists() {
		tracing::info!("No output file found. Exiting.");
		return Ok(());
	}

	// Create the wrapper.
	runtime.block_on(create_wrapper(&options, inline))?;

	Ok(())
}

// The options read from the environment and arguments.
#[derive(Debug)]
struct Options {
	/// Paths which may contain additional dynamic libraries passed on the command line, not via a library path.
	additional_library_candidate_paths: Vec<PathBuf>,

	/// The original arguments to the command.
	command_args: Vec<OsString>,

	/// The path to the command that will be invoked.
	command_path: PathBuf,

	/// The component controls.
	controls: controls::Settings,

	/// The directory of gconv modules that glibc's iconv loads its character set conversions from.
	gconv_path: Option<String>,

	/// The path to the injection library.
	injection_path: Option<String>,

	/// Any additional arguments to pass to the interpreter.
	interpreter_args: Option<String>,

	/// The library directory that contains the interpreter's C library.
	interpreter_library_path: Option<String>,

	/// The interpreter used by the output executable.
	interpreter_path: Option<String>,

	/// The library paths.
	library_paths: Vec<String>,

	/// The output path.
	output_path: PathBuf,
}

// Read the options from the environment and arguments.
fn read_options() -> tg::Result<Options> {
	read_options_with_args(std::env::args_os().skip(1), |name| std::env::var_os(name))
}

#[allow(clippy::too_many_lines)]
fn read_options_with_args(
	mut args: impl Iterator<Item = OsString>,
	mut lookup: impl FnMut(&str) -> Option<OsString>,
) -> tg::Result<Options> {
	let mut command_args = Vec::new();
	let mut output_path: Option<PathBuf> = None;
	let mut library_paths = Vec::new();
	let command_path = lookup("TANGRAM_LINKER_COMMAND_PATH")
		.ok_or_else(|| tg::error!("TANGRAM_LINKER_COMMAND_PATH must be set"))?
		.into();
	let gconv_path = lookup("TANGRAM_LINKER_GCONV_PATH").and_then(|value| value.into_string().ok());
	let interpreter_path =
		lookup("TANGRAM_LINKER_INTERPRETER_PATH").and_then(|value| value.into_string().ok());
	let interpreter_args =
		lookup("TANGRAM_LINKER_INTERPRETER_ARGS").and_then(|value| value.into_string().ok());
	let interpreter_library_path = lookup("TANGRAM_LINKER_INTERPRETER_LIBRARY_PATH")
		.and_then(|value| value.into_string().ok());
	let injection_path =
		lookup("TANGRAM_LINKER_INJECTION_PATH").and_then(|value| value.into_string().ok());
	let mut controls = controls::Settings::from_env(lookup)?;
	let mut ended = false;
	let mut additional_library_candidate_paths = Vec::new();

	// Handle the arguments.
	while let Some(arg) = args.next() {
		if !ended && controls.consume(&arg)? {
			continue;
		}
		ended |= arg == "--";
		command_args.push(arg.clone());
		let Some(arg) = arg.to_str() else {
			continue;
		};
		if ended {
			if is_library_candidate(arg)
				&& let Ok(path) = std::fs::canonicalize(arg)
			{
				additional_library_candidate_paths.push(path);
			}
			continue;
		}

		// Handle the output path argument.
		if arg == "-o" || arg == "--output" {
			if let Some(path) = args.next() {
				command_args.push(path.clone());
				output_path = Some(path.into());
			}
		} else if let Some(output_arg) = arg.strip_prefix("-o") {
			output_path = Some(output_arg.into());
		} else if let Some(output_arg) = arg.strip_prefix("--output=") {
			output_path = Some(output_arg.into());
		}

		// Handle the library path argument.
		if arg == "-L" || arg == "--library-path" {
			if let Some(library_path) = args.next() {
				command_args.push(library_path.clone());
				library_paths.push(
					library_path
						.into_string()
						.map_err(|_| tg::error!("expected a UTF-8 library path"))?,
				);
			}
		} else if let Some(library_arg) = arg.strip_prefix("--library-path=") {
			library_paths.push(library_arg.to_owned());
		} else if let Some(library_path) = arg.strip_prefix("-L") {
			library_paths.push(library_path.to_owned());
		} else if let Some(wl_args) = arg.strip_prefix("-Wl,") {
			// Handle -Wl,-L,/path and -Wl,-rpath-link,/path.
			let parts: Vec<&str> = wl_args.split(',').collect();
			for window in parts.windows(2) {
				if window[0] == "-L" || window[0] == "-rpath-link" {
					library_paths.extend(
						window[1]
							.split(':')
							.filter(|p| !p.is_empty())
							.map(String::from),
					);
				}
			}
			// Handle -Wl,-L=/path and -Wl,-rpath-link=/path forms.
			for part in &parts {
				if let Some(path) = part
					.strip_prefix("-L=")
					.or_else(|| part.strip_prefix("-rpath-link="))
				{
					library_paths
						.extend(path.split(':').filter(|p| !p.is_empty()).map(String::from));
				}
			}
		}

		// Add any dynamic libraries passed directly to the linker.
		if is_library_candidate(arg) {
			// If the path can't be canonicalized, do nothing - it's not a valid library candidate.
			if let Ok(canonical_path) = std::fs::canonicalize(arg) {
				additional_library_candidate_paths.push(canonical_path);
			}
		}
	}

	// If no explicit output path was provided, instead look for `a.out`.
	let output_path = output_path.unwrap_or_else(|| "a.out".into());

	let options = Options {
		additional_library_candidate_paths,
		command_args,
		command_path,
		controls,
		gconv_path,
		injection_path,
		interpreter_args,
		interpreter_library_path,
		interpreter_path,
		library_paths,
		output_path,
	};

	Ok(options)
}

#[allow(clippy::too_many_lines)]
async fn create_wrapper(options: &Options, mut inline: Vec<tg::Value>) -> tg::Result<()> {
	// Analyze the output file.
	let AnalyzeOutputFileOutput {
		entrypoint,
		interpreter,
		is_executable,
		name,
		needed_libraries: initial_needed_libraries,
		..
	} = analyze_output_file(&options.output_path).await?;
	tracing::debug!(?is_executable, ?interpreter, ?initial_needed_libraries);

	// If the file is executable but does not need an interpreter, it is static or static-PIE linked. Abort here.
	if !options.controls.embed
		&& is_executable
		&& matches!(interpreter, InterpreterRequirement::None)
	{
		tracing::info!("No interpreter needed for static executable. Exiting without wrapping.");
		return Ok(());
	}

	// The loader opens absolute DT_NEEDED entries directly, bypassing the search path.
	let mut needed_libraries = HashMap::with_hasher(Hasher::default());
	let absolute = collect_libraries(initial_needed_libraries, &mut needed_libraries)?;
	let ids = absolute.iter().map(|(id, _)| id.clone()).collect();
	let inputs = common::linker::command_dependencies(ids)
		.await
		.map_err(|error| tg::error!(!error, "failed to bind absolute library paths"))?;
	let files = absolute_libraries(&absolute, &inputs).await?;

	// On macOS, retain only filenames and remove the "self" and "libSystem.B.dylib" entries.
	if cfg!(target_os = "macos") {
		needed_libraries.retain(|key, _| {
			!key.contains("self")
				&& !key.contains("libSystem.B.dylib")
				&& if let Some(name) = &name {
					!key.contains(name)
				} else {
					true
				}
		});
	}

	// Create a library path for any additional candidate libraries that are found in NEEDED and are actual library files.
	let command_line_library_path = create_library_directory_for_command_line_libraries(
		&options.additional_library_candidate_paths,
		&needed_libraries,
	)
	.await?;

	// Capture the libraries and retain any containing artifact context returned by the server.
	let mut library_paths = command_line_library_path
		.into_iter()
		.chain(
			futures::future::try_join_all(
				options
					.library_paths
					.iter()
					.unique()
					.map(|path| checkin_library_path(path)),
			)
			.await?
			.into_iter()
			.flatten(),
		)
		.collect_vec();
	deduplicate_library_paths(&mut library_paths);

	// Search the glibc libraries beside the default glibc interpreter first when the library paths provide a different C library.
	if matches!(
		interpreter,
		InterpreterRequirement::Default(InterpreterFlavor::Gnu)
	) && let Some(path) = &options.interpreter_library_path
		&& let Some(directory) = interpreter_glibc_directory(path, &library_paths).await?
	{
		library_paths.insert(0, directory);
	}

	tracing::debug!(?library_paths, "Library paths");

	// Obtain the file artifact from the output path.
	let (output_file, original_metadata) = {
		// Preserve the native output metadata before check-in and wrapping.
		let output_path = std::fs::canonicalize(&options.output_path)
			.map_err(|error| tg::error!(source = error, "cannot canonicalize output path"))?;
		let original_metadata = std::fs::metadata(&output_path)
			.map_err(|error| tg::error!(source = error, "failed to read file metadata"))?;

		tracing::debug!(?output_path, "about to check in output file");
		let output = tg::checkin(tg::checkin::Arg {
			options: tg::checkin::Options {
				destructive: false,
				deterministic: true,
				ignore: false,
				source_dependencies: true,
				locked: false,
				lock: None,
				root: true,
				watch: Some(false),
				..tg::checkin::Options::default()
			},
			path: output_path,
			updates: vec![],
		})
		.await?;
		let output_file = tg::Artifact::with_id(output.artifact)
			.try_unwrap_file()
			.map_err(|error| tg::error!(source = error, "expected a file"))?;

		(output_file, original_metadata)
	};
	let output_file_id = output_file.id();
	tracing::debug!(?output_file_id, "checked in output file");

	let library_paths = if library_paths.is_empty() && files.is_empty() {
		None
	} else {
		let strategy = options.controls.library_path_strategy;
		tracing::trace!(
			?library_paths,
			?needed_libraries,
			?strategy,
			"pre-optimize library paths"
		);

		let library_paths = optimize_library_paths(
			&files,
			library_paths,
			&mut needed_libraries,
			options.controls.library_path_strategy,
			options.controls.max_depth,
			options.controls.disallow_missing,
		)
		.await?;

		tracing::trace!(
			?library_paths,
			?needed_libraries,
			?strategy,
			"post-optimize library paths"
		);

		Some(library_paths)
	};

	// Handle an executable or a library.
	let output_file = if is_executable {
		// Create the manifest.
		let output_artifact = output_file.clone().into();
		let mut manifest =
			create_manifest(output_artifact, options, interpreter, library_paths).await?;

		// If requested, embed the wrapper.
		let new_wrapper = if options.controls.embed {
			if let Some(entrypoint) = entrypoint {
				manifest.executable = common::manifest::Executable::Address(entrypoint);
			}
			manifest.embed(&output_file, inputs).await?
		} else {
			manifest.write(inputs).await?
		};

		// Write the manifest to a wrapper.
		let new_wrapper_id = new_wrapper.id();
		tracing::trace!(?new_wrapper_id);

		// Create a file with the new blob and references.
		Some(new_wrapper)
	} else if let Some(library_paths) = library_paths {
		// Mark the linker's search directories so runtime packaging can discard them while keeping dependencies declared by the library.
		let mut dependencies = output_file.dependencies().await?;
		dependencies.extend(inputs);
		for path in library_paths {
			let directory = path.resolve().await?;
			let reference = tg::Reference::with_object(directory.id().into());
			let object = directory.into();
			dependencies.entry(reference).or_insert_with(|| {
				let options = tg::referent::Options {
					name: Some("tgld-library-path".into()),
					..Default::default()
				};
				let referent = tg::Referent::new(Some(object), options);
				Some(tg::file::Dependency(referent))
			});
		}
		let output_file_contents = output_file.contents().await?;
		// NOTE - in practice, `output_file_executable` will virtually always be false in this branch, but we don't want to lose the information if the caller is doing something fancy.
		let output_file_executable = output_file.executable().await?;
		Some(
			tg::File::builder()
				.contents(output_file_contents)
				.executable(output_file_executable)
				.dependencies(dependencies)
				.build()
				.map_err(|error| tg::error!(!error, "failed to build output file"))?,
		)
	} else {
		None
	};

	if let Some(output_file) = output_file {
		tracing::trace!(output_file = ?output_file.id(), "storing...");
		if is_executable && !inline.is_empty() {
			inline.push(output_file.clone().into());
			tg::Value::Array(inline).store().await?;
		} else {
			output_file.store().await?;
		}
		tracing::trace!(output_file = ?output_file.id(), "stored");
		tokio::fs::remove_file(&options.output_path)
			.await
			.map_err(|error| tg::error!(!error, path = %&options.output_path.display(), "failed to remove the output file"))?;
		let cwd = std::env::current_dir()
			.map_err(|error| tg::error!(!error, "failed to get the current directory"))?;
		let output_path = cwd.join(&options.output_path);
		let output_file_id = output_file.id();
		tracing::debug!(?output_file_id, ?output_path, "checking out output file");
		let artifact = tg::Artifact::from(output_file);
		common::checkout_artifact_to_path(artifact, output_path.clone()).await?;

		// Restore the original permissions.
		std::fs::set_permissions(&output_path, original_metadata.permissions()).map_err(
			|error| tg::error!(!error, path = %output_path.display(), "failed to restore file permissions"),
		)?;

		// Restore the native modification time even when checkout reuses an epoch-dated store file.
		let modified = original_metadata
			.modified()
			.map_err(|error| tg::error!(!error, "failed to read the output modification time"))?;
		let times = std::fs::FileTimes::new().set_modified(modified);
		std::fs::set_times(&output_path, times)
			.map_err(|error| tg::error!(!error, path = %output_path.display(), "failed to restore the output modification time"))?;
		tracing::debug!(?output_path, "restored the original output metadata");
	}

	Ok(())
}

/// Collect the glibc libraries beside the interpreter when the library paths provide a different C library, because glibc's loader and libraries must come from the same build.
async fn interpreter_glibc_directory(
	interpreter_library_path: &str,
	library_paths: &[DirectoryWithSubpath],
) -> tg::Result<Option<DirectoryWithSubpath>> {
	// Find the C library that the library paths provide.
	let mut located = None;
	for library_path in library_paths {
		if let Some(libc) = try_get_library(library_path, LIBC).await? {
			located = Some((library_path, libc));
			break;
		}
	}
	let Some((located_directory, located_libc)) = located else {
		return Ok(None);
	};

	// Compare it with the C library beside the interpreter.
	let Some(interpreter_directory) = checkin_library_path(interpreter_library_path).await? else {
		return Ok(None);
	};
	let Some(interpreter_libc) = try_get_library(&interpreter_directory, LIBC).await? else {
		return Ok(None);
	};
	if located_libc.id() == interpreter_libc.id() {
		return Ok(None);
	}

	// Select the interpreter's copies of the glibc libraries that the other directory provides.
	let names = located_directory
		.resolve()
		.await?
		.entries()
		.await?
		.into_keys()
		.filter(|name| name.contains(".so"))
		.collect_vec();
	let mut libraries = BTreeMap::new();
	for name in names {
		let Some(library) = try_get_library(&interpreter_directory, &name).await? else {
			continue;
		};
		if defines_glibc_version(&library.bytes().await?) {
			libraries.insert(name, tg::Artifact::from(library));
		}
	}
	let directory = tg::Directory::with_entries(libraries);
	let directory = DirectoryWithSubpath {
		directory,
		subpath: None,
	};

	Ok(Some(directory))
}

async fn try_get_library(
	directory: &DirectoryWithSubpath,
	name: &str,
) -> tg::Result<Option<tg::File>> {
	let path = directory
		.subpath
		.as_deref()
		.unwrap_or(std::path::Path::new(""))
		.join(name);
	let artifact = directory.directory.try_get(path).await?;
	let file = artifact.and_then(|artifact| artifact.try_unwrap_file().ok());
	Ok(file)
}

/// Determine whether an ELF shared library defines a glibc symbol version.
fn defines_glibc_version(bytes: &[u8]) -> bool {
	let Ok(goblin::Object::Elf(elf)) = goblin::Object::parse(bytes) else {
		return false;
	};
	let Some(verdef) = &elf.verdef else {
		return false;
	};
	verdef.iter().any(|definition| {
		definition.iter().any(|auxiliary| {
			elf.dynstrtab
				.get_at(auxiliary.vda_name)
				.is_some_and(|name| name.starts_with("GLIBC_"))
		})
	})
}

fn deduplicate_library_paths(library_paths: &mut Vec<DirectoryWithSubpath>) {
	let mut seen = HashSet::<_, Hasher>::default();
	library_paths.retain(|path| seen.insert((path.directory.id(), path.subpath.clone())));
}

// Capture local libraries individually so unrelated build outputs are not included in the check-in.
async fn checkin_library_path(path: &str) -> tg::Result<Option<DirectoryWithSubpath>> {
	let path = match tokio::fs::canonicalize(path).await {
		Ok(path) if path.is_dir() => path,
		_ => return Ok(None),
	};
	let mut entries = tokio::fs::read_dir(path)
		.await
		.map_err(|error| tg::error!(!error, "failed to read the library directory"))?;
	let mut paths = Vec::new();
	while let Some(entry) = entries
		.next_entry()
		.await
		.map_err(|error| tg::error!(!error, "failed to read a library directory entry"))?
	{
		paths.push(entry.path());
	}
	paths.sort();
	let mut libraries = BTreeMap::new();
	let mut aliases = BTreeMap::new();
	for path in paths {
		// Ignore entries that disappear or are not shared libraries before selecting them for check-in.
		if !tokio::fs::metadata(&path)
			.await
			.is_ok_and(|metadata| metadata.is_file())
		{
			continue;
		}
		let Ok(AnalyzeOutputFileOutput {
			is_library: true,
			name,
			..
		}) = analyze_output_file(&path).await
		else {
			continue;
		};
		let Ok(mut output) = common::checkin_path(&path).await else {
			continue;
		};
		// A store file identifies its immutable containing directory without scanning the live directory. A directory is either entirely inside an artifact or entirely live, so returning here cannot discard a library captured by an earlier iteration.
		if let Some(directory) = library_directory_from_source(&output.source)? {
			return Ok(Some(directory));
		}
		if matches!(output.artifact, tg::artifact::Id::Symlink(_)) {
			let Ok(target) = tokio::fs::canonicalize(&path).await else {
				continue;
			};
			let Ok(target) = common::checkin_path(target).await else {
				continue;
			};
			output = target;
		}
		let file = tg::Artifact::with_id(output.artifact)
			.try_unwrap_file()
			.map_err(|_| tg::error!("expected a library file"))?;
		let filename = path
			.file_name()
			.and_then(|name| name.to_str())
			.ok_or_else(|| tg::error!("the library filename is not valid UTF-8"))?;
		libraries.insert(filename.to_owned(), tg::Artifact::from(file.clone()));
		if let Some(name) = name {
			aliases
				.entry(name)
				.or_insert_with(|| tg::Artifact::from(file));
		}
	}
	if libraries.is_empty() {
		return Ok(None);
	}
	// Keep the real filenames and supply missing SONAME or install-name aliases.
	for (name, file) in aliases {
		libraries.entry(name).or_insert(file);
	}
	let directory = tg::Directory::with_entries(libraries);
	Ok(Some(DirectoryWithSubpath {
		directory,
		subpath: None,
	}))
}

fn library_directory_from_source(
	source: &tg::checkin::Source,
) -> tg::Result<Option<DirectoryWithSubpath>> {
	let tg::checkin::Source::Store {
		id,
		path: Some(path),
	} = source
	else {
		return Ok(None);
	};
	let tg::artifact::Id::Directory(id) = id else {
		return Err(tg::error!("expected a containing library directory"));
	};
	let directory = tg::Directory::with_id(id.clone());
	let parent = path.parent().filter(|path| !path.is_empty());
	let subpath = parent.map(std::path::Path::to_owned);
	Ok(Some(DirectoryWithSubpath { directory, subpath }))
}

fn extract_filename(path: &(impl AsRef<str> + ToString + ?Sized)) -> String {
	std::path::Path::new(path.as_ref()).file_name().map_or_else(
		|| path.to_string(),
		|name| name.to_string_lossy().to_string(),
	)
}

/// Create a manifest.
#[allow(clippy::too_many_lines)]
async fn create_manifest(
	ld_output: tg::Artifact,
	options: &Options,
	interpreter: InterpreterRequirement,
	library_paths: Option<Vec<DirectoryWithSubpath>>,
) -> tg::Result<common::Manifest> {
	// Create the interpreter.
	let interpreter = {
		let config = match interpreter {
			InterpreterRequirement::Default(flavor) => {
				let path = options
					.interpreter_path
					.as_ref()
					.expect("TANGRAM_LINKER_INTERPRETER_PATH must be set.");

				Some((path.clone(), flavor))
			},
			InterpreterRequirement::Path(path) => {
				let interpreter_flavor = determine_interpreter_flavor(&path).await?;

				Some((path, interpreter_flavor))
			},
			InterpreterRequirement::None => None,
		};
		tracing::trace!(?config, "Interpreter configuration");

		// Keep the library directory handles and their subpaths.
		let library_paths = library_paths.map(|paths| {
			paths
				.into_iter()
				.map(|path| {
					if let Some(subpath) = path.subpath {
						common::template_from_artifact_and_subpath(path.directory.into(), subpath)
					} else {
						common::template_from_artifact(path.directory.into())
					}
				})
				.collect()
		});
		tracing::trace!(?library_paths, "Library paths");

		if let Some((path, interpreter_flavor)) = config {
			let preloads = if let Some(path) = &options.injection_path {
				Some(vec![common::template_from_path(path).await?])
			} else {
				None
			};
			let args = if let Some(value) = &options.interpreter_args {
				Some(
					common::interpreter_args(value, async |path| {
						common::template_from_path(path).await
					})
					.await?,
				)
			} else {
				None
			};

			match interpreter_flavor {
				InterpreterFlavor::Dyld => Some(common::manifest::Interpreter::DyLd(
					common::manifest::DyLdInterpreter {
						library_paths,
						preloads,
					},
				)),
				InterpreterFlavor::Gnu => {
					let path = common::template_from_path(&path).await?;
					Some(common::manifest::Interpreter::LdLinux(
						common::manifest::LdLinuxInterpreter {
							args,
							library_paths,
							path,
							preloads,
						},
					))
				},
				InterpreterFlavor::Musl => {
					let path = common::template_from_path(&path).await?;
					Some(common::manifest::Interpreter::LdMusl(
						common::manifest::LdMuslInterpreter {
							args,
							library_paths,
							path,
							preloads,
						},
					))
				},
			}
		} else {
			// There was no interpreter specified. We are likely a statically linked executable.
			None
		}
	};

	// Create the executable.
	let executable = common::manifest::Executable::Path(common::template_from_artifact(ld_output));

	// Create the env, with the gconv modules for a glibc interpreter, and the args.
	let env = options.controls.wrapper_env_value.clone();
	let env = match (&interpreter, &options.gconv_path) {
		(Some(common::manifest::Interpreter::LdLinux(_)), Some(path)) => {
			let gconv = common::template_from_path(path).await?;
			Some(env_with_gconv_path(env, gconv))
		},
		_ => env,
	};
	let args = options.controls.wrapper_arg_value.clone();

	// Create the manifest.
	let manifest = common::Manifest {
		interpreter,
		executable,
		env,
		args,
	};

	Ok(manifest)
}

/// Set `GCONV_PATH` to the gconv modules unless the env already sets it or unsets the whole environment, because the gconv path compiled into glibc names the store where glibc was built.
fn env_with_gconv_path(env: Option<tg::Mutation>, gconv: tg::Template) -> tg::Mutation {
	let value = tg::Value::Mutation(tg::Mutation::SetIfUnset {
		value: Box::new(tg::Value::Template(gconv)),
	});
	match env {
		None => {
			let map = BTreeMap::from([("GCONV_PATH".to_owned(), value)]);
			tg::Mutation::Set {
				value: Box::new(tg::Value::Map(map)),
			}
		},
		Some(tg::Mutation::Set {
			value: mut variables,
		}) => {
			if let tg::Value::Map(map) = variables.as_mut() {
				map.entry("GCONV_PATH".to_owned()).or_insert(value);
			}
			tg::Mutation::Set { value: variables }
		},
		Some(env) => env,
	}
}

struct AnalyzeOutputFileOutput {
	/// The entrypoint of the executable.
	entrypoint: Option<u64>,
	/// Does the output file need an interpreter? On macOS, This should always get `Some(None)`. On Linux, None indicates a statically-linked executable, `Some(None)` indicates a dynamically-linked executable with a default ldso path, and `Some(Some(symlink))` indicates the `PT_INTERP` field has been explicitly set to point at a non-standard path we need to retain.
	interpreter: InterpreterRequirement,
	/// Is the output file executable?
	is_executable: bool,
	/// Whether the output is a shared library or a loadable bundle.
	is_library: bool,
	/// The name of this library, if present. This is soname on Linux and name on macOS.
	name: Option<String>,
	/// Does the output file specify libraries required at runtime?
	needed_libraries: Vec<String>,
}

/// The possible interpreter requirements of an output file.
#[derive(Debug)]
enum InterpreterRequirement {
	/// There is no interpreter needed to execute this file.
	None,
	/// Use the system default interpreter to execute this file.
	Default(InterpreterFlavor),
	/// Use the interpreter at the given path to execute this file.
	Path(String),
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum LibraryPathStrategy {
	/// Do not manipulate library paths.
	None,
	/// Only retain paths containing needed libraries.
	#[default]
	Filter,
	/// Resolve any artifacts with subpaths to their innermost directory.
	Resolve,
	/// Create individual library paths for each library.
	Isolate,
	/// Combine library paths into a single directory.
	Combine,
}

impl std::str::FromStr for LibraryPathStrategy {
	type Err = tg::Error;

	fn from_str(s: &str) -> Result<Self, Self::Err> {
		match s.to_ascii_lowercase().as_str() {
			"none" => Ok(Self::None),
			"filter" => Ok(Self::Filter),
			"resolve" => Ok(Self::Resolve),
			"isolate" => Ok(Self::Isolate),
			"combine" => Ok(Self::Combine),
			_ => Err(tg::error!("invalid library path optimization strategy {s}")),
		}
	}
}

/// Separate names to look up from absolute paths to open within an input artifact.
fn collect_libraries<H: BuildHasher>(
	names: Vec<String>,
	needed: &mut HashMap<String, Option<DirectoryWithSubpath>, H>,
) -> tg::Result<Vec<(tg::object::Id, PathBuf)>> {
	let mut absolute = Vec::new();
	for name in names {
		let path = Path::new(&name);
		if path.is_absolute()
			&& let Some(root) = proxy::artifact_root(path)?
		{
			let component = root
				.file_name()
				.and_then(|name| name.to_str())
				.ok_or_else(|| tg::error!(%name, "invalid library root"))?;
			let id = component.parse::<tg::artifact::Id>()?;
			let subpath = path.strip_prefix(root).unwrap();
			absolute.push((id.into(), subpath.to_owned()));
		} else {
			needed.entry(name).or_insert(None);
		}
	}
	Ok(absolute)
}

/// Resolve the files through their owning command or library, never by ID alone.
async fn absolute_libraries(
	paths: &[(tg::object::Id, PathBuf)],
	dependencies: &common::manifest::Dependencies,
) -> tg::Result<Vec<tg::File>> {
	let mut files = Vec::new();
	for (id, path) in paths {
		let input = dependencies
			.get(&tg::Reference::with_object(id.clone()))
			.and_then(Option::as_ref)
			.and_then(|dependency| dependency.0.node.as_ref())
			.filter(|object| object.id() == *id)
			.ok_or_else(|| tg::error!(%id, "missing absolute library dependency"))?;
		let root = match input {
			tg::Object::Symlink(link) => link.resolve().await?,
			_ => tg::Artifact::try_from(input.clone())?,
		};
		let artifact = match root {
			tg::Artifact::Directory(directory) => directory.get(path).await?,
			_ if path.is_empty() => root,
			_ => return Err(tg::error!(%id, "invalid absolute library path")),
		};
		let file = artifact
			.try_unwrap_file()
			.map_err(|_| tg::error!(%id, "expected a library file"))?;
		files.push(file);
	}
	Ok(files)
}

/// Check in any files needed libraries and produce a directory with correct names, returning a [`DirectoryWithSubpath`].
async fn create_library_directory_for_command_line_libraries<H: BuildHasher>(
	library_candidate_paths: &[PathBuf],
	all_needed_libraries: &HashMap<String, Option<DirectoryWithSubpath>, H>,
) -> tg::Result<Option<DirectoryWithSubpath>> {
	let mut entries = BTreeMap::new();
	for library_candidate_path in library_candidate_paths {
		if let Ok(AnalyzeOutputFileOutput {
			name: Some(name), ..
		}) = analyze_output_file(library_candidate_path).await
		{
			// Ensure the file is actually an object. If not, skip it.
			if all_needed_libraries.contains_key(&name) {
				tracing::debug!(
					?library_candidate_path,
					"verifying command line library candidate"
				);

				let output = common::checkin_path(library_candidate_path).await?;
				let library_candidate_file = tg::Artifact::with_id(output.artifact)
					.try_unwrap_file()
					.map_err(|_| tg::error!("expected a library file"))?;

				// Add an entry to the directory.
				entries.insert(name, tg::Artifact::File(library_candidate_file));
			}
		}
	}

	let result = if entries.is_empty() {
		None
	} else {
		let directory = tg::Directory::with_entries(entries);
		Some(DirectoryWithSubpath {
			directory,
			subpath: None,
		})
	};
	Ok(result)
}

/// Determine whether the given argument should be considered a library candidate.
fn is_library_candidate(arg: &str) -> bool {
	let dylib_ext = if cfg!(target_os = "macos") {
		".dylib"
	} else if cfg!(target_os = "linux") {
		// Exclude interpreter paths.
		let is_ldso = arg.contains("ld-linux") || arg.contains("ld-musl");
		if is_ldso {
			return false;
		}
		".so"
	} else {
		unreachable!();
	};
	arg.contains(dylib_ext)
}

/// Produce the library paths for the output wrapper according to the given configuration.
async fn optimize_library_paths<H: BuildHasher + Default + Send + Sync>(
	absolute: &[tg::File],
	mut library_paths: Vec<DirectoryWithSubpath>,
	needed_libraries: &mut HashMap<String, Option<DirectoryWithSubpath>, H>,
	strategy: LibraryPathStrategy,
	max_depth: usize,
	disallow_missing: bool,
) -> tg::Result<Vec<DirectoryWithSubpath>> {
	if matches!(strategy, LibraryPathStrategy::None) {
		return Ok(library_paths);
	}

	// Find all the transitive needed libraries of the output file we can locate in the library path.
	if max_depth > 0 {
		for file in absolute {
			find_transitive_needed_libraries(
				Some(file),
				&mut library_paths,
				needed_libraries,
				max_depth,
				1,
			)
			.await?;
		}
	}
	find_transitive_needed_libraries(None, &mut library_paths, needed_libraries, max_depth, 0)
		.await?;
	tracing::debug!(?needed_libraries, "post-find");

	let filtered_library_paths = library_paths
		.into_iter()
		.filter(|path| {
			needed_libraries.values().flatten().any(|found| {
				path.directory.id() == found.directory.id() && path.subpath == found.subpath
			})
		})
		.collect();
	tracing::debug!(?filtered_library_paths, "post-filter");

	if matches!(strategy, LibraryPathStrategy::Filter) {
		return finalize_library_paths(disallow_missing, filtered_library_paths, needed_libraries)
			.await;
	}

	match strategy {
		LibraryPathStrategy::Resolve => {
			let resolved_library_paths = resolve_directories(&filtered_library_paths).await?;
			tracing::trace!(?resolved_library_paths, "post-resolve");
			return finalize_library_paths(
				disallow_missing,
				resolved_library_paths,
				needed_libraries,
			)
			.await;
		},
		LibraryPathStrategy::Isolate => {
			let isolated_library_paths = isolate_library_paths(needed_libraries).await?;
			tracing::trace!(?isolated_library_paths, "post-isolate");

			return finalize_library_paths(
				disallow_missing,
				isolated_library_paths,
				needed_libraries,
			)
			.await;
		},
		LibraryPathStrategy::Combine => {
			let combined_library_path = combine_library_paths(needed_libraries).await?;
			tracing::trace!(?combined_library_path, "post-combine");

			return finalize_library_paths(
				disallow_missing,
				combined_library_path,
				needed_libraries,
			)
			.await;
		},
		_ => {
			unreachable!("the none and filter cases have already been handled")
		},
	}
}

async fn isolate_library_paths<H: BuildHasher + Default>(
	needed_libraries: &HashMap<String, Option<DirectoryWithSubpath>, H>,
) -> tg::Result<Vec<DirectoryWithSubpath>> {
	let mut isolated_library_paths = Vec::new();
	for (name, dir_with_subpath) in located_libraries(needed_libraries) {
		let directory = dir_with_subpath.resolve().await?;
		let Ok(Some(artifact)) = directory.try_get(name).await else {
			continue;
		};
		let mut entries = BTreeMap::new();
		entries.insert(name.clone(), artifact);
		let directory = tg::Directory::with_entries(entries);
		isolated_library_paths.push(DirectoryWithSubpath {
			directory,
			subpath: None,
		});
	}

	Ok(isolated_library_paths)
}

async fn combine_library_paths<H: BuildHasher + Default>(
	needed_libraries: &HashMap<String, Option<DirectoryWithSubpath>, H>,
) -> tg::Result<Vec<DirectoryWithSubpath>> {
	let mut entries = BTreeMap::new();
	for (name, dir_with_subpath) in located_libraries(needed_libraries) {
		let directory = dir_with_subpath.resolve().await?;
		if let Ok(Some(artifact)) = directory.try_get(name).await {
			entries.insert(name.clone(), artifact);
		}
	}
	if entries.is_empty() {
		return Ok(Vec::new());
	}
	let directory = tg::Directory::with_entries(entries);
	Ok(vec![DirectoryWithSubpath {
		directory,
		subpath: None,
	}])
}

/// Produce the set of library paths to be written to the wrapper post-optimization.
async fn finalize_library_paths<H: BuildHasher + Default>(
	disallow_missing: bool,
	library_paths: Vec<DirectoryWithSubpath>,
	needed_libraries: &HashMap<String, Option<DirectoryWithSubpath>, H>,
) -> tg::Result<Vec<DirectoryWithSubpath>> {
	// Warn or error if any required libraries are not included in the set.
	verify_missing_libraries(disallow_missing, needed_libraries, &library_paths).await?;
	Ok(library_paths)
}

/// Given a list of needed library names and a set of selected paths, report which libraries are not accounted for.
async fn verify_missing_libraries<H: BuildHasher + Default>(
	disallow_missing: bool,
	needed_libraries: &HashMap<String, Option<DirectoryWithSubpath>, H>,
	library_paths: &[DirectoryWithSubpath],
) -> tg::Result<()> {
	let basename = |library_name: &str| -> tg::Result<String> {
		// A matching filename in a search directory cannot satisfy an absolute path.
		if Path::new(library_name).is_absolute() {
			return Ok(library_name.to_owned());
		}
		let res = std::path::Path::new(&library_name)
			.file_stem()
			.and_then(|s| s.to_str())
			.ok_or_else(|| tg::error!("could not determine basename for library {library_name}"))?;
		Ok(res.to_owned())
	};

	let futures = library_paths.iter().map(|library_path| async move {
		let directory = library_path.resolve().await?;
		Ok::<_, tg::Error>(directory.entries().await?.into_keys().collect_vec())
	});
	let entries = futures::future::try_join_all(futures).await?;

	let found_libraries: HashSet<String, H> = entries
		.iter()
		.flatten()
		.map(|name| basename(name))
		.collect::<tg::Result<_>>()?;
	let needed_library_names: HashSet<String, H> = needed_libraries
		.keys()
		.map(|lib| basename(lib))
		.collect::<tg::Result<_>>()?;
	tracing::debug!(
		?found_libraries,
		?needed_library_names,
		"comparing found libraries to needed libraries"
	);

	let missing_libs = needed_library_names
		.difference(&found_libraries)
		.collect_vec();
	if !missing_libs.is_empty() {
		if disallow_missing {
			return Err(tg::error!(
				?library_paths,
				?missing_libs,
				"could not find required libraries"
			));
		}
		tracing::warn!(
			?library_paths,
			"Could not find the following required libraries: {missing_libs:?}"
		);
	}
	Ok(())
}

/// Given a set of directories which may contain subpaths, return structs with the item resolved to the inner directory.
async fn resolve_directories(
	unresolved_paths: &[DirectoryWithSubpath],
) -> tg::Result<Vec<DirectoryWithSubpath>> {
	futures::future::try_join_all(unresolved_paths.iter().map(|dir_with_subpath| async {
		if dir_with_subpath.subpath.is_some() {
			let directory = dir_with_subpath.resolve().await?;
			Ok(DirectoryWithSubpath {
				directory,
				subpath: None,
			})
		} else {
			Ok(dir_with_subpath.clone())
		}
	}))
	.await
}

/// Recursively find all needed libraries for an executable.
async fn find_transitive_needed_libraries<H: BuildHasher + Default + Send + Sync>(
	file: Option<&tg::File>,
	library_paths: &mut Vec<DirectoryWithSubpath>,
	all_needed_libraries: &mut HashMap<String, Option<DirectoryWithSubpath>, H>,
	max_depth: usize,
	depth: usize,
) -> tg::Result<()> {
	if let Some(file) = file {
		let id = file.id();
		tracing::debug!(?id, "analyzing transitive dependency");
		let absolute = match analyze_executable(&file.bytes().await?) {
			Ok(mut output) => {
				if cfg!(target_os = "macos") {
					output
						.needed_libraries
						.retain(|name| name != "libSystem.B.dylib");
				}
				collect_libraries(output.needed_libraries, all_needed_libraries)?
			},
			Err(e) => {
				tracing::debug!(?e, ?id, "failed to analyze file as an object!");
				Vec::new()
			},
		};

		if depth == max_depth || (absolute.is_empty() && found_all_libraries(all_needed_libraries))
		{
			return Ok(());
		}

		// Only search recorded library directories, never the roots of absolute paths.
		let mut dependencies = file.dependencies().await?;
		let files = absolute_libraries(&absolute, &dependencies).await?;
		for (id, _) in absolute {
			dependencies.remove(&tg::Reference::with_object(id));
		}
		for dependency in dependencies.values().flatten() {
			let Some(tg::Object::Directory(directory)) = &dependency.0.node else {
				continue;
			};
			library_paths.push(DirectoryWithSubpath {
				directory: directory.clone(),
				subpath: None,
			});
		}
		deduplicate_library_paths(library_paths);
		for file in &files {
			Box::pin(find_transitive_needed_libraries(
				Some(file),
				library_paths,
				all_needed_libraries,
				max_depth,
				depth + 1,
			))
			.await?;
		}
	}
	if found_all_libraries(all_needed_libraries) || depth == max_depth {
		return Ok(());
	}

	// Recursive discovery can append more library paths.
	let mut index = 0;
	while let Some(dir_with_subpath) = library_paths.get(index).cloned() {
		index += 1;
		tracing::trace!(?dir_with_subpath, "Checking directory for libraries.");

		let names = all_needed_libraries
			.iter()
			.filter(|(_, located)| located.is_none())
			.map(|(name, _)| name.clone())
			.collect_vec();
		tracing::debug!(?names, "checking for libraries");
		for library_name in names {
			// A recursion earlier in this pass may already have located the library.
			if all_needed_libraries
				.get(&library_name)
				.unwrap_or(&None)
				.is_some()
			{
				continue;
			}
			let path = dir_with_subpath
				.subpath
				.as_deref()
				.unwrap_or(std::path::Path::new(""))
				.join(&library_name);
			// Discovery is best-effort; final verification applies disallow_missing.
			let Ok(Some(tg::Artifact::File(found_library))) =
				dir_with_subpath.directory.try_get(path).await
			else {
				continue;
			};
			let found_library_id = found_library.id();
			tracing::trace!(?found_library_id, ?library_name, "Found library file.");
			*all_needed_libraries
				.entry(library_name.clone())
				.or_insert(None) = Some(dir_with_subpath.clone());
			Box::pin(find_transitive_needed_libraries(
				Some(&found_library),
				library_paths,
				all_needed_libraries,
				max_depth,
				depth + 1,
			))
			.await?;
			if found_all_libraries(all_needed_libraries) {
				return Ok(());
			}
		}
	}

	Ok(())
}

fn located_libraries<H: BuildHasher>(
	needed_libraries: &HashMap<String, Option<DirectoryWithSubpath>, H>,
) -> impl Iterator<Item = (&String, &DirectoryWithSubpath)> {
	needed_libraries
		.iter()
		.filter_map(|(name, dir_with_subpath)| {
			dir_with_subpath
				.as_ref()
				.map(|dir_with_subpath| (name, dir_with_subpath))
		})
}

/// Determine if all needed libraries have been found.
#[tracing::instrument]
fn found_all_libraries<H: BuildHasher + Default>(
	all_needed_libraries: &HashMap<String, Option<DirectoryWithSubpath>, H>,
) -> bool {
	all_needed_libraries.is_empty() || all_needed_libraries.values().all(Option::is_some)
}

/// Analyze an output file.
async fn analyze_output_file(
	path: impl AsRef<std::path::Path>,
) -> tg::Result<AnalyzeOutputFileOutput> {
	let bytes = bytes_from_path(&path).await?;
	analyze_executable(&bytes).map_err(
		|error| tg::error!(!error, path = %path.as_ref().display(), "failed to analyze output file"),
	)
}

/// The supported flavors of interpreter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InterpreterFlavor {
	Dyld,
	Gnu,
	Musl,
}

/// Determine the flavor of the `ld-linux.so` executable at the given path, if it is one.
async fn determine_interpreter_flavor(
	path: impl AsRef<std::path::Path>,
) -> tg::Result<InterpreterFlavor> {
	let path = path.as_ref();
	let path = std::fs::canonicalize(path).map_err(|error| {
		tg::error!(
			source = error,
			"failed to canonicalize path {}",
			path.display()
		)
	})?;

	let bytes = bytes_from_path(path).await?;

	let object = goblin::Object::parse(&bytes)
		.map_err(|error| tg::error!(source = error, "failed to parse output file as an object"))?;
	if let goblin::Object::Elf(elf) = object {
		let flavor = if elf.soname.is_some() && elf.soname.unwrap().starts_with("ld-linux") {
			InterpreterFlavor::Gnu
		} else {
			InterpreterFlavor::Musl
		};
		Ok(flavor)
	} else {
		Err(tg::error!("unsupported object type, expected elf file"))
	}
}

/// Analyze an executable.
#[allow(clippy::too_many_lines)]
fn analyze_executable(bytes: &[u8]) -> tg::Result<AnalyzeOutputFileOutput> {
	// Parse the object and analyze it.
	let object = goblin::Object::parse(bytes)
		.map_err(|error| tg::error!(source = error, "failed to parse output file as an object"))?;
	let result = match object {
		// Handle an archive file.
		goblin::Object::Archive(_) => AnalyzeOutputFileOutput {
			entrypoint: None,
			interpreter: InterpreterRequirement::None,
			is_executable: false,
			is_library: false,
			name: None,
			needed_libraries: vec![],
		},

		// Handle an ELF file.
		goblin::Object::Elf(elf) => {
			// Read the elf's dynamic sections to determine if this is a PIE.
			let is_pie = elf.dynamic.is_some_and(|d| {
				d.info.flags_1 & goblin::elf::dynamic::DF_1_PIE == goblin::elf::dynamic::DF_1_PIE
			});

			// Read the ELF header to determine if it is an executable.
			let is_executable = !elf.is_lib || is_pie;
			let is_library = elf.is_lib && !is_pie;

			let name = elf.soname.map(std::string::ToString::to_string);

			let needed_libraries = elf
				.libraries
				.iter()
				.map(std::string::ToString::to_string)
				.collect_vec();

			let entrypoint = (elf.entry != 0).then_some(elf.entry);

			// Check whether or not the object requires an interpreter:
			// - If the object has an interpreter field.
			// - If the object is a PIE and has 1 or more NEEDS.
			let interpreter =
				if elf.interpreter.is_some() || (is_pie && !needed_libraries.is_empty()) {
					let interpreter = elf
						.interpreter
						.ok_or_else(|| tg::error!("missing interpreter in ELF"))?;
					if interpreter.starts_with("/lib") {
						if interpreter.contains("musl") {
							InterpreterRequirement::Default(InterpreterFlavor::Musl)
						} else {
							InterpreterRequirement::Default(InterpreterFlavor::Gnu)
						}
					} else {
						// If a path not in /lib is specified, then we need to retain it.
						InterpreterRequirement::Path(interpreter.to_owned())
					}
				} else {
					InterpreterRequirement::None
				};

			AnalyzeOutputFileOutput {
				entrypoint,
				interpreter,
				is_executable,
				is_library,
				name,
				needed_libraries,
			}
		},

		// Handle a Mach-O file.
		goblin::Object::Mach(mach) => match mach {
			goblin::mach::Mach::Binary(mach) => {
				let is_executable = mach.header.filetype == goblin::mach::header::MH_EXECUTE;
				let is_library = matches!(
					mach.header.filetype,
					goblin::mach::header::MH_DYLIB | goblin::mach::header::MH_BUNDLE
				);
				let name = mach.name.map(extract_filename);
				let needed_libraries = mach
					.libs
					.iter()
					.map(extract_filename)
					.filter(|file_name| name.as_ref().is_none_or(|n| n != file_name))
					.collect_vec();
				let entrypoint = mach.entry;
				AnalyzeOutputFileOutput {
					entrypoint: Some(entrypoint),
					interpreter: InterpreterRequirement::Default(InterpreterFlavor::Dyld),
					is_executable,
					is_library,
					name,
					needed_libraries,
				}
			},
			goblin::mach::Mach::Fat(mach) => {
				let (is_executable, is_library, name, needed_libraries) =
					mach.into_iter().filter_map(std::result::Result::ok).fold(
						(false, false, None, vec![]),
						|acc, arch| match arch {
							goblin::mach::SingleArch::Archive(_) => (true, acc.1, None, acc.3),
							goblin::mach::SingleArch::MachO(mach) => {
								let acc_executable = acc.0;
								let mut libs = acc.3;
								let executable = acc_executable
									|| (mach.header.filetype == goblin::mach::header::MH_EXECUTE);
								let library = acc.1
									|| matches!(
										mach.header.filetype,
										goblin::mach::header::MH_DYLIB
											| goblin::mach::header::MH_BUNDLE
									);
								let name = mach.name.map(extract_filename);
								libs.extend(mach.libs.iter().map(extract_filename).filter(
									|file_name| name.as_ref().is_none_or(|n| n != file_name),
								));
								(executable, library, name, libs)
							},
						},
					);
				AnalyzeOutputFileOutput {
					entrypoint: None,
					interpreter: InterpreterRequirement::Default(InterpreterFlavor::Dyld),
					is_executable,
					is_library,
					name,
					needed_libraries,
				}
			},
		},

		_ => return Err(tg::error!("unsupported object type")),
	};

	Ok(result)
}

/// Read the bytes from a file at the given path.
async fn bytes_from_path(path: impl AsRef<std::path::Path>) -> tg::Result<Vec<u8>> {
	let mut reader =
		tokio::io::BufReader::new(tokio::fs::File::open(&path).await.map_err(|error| {
			tg::error!(
				source = error,
				r#"failed to open the file at path "{}""#,
				path.as_ref().display()
			)
		})?);

	let mut bytes = Vec::new();
	reader
		.read_to_end(&mut bytes)
		.await
		.map_err(|error| tg::error!(source = error, "failed to read the output file"))?;

	Ok(bytes)
}

#[derive(Clone, Debug)]
pub struct DirectoryWithSubpath {
	directory: tg::Directory,
	subpath: Option<PathBuf>,
}

impl DirectoryWithSubpath {
	async fn resolve(&self) -> tg::Result<tg::Directory> {
		match &self.subpath {
			Some(subpath) => self
				.directory
				.get(subpath)
				.await?
				.try_unwrap_directory()
				.map_err(|_| tg::error!("expected a library directory")),
			None => Ok(self.directory.clone()),
		}
	}
}

#[cfg(test)]
mod tests {
	use {
		super::{
			AnalyzeOutputFileOutput, DirectoryWithSubpath, InterpreterRequirement,
			LibraryPathStrategy, analyze_output_file, deduplicate_library_paths,
			library_directory_from_source, optimize_library_paths, verify_missing_libraries,
		},
		tangram_client::prelude::*,
	};

	#[tokio::test]
	async fn absolute_library_dependencies_remain_unresolved() {
		tg::init().unwrap();
		let file = tg::File::with_contents("library");
		let directory =
			tg::Directory::with_entries([("libexample.so".to_owned(), file.clone().into())].into());
		for strategy in [
			LibraryPathStrategy::Filter,
			LibraryPathStrategy::Resolve,
			LibraryPathStrategy::Isolate,
			LibraryPathStrategy::Combine,
		] {
			for disallow_missing in [false, true] {
				let mut needed =
					std::collections::HashMap::from([("/external/libexample.so".to_owned(), None)]);
				let result = optimize_library_paths(
					&[],
					vec![DirectoryWithSubpath {
						directory: directory.clone(),
						subpath: None,
					}],
					&mut needed,
					strategy,
					16,
					disallow_missing,
				)
				.await;
				if disallow_missing {
					assert!(
						result
							.unwrap_err()
							.to_string()
							.contains("could not find required libraries")
					);
				} else {
					assert!(result.unwrap().is_empty());
				}
				assert!(needed["/external/libexample.so"].is_none());
			}
		}
	}

	#[tokio::test]
	async fn library_verification_checks_all_matching_names() {
		tg::init().unwrap();
		let file = tg::File::with_contents("library");
		let libraries = tg::Directory::with_entries(
			[
				("libleaf-real.so".to_owned(), file.into()),
				(
					"libleaf.so".to_owned(),
					tg::Symlink::with_path("libleaf-real.so".into()).into(),
				),
			]
			.into(),
		);
		let root = tg::Directory::with_entries([("lib".to_owned(), libraries.into())].into());
		let paths = [DirectoryWithSubpath {
			directory: root,
			subpath: Some("lib".into()),
		}];
		let mut needed = std::collections::HashMap::from([("libleaf.so".to_owned(), None)]);
		verify_missing_libraries(true, &needed, &paths)
			.await
			.unwrap();
		needed.insert("/external/libleaf.so".to_owned(), None);
		assert!(
			verify_missing_libraries(true, &needed, &paths)
				.await
				.is_err()
		);
		needed.remove("/external/libleaf.so");
		needed.insert("libmissing.so".to_owned(), None);
		assert!(
			verify_missing_libraries(true, &needed, &paths)
				.await
				.is_err()
		);
	}

	#[test]
	fn library_checkins_preserve_the_containing_directory() {
		let root = tg::directory::Id::new(b"containing directory");
		let source = tg::checkin::Source::Path {
			path: "/work/libexample.so".into(),
		};
		assert!(library_directory_from_source(&source).unwrap().is_none());
		let source = tg::checkin::Source::Store {
			id: tg::file::Id::new(b"library file").into(),
			path: None,
		};
		assert!(library_directory_from_source(&source).unwrap().is_none());
		for (path, expected) in [
			("lib/libexample.so", Some("lib".into())),
			("usr/lib/libexample.so", Some("usr/lib".into())),
			("libexample.so", None),
		] {
			let source = tg::checkin::Source::Store {
				id: root.clone().into(),
				path: Some(path.into()),
			};
			let directory = library_directory_from_source(&source).unwrap().unwrap();
			assert_eq!(directory.directory.id(), root);
			assert_eq!(directory.subpath, expected);
		}
	}

	#[test]
	fn library_paths_keep_the_first_handle_and_search_order() {
		let first = tg::Directory::with_entries(std::collections::BTreeMap::new());
		let duplicate = tg::Directory::with_id(first.id());
		let second = tg::Directory::with_id(tg::directory::Id::new(b"second"));

		let mut paths = vec![
			DirectoryWithSubpath {
				directory: first.clone(),
				subpath: Some("lib".into()),
			},
			DirectoryWithSubpath {
				directory: second.clone(),
				subpath: Some("lib".into()),
			},
			DirectoryWithSubpath {
				directory: duplicate,
				subpath: Some("lib".into()),
			},
			DirectoryWithSubpath {
				directory: first.clone(),
				subpath: Some("lib64".into()),
			},
			DirectoryWithSubpath {
				directory: first.clone(),
				subpath: None,
			},
			DirectoryWithSubpath {
				directory: first.clone(),
				subpath: None,
			},
		];
		deduplicate_library_paths(&mut paths);
		assert_eq!(
			paths
				.iter()
				.map(|path| (path.directory.id(), path.subpath.clone()))
				.collect::<Vec<_>>(),
			vec![
				(first.id(), Some("lib".into())),
				(second.id(), Some("lib".into())),
				(first.id(), Some("lib64".into())),
				(first.id(), None),
			],
		);
		assert!(paths[0].directory.state().object().is_some());
	}

	#[test]
	fn native_operands_and_delimiters() {
		use std::{ffi::OsString, os::unix::ffi::OsStringExt as _};
		for option in ["-o", "--output", "-L", "--library-path"] {
			for operand in [
				"--",
				"--tg-linker-passthrough=false",
				"--tg-linker-wrapper-args",
			] {
				let input = vec![
					OsString::from(option),
					operand.into(),
					"--tg-linker-passthrough".into(),
					"--".into(),
					"--tg-linker-passthrough=false".into(),
					OsString::from_vec(b"\xff".to_vec()),
				];
				let options = super::read_options_with_args(input.clone().into_iter(), |key| {
					(key == "TANGRAM_LINKER_COMMAND_PATH").then(|| "ld".into())
				})
				.unwrap();
				assert!(options.controls.passthrough);
				assert_eq!(options.command_args, [&input[..2], &input[3..]].concat());
			}
		}
	}

	#[tokio::test]
	async fn read_output_files() {
		let temp = tempfile::tempdir().unwrap();
		let source = temp.path().join("main.c");
		let executable = temp.path().join("a.out");
		std::fs::write(&source, "int main() { return 0; }").unwrap();
		let compile = |flags: &[&str]| {
			let output = std::process::Command::new("cc")
				.arg(&source)
				.args(flags)
				.arg("-o")
				.arg(&executable)
				.output()
				.expect("failed to run cc");
			assert!(
				output.status.success(),
				"cc {flags:?} failed ({}):\n{}",
				output.status,
				String::from_utf8_lossy(&output.stderr)
			);
		};

		// Test analyzing a shared library.
		compile(&["-shared"]);
		let AnalyzeOutputFileOutput {
			is_executable,
			is_library,
			name,
			..
		} = analyze_output_file(&executable).await.unwrap();
		assert!(is_library);
		assert!(
			!is_executable,
			"Dynamically linked library was detected as an executable."
		);
		// A library is still a library without a SONAME, so the name cannot stand in for the classification.
		assert_eq!(name.is_none(), cfg!(target_os = "linux"));

		// A relocatable object must not be captured as a runtime library.
		compile(&["-c"]);
		assert!(!analyze_output_file(&executable).await.unwrap().is_library);
		#[cfg(target_os = "macos")]
		{
			// A loadable bundle can be a runtime dependency without an install name.
			compile(&["-bundle"]);
			let output = analyze_output_file(&executable).await.unwrap();
			assert!(output.is_library);
			assert!(output.name.is_none());
		}

		// Test analyzing a dynamic executable with an interpreter.
		compile(&[]);
		let AnalyzeOutputFileOutput {
			is_executable,
			interpreter,
			..
		} = analyze_output_file(&executable).await.unwrap();
		assert!(
			is_executable,
			"Dynamically linked executable was detected as a library."
		);
		assert!(
			!matches!(interpreter, InterpreterRequirement::None),
			"Dynamically linked executables need an interpreter."
		);

		// Test analyzing a statically linked executable.
		#[cfg(target_os = "linux")]
		{
			compile(&["-static", "-static-libgcc"]);
			let AnalyzeOutputFileOutput {
				is_executable,
				interpreter,
				..
			} = analyze_output_file(&executable).await.unwrap();
			assert!(
				is_executable,
				"Statically linked executable was detected as a library."
			);
			assert!(
				matches!(interpreter, InterpreterRequirement::None),
				"Statically linked executables do not need an interpreter."
			);
		}

		// Test analyzing a dynamically linked PIE executable.
		compile(&["-pie"]);
		let AnalyzeOutputFileOutput {
			is_executable,
			interpreter,
			..
		} = analyze_output_file(&executable).await.unwrap();
		assert!(is_executable, "PIE was detected as a library.");
		assert!(
			!matches!(interpreter, InterpreterRequirement::None),
			"PIEs need an interpreter."
		);

		// Test analyzing a static-pie linked executable.
		#[cfg(target_os = "linux")]
		{
			compile(&["-static-pie", "-static-libgcc"]);
			let AnalyzeOutputFileOutput {
				is_executable,
				interpreter,
				..
			} = analyze_output_file(&executable).await.unwrap();
			assert!(
				is_executable,
				"Static-pie linked executable was detected as a library."
			);
			assert!(
				matches!(interpreter, InterpreterRequirement::None),
				"Static-PIE linked executables do not need an interpreter."
			);
		}
	}
}
