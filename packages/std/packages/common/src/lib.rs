use std::{
	os::unix::fs::MetadataExt as _,
	path::{Path, PathBuf},
};
use tangram_client::prelude::*;

pub use proxy::{artifact_path, interpreter_args};

pub mod manifest;
pub use manifest::Manifest;

#[cfg(feature = "tracing")]
pub mod tracing;

pub mod error;

pub mod rewrite;

/// Get a template with a single artifact component.
#[must_use]
pub fn template_from_artifact(artifact: tg::Artifact) -> tg::Template {
	tg::Template::from(tg::template::Component::from(artifact))
}

/// Get a template with a single artifact component and single subpath.
#[must_use]
pub fn template_from_artifact_and_subpath(
	artifact: tg::Artifact,
	subpath: impl AsRef<std::path::Path>,
) -> tg::Template {
	let subpath = subpath.as_ref().display().to_string();
	tg::Template::from(vec![
		tg::template::Component::from(artifact),
		tg::template::Component::from(format!("/{subpath}")),
	])
}

/// Check out the given artifacts into the store, returning their paths.
pub async fn checkout_artifacts(artifacts: Vec<tg::Artifact>) -> tg::Result<Vec<PathBuf>> {
	for artifact in &artifacts {
		artifact.store().await?;
	}
	let nodes = artifacts
		.into_iter()
		.map(|artifact| artifact.to_referent().map(Into::into))
		.collect();
	tg::checkout(tg::checkout::Arg {
		dependencies: true,
		extension: None,
		force: false,
		lock: None,
		nodes,
		path: None,
	})
	.await
}

/// Check out a single artifact into the store, returning its path.
pub async fn checkout_artifact(artifact: tg::Artifact) -> tg::Result<PathBuf> {
	let mut paths = checkout_artifacts(vec![artifact]).await?;
	if paths.len() != 1 {
		return Err(tg::error!("expected exactly one checkout path"));
	}
	Ok(paths.pop().unwrap())
}

/// Check out a single artifact to the given path, overwriting whatever is already there.
pub async fn checkout_artifact_to_path(artifact: tg::Artifact, path: PathBuf) -> tg::Result<()> {
	// Materialize dependencies in the store so the output can run immediately.
	checkout_artifact(artifact.clone()).await?;
	tg::checkout(tg::checkout::Arg {
		dependencies: false,
		extension: None,
		force: true,
		lock: Some(tg::checkout::Lock::Attr),
		nodes: vec![artifact.to_referent().map(Into::into)],
		path: Some(path.clone()),
	})
	.await?;

	// Give a file that the server created as another user to the user of this process, who can then change its permissions and times.
	let user = rustix::process::geteuid().as_raw();
	tokio::task::spawn_blocking(move || own(&path, user))
		.await
		.map_err(|error| tg::error!(!error, "the output copy task panicked"))??;

	Ok(())
}

/// Replace a file that another user owns with a copy that this process creates, which keeps the contents, the permissions, and the checkout metadata of the file. Leave a file that the user owns, a directory, or a symlink as it is.
fn own(path: &Path, user: u32) -> tg::Result<()> {
	let metadata = std::fs::symlink_metadata(path).map_err(
		|error| tg::error!(!error, path = %path.display(), "failed to read the output metadata"),
	)?;
	if !metadata.is_file() || metadata.uid() == user {
		return Ok(());
	}

	// Copy the contents and the permissions to a temporary file beside the output.
	let parent = path
		.parent()
		.ok_or_else(|| tg::error!("expected an output parent"))?;
	let mut temporary = tempfile::NamedTempFile::new_in(parent)
		.map_err(|error| tg::error!(!error, "failed to create the output temporary file"))?;
	std::fs::File::open(path)
		.and_then(|mut source| std::io::copy(&mut source, temporary.as_file_mut()))
		.map_err(|error| tg::error!(!error, "failed to copy the output file"))?;
	std::fs::set_permissions(temporary.path(), metadata.permissions())
		.map_err(|error| tg::error!(!error, "failed to set the output permissions"))?;

	// Copy the checkout metadata.
	let attributes = tg::file::xattrs::read(path)?;
	let lock = tg::file::xattrs::read_lock(path)?;
	let module = tg::file::xattrs::read_module(path)?.map(|module| module.to_string());
	let required = [
		tg::file::xattrs::Required::Lock(lock.as_deref()),
		tg::file::xattrs::Required::Module(module.as_deref().map(str::as_bytes)),
	];
	let arg = tg::file::xattrs::Arg {
		dependencies: attributes.dependencies.as_deref(),
		required: &required,
		token: attributes.token.as_ref(),
	};
	tg::file::xattrs::write(temporary.path(), arg, tg::file::xattrs::Options::default())?;

	// Replace the output with the copy.
	temporary
		.persist(path)
		.map_err(|error| tg::error!(!error, "failed to install the output file"))?;

	Ok(())
}

/// Check in a path with its authorization and containing root/subpath context.
/// Keep the output referent until its context has been consumed; artifact handles retain only tokens and location.
pub async fn checkin_path(path: impl AsRef<Path>) -> tg::Result<tg::checkin::Output> {
	tg::checkin(tg::checkin::Arg {
		options: tg::checkin::Options {
			destructive: false,
			deterministic: true,
			ignore: false,
			lock: None,
			locked: true,
			root: true,
			watch: Some(false),
			..Default::default()
		},
		path: std::path::absolute(path)
			.map_err(|error| tg::error!(!error, "invalid checkin path"))?,
		updates: Vec::new(),
	})
	.await
}

pub async fn template_from_path(path: impl AsRef<Path>) -> tg::Result<tg::Template> {
	let output = checkin_path(path).await?;
	proxy::template_from_referent(&output.artifact)
}

#[cfg(test)]
mod tests {
	use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};

	#[test]
	fn own_replaces_a_file_of_another_user() {
		let directory = tempfile::tempdir().unwrap();
		let path = directory.path().join("output");
		std::fs::write(&path, b"contents").unwrap();
		std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
		let lock = tangram_client::file::xattrs::write_lock(&path, b"lock").is_ok();
		let before = std::fs::metadata(&path).unwrap();

		// A file of the user stays in place.
		super::own(&path, before.uid()).unwrap();
		assert_eq!(std::fs::metadata(&path).unwrap().ino(), before.ino());

		// A file of another user is replaced with a copy.
		super::own(&path, before.uid() + 1).unwrap();
		let after = std::fs::metadata(&path).unwrap();
		assert_ne!(after.ino(), before.ino());
		assert_eq!(after.permissions().mode() & 0o777, 0o755);
		assert_eq!(std::fs::read(&path).unwrap(), b"contents");
		if lock {
			let value = tangram_client::file::xattrs::read_lock(&path).unwrap();
			assert_eq!(value.as_deref(), Some(b"lock".as_slice()));
		}
	}
}
