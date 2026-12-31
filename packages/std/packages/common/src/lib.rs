use std::path::{Path, PathBuf};
use tangram_client::prelude::*;

pub use proxy::interpreter_args;

pub mod manifest;
pub use manifest::Manifest;

#[cfg(feature = "tracing")]
pub mod tracing;

pub mod error;
pub mod linker;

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
	let nodes = artifacts.iter().map(proxy::checkout_node).collect();
	let arg = tg::checkout::Arg {
		dependencies: true,
		extension: None,
		force: false,
		lock: None,
		nodes,
		path: None,
	};
	tg::checkout(arg).await
}

/// Check out a single artifact into the store, returning its path.
pub async fn checkout_artifact(artifact: tg::Artifact) -> tg::Result<PathBuf> {
	let mut paths = checkout_artifacts(vec![artifact]).await?;
	if paths.len() != 1 {
		return Err(tg::error!("expected exactly one checkout path"));
	}
	Ok(paths.pop().unwrap())
}

/// Check out an artifact to the given path, overwriting the destination and returning the artifact's path in the store.
pub async fn checkout_artifact_to_path(
	artifact: tg::Artifact,
	path: PathBuf,
) -> tg::Result<PathBuf> {
	let store_path = checkout_artifact(artifact.clone()).await?;
	let arg = tg::checkout::Arg {
		dependencies: false,
		extension: None,
		force: true,
		lock: Some(tg::checkout::Lock::Attr),
		nodes: vec![proxy::checkout_node(&artifact)],
		path: Some(path),
	};
	tg::checkout(arg).await?;
	Ok(store_path)
}

/// A generated file must be a new local checkin. Store paths can just echo an ID.
pub async fn checkin_generated_file(arg: tg::checkin::Arg) -> tg::Result<tg::File> {
	let output = tg::checkin(arg).await?;
	if !matches!(output.source, tg::checkin::Source::Path { .. }) {
		return Err(tg::error!("expected a locally generated file"));
	}
	tg::Artifact::with_id(output.artifact)
		.try_unwrap_file()
		.map_err(|_| tg::error!("expected a file"))
}

/// Check in a path and preserve the source of the artifact.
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
	Ok(proxy::template_from_checkin(output))
}
