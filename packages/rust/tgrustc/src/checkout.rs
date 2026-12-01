use {
	crate::outer::SANDBOX_STORE_DIR,
	std::{
		fs,
		os::unix::fs::PermissionsExt as _,
		path::{Component, Path, PathBuf},
	},
	tangram_client::prelude::*,
};

#[cfg(test)]
mod tests;

// Materialize the entries of a cached output in a directory, and return the path of the store for this process.
pub async fn entries(
	directory: &tg::Directory,
	target: &Path,
	replace: bool,
) -> tg::Result<PathBuf> {
	// Copy the outputs only when Cargo runs on the host, where another user can run the server.
	if std::env::var_os("TGRUSTC_COPY_OUTPUTS").is_some() {
		return copy_entries(directory, target, replace).await;
	}
	check_out_entries(directory, target, replace).await?;

	Ok(PathBuf::from(SANDBOX_STORE_DIR))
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

async fn copy_entries(
	directory: &tg::Directory,
	target: &Path,
	replace: bool,
) -> tg::Result<PathBuf> {
	// Materialize the cached output and its dependencies without changing Cargo's files.
	let arg = tg::checkout::Arg {
		dependencies: true,
		extension: None,
		force: false,
		lock: None,
		nodes: vec![directory.to_referent().map(Into::into)],
		path: None,
	};
	let paths = tg::checkout(arg).await?;
	let source = paths
		.into_iter()
		.next()
		.ok_or_else(|| tg::error!("expected a checkout path"))?;
	let store = source
		.ancestors()
		.find_map(|path| {
			path.file_name()?
				.to_str()?
				.parse::<tg::artifact::Id>()
				.ok()?;
			path.parent().map(Path::to_owned)
		})
		.ok_or_else(|| tg::error!("expected an artifact in the checkout path"))?;

	// Copy the outputs as the invoking user while retaining their dependency metadata.
	let target = target.to_owned();
	let output = tokio::task::spawn_blocking(move || {
		install(&source, &target, &store, replace)?;
		Ok::<_, tg::Error>(store)
	})
	.await
	.map_err(|error| tg::error!(!error, "the output copy task panicked"))??;

	Ok(output)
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
		let metadata = target.join(".tangram");
		fs::create_dir_all(&metadata).map_err(|error| {
			tg::error!(!error, "failed to create the output metadata directory")
		})?;
		link(store, &metadata.join("store"))?;
	}

	Ok(())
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

	// Replace each file atomically without modifying a cached inode or another compilation's output. Clone the file where the filesystem supports it and copy it otherwise, and remove a partial copy, but not a file that another process created at the temporary path.
	let temporary = tempfile::Builder::new()
		.make_in(parent(target)?, |temporary| {
			reflink_copy::reflink_or_copy(source, temporary).inspect_err(|error| {
				if error.kind() != std::io::ErrorKind::AlreadyExists {
					let _ = fs::remove_file(temporary);
				}
			})
		})
		.map_err(|error| tg::error!(!error, "failed to copy the output file"))?
		.into_temp_path();

	// Make the file writable.
	let file = fs::File::open(&temporary)
		.map_err(|error| tg::error!(!error, "failed to open the output temporary file"))?;
	let permissions = fs::Permissions::from_mode(metadata.permissions().mode() | 0o200);
	file.set_permissions(permissions)
		.map_err(|error| tg::error!(!error, "failed to make the output file writable"))?;

	// Write the dependency metadata, because only a clone or a copy on macOS carries the file's xattrs.
	#[cfg(not(target_os = "macos"))]
	{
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
		tg::file::xattrs::write(&temporary, arg, tg::file::xattrs::Options::default())?;
	}

	// Give the file the current modification time, because Cargo compares the modification times of its outputs, and a clone or a copy keeps the cached file's on macOS.
	file.set_modified(std::time::SystemTime::now())
		.map_err(|error| tg::error!(!error, "failed to set the output file modification time"))?;
	drop(file);

	// Install the file.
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
