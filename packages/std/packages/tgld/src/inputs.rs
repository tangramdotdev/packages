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

type Artifacts = BTreeMap<tg::artifact::Id, tg::Artifact>;

pub(super) struct Inputs {
	sdk: Artifacts,
	command: OnceCell<Artifacts>,
}

pub(super) struct Checked {
	pub artifact: tg::Artifact,
	directory: Option<(tg::Directory, PathBuf)>,
}

impl Inputs {
	pub async fn load() -> tg::Result<Self> {
		// The SDK puts its inputs on the running native executable. Only the OS
		// supplies this path, never argv[0], the environment or a linker control.
		let executable =
			std::env::current_exe().map_err(|error| tg::error!(!error, "failed to locate tgld"))?;
		let referent = tg::Reference::with_path(executable).resolve().await?;
		let tg::graph::Edge::Object(tg::Object::File(file)) = referent.into_graph_edge()?.node
		else {
			return Err(tg::error!("expected a linker executable"));
		};
		let sdk = tg::Artifact::File(file)
			.dependencies()
			.await?
			.into_iter()
			.map(|artifact| (artifact.id(), artifact))
			.collect();
		Ok(Self {
			sdk,
			command: OnceCell::new(),
		})
	}

	async fn get(&self, id: &tg::artifact::Id) -> tg::Result<Option<tg::Artifact>> {
		if let Some(root) = self.sdk.get(id) {
			return Ok(Some(root.clone()));
		}
		let command = self
			.command
			.get_or_try_init(|| async {
				let Some(command) = common::linker::current_command().await? else {
					return Ok::<_, tg::Error>(Artifacts::new());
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

	async fn resolve(&self, output: tg::checkin::Output, original: &Path) -> tg::Result<Checked> {
		// Only a new local checkin can supply an artifact directly.
		let tg::checkin::Source::Store { id, path } = output.source else {
			return Ok(Checked {
				artifact: tg::Artifact::with_id(output.artifact),
				directory: None,
			});
		};

		let (root, path) = if let Some(root) = self.get(&id).await? {
			(root, path)
		} else if let Some((parent, suffix)) = artifact_path(original)?
			&& let Some(root) = self.get(&parent).await?
		{
			// Canonicalizing a symlink can cross into another store entry. Follow
			// the original path from the supplied parent and verify the result.
			let root = match root {
				tg::Artifact::Symlink(link) => link.resolve().await?,
				_ => root,
			};
			(root, (!suffix.is_empty()).then(|| suffix.to_owned()))
		} else {
			return Err(tg::error!(%id, "linker path is not an input"));
		};
		let checked = if let Some(path) = path {
			let directory = root
				.try_unwrap_directory()
				.map_err(|_| tg::error!("expected an input directory"))?;
			Checked {
				artifact: directory.get(&path).await?,
				directory: Some((directory, path)),
			}
		} else {
			Checked {
				artifact: root,
				directory: None,
			}
		};
		if checked.artifact.id() != output.artifact {
			return Err(tg::error!(
				"linker input disagrees with the checked-in path"
			));
		}
		Ok(checked)
	}

	pub async fn checkin(&self, path: &Path) -> tg::Result<Checked> {
		let output = common::checkin_path(path).await?;
		self.follow(output, path).await
	}

	// A parallel link can remove a library before checkin. Once checked in,
	// a missing input must fail the link.
	pub async fn try_library(&self, path: &Path) -> tg::Result<Option<Checked>> {
		let Ok(output) = common::checkin_path(path).await else {
			return Ok(None);
		};
		self.follow(output, path).await.map(Some)
	}

	async fn follow(&self, output: tg::checkin::Output, path: &Path) -> tg::Result<Checked> {
		if !output.artifact.is_symlink() {
			return self.resolve(output, path).await;
		}
		let target = path
			.canonicalize()
			.map_err(|error| tg::error!(!error, "failed to resolve linker path"))?;
		let output = common::checkin_path(target).await?;
		let mut checked = self.resolve(output, path).await?;
		// A symlink in a live directory does not make its siblings immutable.
		checked.directory = None;
		Ok(checked)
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

impl Checked {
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
			sdk: Artifacts::new(),
			command: OnceCell::new_with(Some([(root.id(), root.clone())].into())),
		};
		let path = Path::new("lib/libexample.so");
		let mut output = tg::checkin::Output {
			artifact: file.id().into(),
			source: tg::checkin::Source::Store {
				id: root.id(),
				path: Some(path.into()),
			},
		};
		let checked = inputs.resolve(output.clone(), path).await.unwrap();
		let found = checked.library_directory().unwrap();
		assert_eq!(found.directory.id(), directory.id());
		assert_eq!(found.subpath.as_deref(), Some(Path::new("lib")));
		assert!(checked.artifact.state().object().is_some());
		output.artifact = tg::File::with_contents("other").id().into();
		assert!(inputs.resolve(output, path).await.is_err());
	}
}
