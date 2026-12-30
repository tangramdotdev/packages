use {
	crate::{checkout, record},
	futures::StreamExt as _,
	std::{collections::BTreeMap, io::Write as _, path::Path},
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
	command.store().await?;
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

// Install the outcome and its provenance before Cargo starts dependent crates.
pub async fn report(
	directory: &tg::Directory,
	file: &tg::Artifact,
	out_dir: &Path,
	name: &str,
) -> tg::Result<()> {
	checkout::entries(directory, out_dir, false).await?;
	let path = out_dir.join(name);
	record::write(&path, file)?;
	let path = deser_json::to_string(&path.to_string_lossy())
		.map_err(|error| tg::error!(!error, "failed to encode the metadata path"))?;
	let mut stderr = std::io::stderr().lock();
	writeln!(
		stderr,
		r#"{{"$message_type":"artifact","artifact":{path},"emit":"metadata"}}"#
	)
	.and_then(|()| stderr.flush())
	.map_err(|error| tg::error!(!error, "failed to report the metadata"))?;
	Ok(())
}

// Cargo may already be building dependents against this exact file.
pub fn reconcile(
	entries: &mut BTreeMap<String, tg::Artifact>,
	out_dir: &Path,
	name: &str,
	artifact: &tg::Artifact,
) -> tg::Result<()> {
	if entries
		.remove(name)
		.is_none_or(|output| output.id() != artifact.id())
	{
		record::discard(&out_dir.join(name));
		return Err(
			tg::error!(%name, "the final compiler output does not match the metadata reported to Cargo"),
		);
	}
	Ok(())
}
