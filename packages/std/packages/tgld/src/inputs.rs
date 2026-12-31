//! A rendered store path selects an input. Checkin alone can echo the path's ID.
use {
	super::DirectoryWithSubpath,
	std::{
		collections::BTreeMap,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
	tokio::sync::OnceCell,
};

/// Recognize the exact same store roots as the argument rewriter.
pub(super) fn artifact_path(path: &Path) -> tg::Result<Option<(tg::artifact::Id, &Path)>> {
	if !path.is_absolute() {
		return Ok(None);
	}
	let Some(root) = proxy::artifact_root(path)? else {
		return Ok(None);
	};
	let component = root
		.file_name()
		.and_then(|name| name.to_str())
		.ok_or_else(|| tg::error!("invalid library root"))?;
	Ok(Some((component.parse()?, path.strip_prefix(root).unwrap())))
}

pub(super) struct Inputs {
	sdk: Vec<tg::Artifact>,
	command: OnceCell<BTreeMap<tg::artifact::Id, tg::Artifact>>,
}

/// Keep the supplied directory for search paths and manifest templates.
pub(super) struct ResolvedPath {
	pub artifact: tg::Artifact,
	directory: Option<(tg::Directory, PathBuf)>,
}

impl Inputs {
	pub async fn load() -> tg::Result<Self> {
		// The SDK attaches its inputs to the running native executable. Use the
		// OS-provided path here, never argv[0] or a linker option.
		let executable =
			std::env::current_exe().map_err(|error| tg::error!(!error, "failed to locate tgld"))?;
		let referent = tg::Reference::with_path(executable).resolve().await?;
		let tg::graph::Edge::Object(tg::Object::File(file)) = referent.into_graph_edge()?.node
		else {
			return Err(tg::error!("expected a linker executable"));
		};
		Ok(Self {
			sdk: tg::Artifact::File(file).dependencies().await?,
			command: OnceCell::new(),
		})
	}

	async fn get(&self, id: &tg::artifact::Id) -> tg::Result<Option<tg::Artifact>> {
		if let Some(root) = self.sdk.iter().find(|root| root.id() == *id) {
			return Ok(Some(root.clone()));
		}
		// Most links need only the SDK. Load the command at most once for other paths.
		let command = self
			.command
			.get_or_try_init(|| async {
				let Some(command) = common::linker::current_command().await? else {
					return Ok::<_, tg::Error>(BTreeMap::new());
				};
				Ok(command
					.children()
					.into_iter()
					.filter_map(|object| tg::Artifact::try_from(object).ok())
					.map(|artifact| (artifact.id(), artifact))
					.collect())
			})
			.await?;
		Ok(command.get(id).cloned())
	}

	pub async fn checkin(&self, path: &Path) -> tg::Result<ResolvedPath> {
		self.try_resolve(common::checkin_path(path).await?, path)
			.await?
			.ok_or_else(|| tg::error!(path = %path.display(), "linker path is not an input"))
	}

	pub async fn try_resolve(
		&self,
		mut output: tg::checkin::Output,
		original: &Path,
	) -> tg::Result<Option<ResolvedPath>> {
		// Checkin preserves a final symlink. Compare the target with the file
		// that Directory::get follows through the supplied directory.
		let symlink = output.artifact.is_symlink();
		if symlink {
			let target = original
				.canonicalize()
				.map_err(|error| tg::error!(!error, "failed to resolve linker path"))?;
			output = common::checkin_path(target).await?;
		}
		let tg::checkin::Source::Store { id, path } = &output.source else {
			return Ok(Some(ResolvedPath {
				artifact: common::local_artifact(output)?,
				directory: None,
			}));
		};

		let mut checked = if let Some(root) = self.get(id).await? {
			ResolvedPath::get(root, path.as_deref().unwrap_or(Path::new(""))).await?
		} else if let Some((parent, suffix)) = artifact_path(original)?
			&& let Some(root) = self.get(&parent).await?
		{
			// Canonicalization can cross into another store entry.
			ResolvedPath::get(root, suffix).await?
		} else {
			return Ok(None);
		};
		if checked.artifact.id() != output.artifact {
			return Err(tg::error!(
				"linker input disagrees with the checked-in path"
			));
		}
		// A symlink in a live directory does not make its siblings immutable.
		if symlink {
			checked.directory = None;
		}
		Ok(Some(checked))
	}

	pub async fn template(&self, path: &str) -> tg::Result<tg::Template> {
		let checked = self.checkin(Path::new(path)).await?;
		Ok(match checked.directory {
			Some((directory, path)) => {
				common::template_from_artifact_and_subpath(directory.into(), path)
			},
			None => common::template_from_artifact(checked.artifact),
		})
	}
}

impl ResolvedPath {
	pub async fn get(root: tg::Artifact, path: &Path) -> tg::Result<Self> {
		let root = match root {
			tg::Artifact::Symlink(link) => link.resolve().await?,
			_ => root,
		};
		if path.is_empty() {
			return Ok(Self {
				artifact: root,
				directory: None,
			});
		}
		let directory = root
			.try_unwrap_directory()
			.map_err(|_| tg::error!("expected an input directory"))?;
		Ok(Self {
			artifact: directory.get(path).await?,
			directory: Some((directory, path.to_owned())),
		})
	}

	pub fn library_directory(&self) -> Option<DirectoryWithSubpath> {
		let (directory, path) = self.directory.as_ref()?;
		let subpath = path
			.parent()
			.filter(|path| !path.is_empty())
			.map(Path::to_owned);
		Some(DirectoryWithSubpath {
			directory: directory.clone(),
			subpath,
		})
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[tokio::test]
	async fn store_checkins_must_match_the_supplied_file() {
		tg::init().unwrap();
		let file = tg::File::with_contents("library");
		let lib =
			tg::Directory::with_entries([("libexample.so".into(), file.clone().into())].into());
		let directory = tg::Directory::with_entries([("lib".into(), lib.into())].into());
		let root = tg::Artifact::Directory(directory.clone());
		let inputs = Inputs {
			sdk: vec![root.clone()],
			command: OnceCell::new(),
		};
		let path = Path::new("lib/libexample.so");
		let mut output = tg::checkin::Output {
			artifact: file.id().into(),
			source: tg::checkin::Source::Store {
				id: root.id(),
				path: Some(path.into()),
			},
		};
		let checked = inputs
			.try_resolve(output.clone(), path)
			.await
			.unwrap()
			.unwrap();
		let found = checked.library_directory().unwrap();
		assert_eq!(found.directory.id(), directory.id());
		assert_eq!(found.subpath.as_deref(), Some(Path::new("lib")));
		assert!(checked.artifact.state().object().is_some());
		output.artifact = tg::File::with_contents("other").id().into();
		assert!(inputs.try_resolve(output, path).await.is_err());
	}
}
