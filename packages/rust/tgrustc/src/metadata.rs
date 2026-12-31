use {
	crate::checkout,
	futures::StreamExt as _,
	std::{
		collections::BTreeMap,
		fs,
		io::Write as _,
		os::unix::fs::MetadataExt as _,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
};

#[cfg(test)]
mod tests;

pub const ENV: &str = "TGRUSTC_DRIVER_METADATA";
const CHILD: &str = "rustc metadata";

pub fn notification(line: &[u8]) -> Option<BTreeMap<String, deser_json::RawJson<'_>>> {
	let message = deser_json::from_slice::<BTreeMap<String, deser_json::RawJson<'_>>>(line).ok()?;
	(message.get("$message_type")?.get() == r#""artifact""#
		&& message.get("emit")?.get() == r#""metadata""#)
		.then_some(message)
}

// Pass the generated file to a short-lived child in the compiler's sandbox. Its
// outcome is available to the wrapper while rustc continues code generation.
pub async fn publish(sandbox: tg::sandbox::Id, name: &str, path: &Path) -> tg::Result<()> {
	let file = crate::outer::checkin(path).await?;
	let command = command(name, file)?;
	let arg = tg::process::Arg {
		command: Some(tg::Either::Right(command)),
		name: CHILD.into(),
		sandbox: Some(tg::process::SandboxArg::Id(sandbox)),
		..Default::default()
	};
	let child: tg::Process =
		tg::Process::spawn(arg, tg::process::spawn::Options::default()).await?;
	child
		.wait(tg::process::wait::Options::default())
		.await?
		.into_output()?;
	Ok(())
}

fn command(name: &str, file: tg::Artifact) -> tg::Result<tg::Command> {
	let source = tg::File::from(
		"export default (name: string, file: tg.File) => tg.directory({ [name]: file });",
	);
	let module = tg::Module {
		kind: tg::module::Kind::TypeScript,
		referent: tg::Referent::with_node(tg::module::Source::Edge(tg::graph::Edge::Object(
			source.into(),
		))),
	};
	let args = [
		tg::command::Value::String(name.to_owned().into()),
		tg::command::Value::Value(file.into()),
	];
	tg::command::Builder::with_module(module, Some("default".to_owned()), args)
		.host(tg::host::current())
		.build()
}

// Only accept a completed child of this compiler with the expected command and output.
pub async fn observe(
	process: &tg::Process,
	name: &str,
) -> tg::Result<Option<(tg::Directory, tg::Artifact)>> {
	let mut children = Box::pin(
		process
			.children(tg::process::children::get::Options::default())
			.await?,
	);
	while let Some(child) = children.next().await {
		let child = child?;
		if child.name().custom.as_deref() != Some(CHILD) {
			continue;
		}
		let output = child
			.wait(tg::process::wait::Options::default())
			.await?
			.into_output()?;
		let tg::Value::Object(tg::Object::Directory(directory)) = output else {
			continue;
		};
		let id = match child.command().await? {
			tg::Either::Left(data) => data.id()?,
			tg::Either::Right(command) => command.id(),
		};
		if let Some(file) = validate(&id, name, directory.entries().await?)? {
			return Ok(Some((directory, file)));
		}
	}
	Ok(None)
}

fn validate(
	id: &tg::command::Id,
	name: &str,
	mut entries: BTreeMap<String, tg::Artifact>,
) -> tg::Result<Option<tg::Artifact>> {
	if entries.len() != 1 {
		return Ok(None);
	}
	let Some(file) = entries.remove(name).filter(tg::Artifact::is_file) else {
		return Ok(None);
	};
	Ok((command(name, file.clone())?.id() == *id).then_some(file))
}

// Keep track of our own installation until the compiler confirms it.
pub struct Reported {
	path: PathBuf,
	state: fs::Metadata,
	file: tg::Artifact,
	confirmed: bool,
}

impl Reported {
	pub async fn install(
		directory: &tg::Directory,
		file: tg::Artifact,
		out_dir: &Path,
		name: &str,
	) -> tg::Result<Self> {
		// Finish the checkout before replacing an existing Cargo output.
		fs::create_dir_all(out_dir)
			.map_err(|error| tg::error!(!error, "failed to create the output directory"))?;
		let staging = tempfile::tempdir_in(out_dir)
			.map_err(|error| tg::error!(!error, "failed to stage the metadata"))?;
		checkout::entries(directory, staging.path(), false).await?;
		let reported = Self::place(&staging.path().join(name), out_dir.join(name), file)?;

		// Notify Cargo only after the file is in place.
		let path = deser_json::to_string(&reported.path.to_string_lossy())
			.map_err(|error| tg::error!(!error, "failed to encode the metadata path"))?;
		let mut stderr = std::io::stderr().lock();
		writeln!(
			stderr,
			r#"{{"$message_type":"artifact","artifact":{path},"emit":"metadata"}}"#
		)
		.and_then(|()| stderr.flush())
		.map_err(|error| tg::error!(!error, "failed to report the metadata"))?;

		Ok(reported)
	}

	fn place(staged: &Path, path: PathBuf, file: tg::Artifact) -> tg::Result<Self> {
		let state = staged
			.symlink_metadata()
			.map_err(|error| tg::error!(!error, "missing staged metadata"))?;
		fs::rename(staged, &path)
			.map_err(|error| tg::error!(!error, "failed to install the metadata"))?;
		Ok(Self {
			path,
			state,
			file,
			confirmed: false,
		})
	}

	fn unchanged(&self) -> bool {
		self.path.symlink_metadata().is_ok_and(|current| {
			current.is_file()
				&& current.dev() == self.state.dev()
				&& current.ino() == self.state.ino()
				&& current.len() == self.state.len()
				&& current.mtime() == self.state.mtime()
				&& current.mtime_nsec() == self.state.mtime_nsec()
		})
	}

	pub fn reconcile(&self, entries: &mut BTreeMap<String, tg::Artifact>) -> tg::Result<()> {
		let name = self.path.file_name().unwrap().to_str().unwrap();
		if entries
			.remove(name)
			.is_none_or(|output| output.id() != self.file.id())
		{
			return Err(
				tg::error!(%name, "the final compiler output does not match the metadata reported to Cargo"),
			);
		}
		Ok(())
	}

	pub fn confirm(mut self) -> tg::Result<()> {
		if !self.unchanged() {
			return Err(
				tg::error!(path = %self.path.display(), "the reported metadata changed during compilation"),
			);
		}
		self.confirmed = true;
		Ok(())
	}
}

impl Drop for Reported {
	fn drop(&mut self) {
		if !self.confirmed && self.unchanged() {
			let _ = fs::remove_file(&self.path);
		}
	}
}
