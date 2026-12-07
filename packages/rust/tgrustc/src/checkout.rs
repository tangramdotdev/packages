use {
	std::{
		fs,
		os::unix::fs::PermissionsExt as _,
		path::{Component, Path, PathBuf},
	},
	tangram_client::prelude::*,
};

#[cfg(test)]
mod tests;

// Materialize the entries of a cached output in Cargo's directory, and return the path of the store in which this process sees the artifacts that the output names.
pub async fn entries(
	directory: &tg::Directory,
	target: &Path,
	replace: bool,
) -> tg::Result<PathBuf> {
	// Copy the outputs only when Cargo runs on the host, where another user can run the server.
	if std::env::var_os("TGRUSTC_COPY_OUTPUTS").is_some() {
		let store = copy_entries(directory, target, replace).await?;
		return Ok(store);
	}

	// Check out the outputs in Cargo's sandbox, whose store holds the executable of this process.
	let store = executable_store()?;
	check_out_entries(directory, target, replace).await?;

	Ok(store)
}

// Get the path of the store that contains the executable of this process.
pub(crate) fn executable_store() -> tg::Result<PathBuf> {
	let executable = std::env::current_exe()
		.map_err(|error| tg::error!(!error, "failed to get the path of the executable"))?;
	let store = store(&executable).ok_or_else(
		|| tg::error!(path = %executable.display(), "expected the executable to be in the store"),
	)?;
	Ok(store.to_owned())
}

// Get the path of the store that contains the artifact at the start of a path, which the server names by its ID.
pub(crate) fn store(path: &Path) -> Option<&Path> {
	path.ancestors().find_map(|path| {
		path.file_name()?
			.to_str()?
			.parse::<tg::artifact::Id>()
			.ok()?;
		path.parent()
	})
}

// Check out the entries of a cached output to a directory through the server.
async fn check_out_entries(
	directory: &tg::Directory,
	target: &Path,
	replace: bool,
) -> tg::Result<()> {
	let entries: Vec<(tg::Artifact, PathBuf)> = if replace {
		vec![(directory.clone().into(), target.to_owned())]
	} else {
		fs::create_dir_all(target)
			.map_err(|error| tg::error!(!error, "failed to create the output directory"))?;
		directory
			.entries()
			.await?
			.into_iter()
			.map(|(name, artifact)| (artifact, target.join(name)))
			.collect()
	};
	let mut set = tokio::task::JoinSet::new();
	for (artifact, path) in entries {
		set.spawn(async move {
			let arg = tg::checkout::Arg {
				dependencies: replace,
				extension: None,
				force: true,
				lock: None,
				nodes: vec![artifact.to_referent().map(Into::into)],
				path: Some(path),
			};
			tg::checkout(arg).await
		});
	}
	while let Some(result) = set.join_next().await {
		result.map_err(|error| tg::error!(!error, "the checkout task panicked"))??;
	}

	Ok(())
}

// Copy the entries of a cached output to a directory, and return the path of the store that holds the cached output.
async fn copy_entries(
	directory: &tg::Directory,
	target: &Path,
	replace: bool,
) -> tg::Result<PathBuf> {
	// Materialize the cached output and its dependencies without changing Cargo's files.
	let source = in_store(&directory.clone().into()).await?;
	let store = store(&source)
		.ok_or_else(|| tg::error!("expected an artifact in the checkout path"))?
		.to_owned();

	// Copy the outputs as the invoking user while retaining their dependency metadata.
	let target = target.to_owned();
	let store = tokio::task::spawn_blocking(move || {
		install(&source, &target, &store, replace)?;
		Ok::<_, tg::Error>(store)
	})
	.await
	.map_err(|error| tg::error!(!error, "the output copy task panicked"))??;

	Ok(store)
}

// Check out an artifact at its path in the caller's store.
async fn in_store(artifact: &tg::Artifact) -> tg::Result<PathBuf> {
	let arg = tg::checkout::Arg {
		dependencies: true,
		extension: None,
		force: false,
		lock: None,
		nodes: vec![artifact.to_referent().map(Into::into)],
		path: None,
	};
	tg::checkout(arg)
		.await?
		.pop()
		.ok_or_else(|| tg::error!("expected a checkout path"))
}

// Copy a cached output to a directory, and replace the directory if it is an `OUT_DIR`.
fn install(source: &Path, target: &Path, store: &Path, replace: bool) -> tg::Result<()> {
	if replace {
		fs::remove_dir_all(target)
			.map_err(|error| tg::error!(!error, "failed to remove the old output directory"))?;
	}
	copy(source, target, source, store)?;

	// Link the store beside the outputs of a compilation, so that an executable that runs from this directory finds a store at a custom path. Do not link it in an `OUT_DIR`, because a checkin of a directory also reads every entry of the store that the directory links.
	if !replace {
		link_store(store, target)?;

		// Link the store at the root of Cargo's target directory too, because Cargo copies an executable from the compilation's output directory to a directory such as `target/debug`, whose ancestors the executable searches for a store. Link it in the profile directory if the root is not known, which is the case in a target directory that existed before Cargo used it, where Cargo writes no `CACHEDIR.TAG`.
		if let Some(directory) = target_root(target).or_else(|| profile_directory(target)) {
			link_store(store, directory)?;
		}
	}

	Ok(())
}

// Link a store at `.tangram/store` in a directory, unless the directory already links it.
fn link_store(store: &Path, directory: &Path) -> tg::Result<()> {
	let metadata = directory.join(".tangram");
	let path = metadata.join("store");
	if fs::read_link(&path).is_ok_and(|existing| existing == store) {
		return Ok(());
	}
	fs::create_dir_all(&metadata)
		.map_err(|error| tg::error!(!error, "failed to create the output metadata directory"))?;
	link(store, &path)
}

// Find the root of the Cargo target directory that contains a compilation's output directory, which is the nearest ancestor that holds Cargo's `CACHEDIR.TAG`.
fn target_root(output: &Path) -> Option<&Path> {
	output
		.ancestors()
		.skip(1)
		.find(|path| path.join("CACHEDIR.TAG").is_file())
}

// Find the profile directory that contains a compilation's output directory, such as `target/debug`, which is `<profile>/build/<package>/<hash>/out`. Cargo copies executables to the profile directory and to directories in it.
fn profile_directory(output: &Path) -> Option<&Path> {
	let build = output.ancestors().nth(3)?;
	if build.file_name()? != "build" {
		return None;
	}
	build.parent()
}

fn copy(source: &Path, target: &Path, root: &Path, store: &Path) -> tg::Result<()> {
	let metadata = fs::symlink_metadata(source)
		.map_err(|error| tg::error!(!error, "failed to read the output metadata"))?;
	if metadata.is_dir() {
		if target.is_symlink() {
			fs::remove_file(target)
				.map_err(|error| tg::error!(!error, "failed to remove the old output symlink"))?;
		}
		fs::create_dir_all(target)
			.map_err(|error| tg::error!(!error, "failed to create the output directory"))?;
		let entries = fs::read_dir(source)
			.map_err(|error| tg::error!(!error, "failed to read the output directory"))?;
		for entry in entries {
			let entry =
				entry.map_err(|error| tg::error!(!error, "failed to read an output entry"))?;
			copy(&entry.path(), &target.join(entry.file_name()), root, store)?;
		}
		if let Some(token) = tg::file::xattrs::read_token(source)? {
			tg::file::xattrs::write_token(target, &token)?;
		}
		return Ok(());
	}

	// Preserve relative links within the output and anchor links to other cached artifacts in the store.
	if metadata.is_symlink() {
		let path = fs::read_link(source)
			.map_err(|error| tg::error!(!error, "failed to read the output symlink"))?;
		let path = symlink_target(source, &path, root, store);
		link(&path, target)?;
		#[cfg(target_os = "macos")]
		if let Some(token) = tg::file::xattrs::read_token(source)? {
			tg::file::xattrs::write_token(target, &token)?;
		}
		return Ok(());
	}

	// Replace each file atomically without modifying a cached inode or another compilation's output. Copy only the contents, because Cargo compares the modification times of its outputs, and `fs::copy` preserves the cached file's on macOS.
	let mut temporary = tempfile::NamedTempFile::new_in(parent(target)?)
		.map_err(|error| tg::error!(!error, "failed to create the output temporary file"))?;
	fs::File::open(source)
		.and_then(|mut source| std::io::copy(&mut source, temporary.as_file_mut()))
		.map_err(|error| tg::error!(!error, "failed to copy the output file"))?;
	let permissions = fs::Permissions::from_mode(metadata.permissions().mode() | 0o200);
	fs::set_permissions(temporary.path(), permissions)
		.map_err(|error| tg::error!(!error, "failed to make the output file writable"))?;
	let attributes = tg::file::xattrs::read(source)?;
	let module = tg::file::xattrs::read_module(source)?.map(|module| module.to_string());
	let required = [tg::file::xattrs::Required::Module(
		module.as_deref().map(str::as_bytes),
	)];
	let arg = tg::file::xattrs::Arg {
		dependencies: attributes.dependencies.as_deref(),
		required: &required,
		token: attributes.token.as_ref(),
	};
	tg::file::xattrs::write(temporary.path(), arg, tg::file::xattrs::Options::default())?;
	temporary
		.persist(target)
		.map_err(|error| tg::error!(!error, "failed to install the output file"))?;

	Ok(())
}

fn symlink_target(source: &Path, path: &Path, root: &Path, store: &Path) -> PathBuf {
	let mut resolved = PathBuf::new();
	for component in source.parent().unwrap().join(path).components() {
		match component {
			Component::CurDir => {},
			Component::ParentDir => {
				resolved.pop();
			},
			component => resolved.push(component.as_os_str()),
		}
	}
	if resolved.starts_with(store) && !resolved.starts_with(root) {
		return resolved;
	}

	path.to_owned()
}

fn link(path: &Path, target: &Path) -> tg::Result<()> {
	tempfile::Builder::new()
		.make_in(parent(target)?, |temporary| {
			std::os::unix::fs::symlink(path, temporary)
		})
		.map_err(|error| tg::error!(!error, "failed to create the output symlink"))?
		.into_temp_path()
		.persist(target)
		.map_err(|error| tg::error!(!error, "failed to install the output symlink"))?;

	Ok(())
}

fn parent(target: &Path) -> tg::Result<&Path> {
	target
		.parent()
		.ok_or_else(|| tg::error!("expected an output parent"))
}
