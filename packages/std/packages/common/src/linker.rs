//! Serialized linker controls can contain inline objects and references to command inputs.
use {
	crate::manifest::resolve,
	std::collections::{BTreeMap, BTreeSet},
	tangram_client::prelude::*,
};

pub mod payload;

#[cfg(test)]
mod tests;

type Objects = BTreeMap<tg::object::Id, tg::Object>;

/// Collect inline data before resolving any references, regardless of argument order.
/// Only inspect the parsed data. Loading an absent object here would trust its ID.
fn collect(mut objects: Vec<tg::Object>) -> (Objects, BTreeSet<tg::object::Id>) {
	let mut inline = Objects::new();
	let mut needed = BTreeSet::new();
	while let Some(object) = objects.pop() {
		if let Some(data) = object.state().object() {
			objects.extend(data.children());
			inline.insert(object.id(), object);
		} else {
			needed.insert(object.id());
		}
	}
	needed.retain(|id| !inline.contains_key(id));
	(inline, needed)
}

/// Read the inputs of the enclosing Tangram command, if there is one.
pub async fn current_command() -> tg::Result<Option<std::sync::Arc<tg::command::Object>>> {
	let principal = tg::init()?
		.whoami(tg::whoami::Arg {
			location: Some(tg::Location::Local(tg::location::Local::default()).into()),
		})
		.await?;
	if let tg::Principal::Process(id) = principal {
		let process: tg::Process = tg::Process::new(id, tg::process::Options::default());
		let command = match process.command().await? {
			tg::Either::Left(data) => tg::command::Object::try_from_data(data)?.into(),
			tg::Either::Right(command) => command.object().await?,
		};
		Ok(Some(command))
	} else {
		Ok(None)
	}
}

async fn command_inputs(mut needed: BTreeSet<tg::object::Id>) -> tg::Result<Objects> {
	let mut inputs = Objects::new();
	if needed.is_empty() {
		return Ok(inputs);
	}
	if let Some(command) = current_command().await? {
		for object in command.children() {
			if needed.remove(&object.id()) {
				inputs.insert(object.id(), object);
			}
		}
		// tgcc carries selected references as dependencies of the compiler driver.
		if !needed.is_empty()
			&& let Some(tg::Artifact::File(file)) = &command.executable.artifact
		{
			for dependency in file.dependencies().await?.into_values().flatten() {
				if let Some(object) = dependency.0.node
					&& needed.remove(&object.id())
				{
					inputs.insert(object.id(), object);
				}
			}
		}
	}
	if !needed.is_empty() {
		return Err(tg::error!(
			"linker wrapper reference is not a command input"
		));
	}
	Ok(inputs)
}

/// Pass only the external objects referenced by the selected linker controls.
pub async fn dependencies(objects: Vec<tg::Object>) -> tg::Result<crate::manifest::Dependencies> {
	let (_, needed) = collect(objects);
	command_dependencies(needed).await
}

/// Use IDs only to select handles supplied by the current command.
pub async fn command_dependencies(
	needed: BTreeSet<tg::object::Id>,
) -> tg::Result<crate::manifest::Dependencies> {
	Ok(command_inputs(needed)
		.await?
		.into_iter()
		.map(|(id, object)| {
			let reference = tg::Reference::with_object(id);
			let dependency = tg::file::Dependency(tg::Referent::with_node(Some(object)));
			(reference, Some(dependency))
		})
		.collect())
}

/// Bind the controls to real input handles. Keep the inline objects for the
/// client's store batch in case the manifest deduplicates a repeated reference.
pub async fn bind(
	args: &mut [tg::Template],
	env: Option<&mut tg::Mutation>,
) -> tg::Result<Vec<tg::Value>> {
	let objects = args
		.iter()
		.flat_map(tg::Template::objects)
		.chain(env.as_deref().into_iter().flat_map(tg::Mutation::objects))
		.collect();
	let (inline, needed) = collect(objects);
	let inputs = command_inputs(needed).await?;
	let lookup = |id: &tg::object::Id| {
		inputs
			.get(id)
			.or_else(|| inline.get(id))
			.cloned()
			.ok_or_else(|| tg::error!("missing linker wrapper reference"))
	};
	for arg in args {
		resolve::template(arg, &lookup)?;
	}
	if let Some(env) = env {
		resolve::mutation(env, &lookup)?;
	}
	Ok(inline.into_values().map(tg::Value::Object).collect())
}
