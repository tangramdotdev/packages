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

async fn command_inputs(mut needed: BTreeSet<tg::object::Id>) -> tg::Result<Objects> {
	let mut inputs = Objects::new();
	if needed.is_empty() {
		return Ok(inputs);
	}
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
pub async fn dependencies(
	objects: Vec<tg::Object>,
) -> tg::Result<BTreeMap<tg::Reference, Option<tg::file::Dependency>>> {
	let (_, needed) = collect(objects);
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

/// Replace serialized references with the actual inputs before writing the wrapper.
pub async fn bind(args: &mut [tg::Template], env: Option<&mut tg::Mutation>) -> tg::Result<()> {
	let objects = args
		.iter()
		.flat_map(tg::Template::objects)
		.chain(env.as_deref().into_iter().flat_map(tg::Mutation::objects))
		.collect();
	let (inline, needed) = collect(objects);
	let mut inputs = command_inputs(needed).await?;
	for id in inline.keys() {
		bind_object(id, &inline, &mut inputs)?;
	}
	let lookup = |id: &tg::object::Id| {
		inputs
			.get(id)
			.cloned()
			.ok_or_else(|| tg::error!("missing linker wrapper reference"))
	};
	for arg in args {
		resolve::template(arg, &lookup)?;
	}
	if let Some(env) = env {
		resolve::mutation(env, &lookup)?;
	}
	Ok(())
}

// A complete inline value already has every handle. For a mixed value,
// replace references inside its entries too, without fetching parsed IDs.
fn complete(object: &tg::Object) -> bool {
	object
		.state()
		.object()
		.is_some_and(|data| data.children().iter().all(complete))
}

fn bind_object(
	id: &tg::object::Id,
	inline: &Objects,
	inputs: &mut Objects,
) -> tg::Result<tg::Object> {
	if let Some(object) = inputs.get(id) {
		return Ok(object.clone());
	}
	let object = inline
		.get(id)
		.ok_or_else(|| tg::error!("missing linker wrapper reference"))?;
	if complete(object) {
		inputs.insert(id.clone(), object.clone());
		return Ok(object.clone());
	}
	let mut bind = |object: tg::Object| bind_object(&object.id(), inline, inputs);
	let mut data = object.state().object().unwrap();
	let unsupported = || tg::error!("unsupported nested linker wrapper reference");
	match &mut data {
		tg::object::Object::Directory(directory) => {
			let tg::directory::Object::Node(tg::graph::Directory::Leaf(leaf)) =
				std::sync::Arc::make_mut(directory)
			else {
				return Err(unsupported());
			};
			for entry in leaf.entries.values_mut() {
				let tg::graph::Edge::Object(artifact) = entry else {
					return Err(unsupported());
				};
				*artifact = bind(artifact.clone().into())?.try_into()?;
			}
		},
		tg::object::Object::Symlink(symlink) => {
			let tg::symlink::Object::Node(tg::graph::Symlink {
				artifact: Some(tg::graph::Edge::Object(artifact)),
				..
			}) = std::sync::Arc::make_mut(symlink)
			else {
				return Err(unsupported());
			};
			*artifact = bind(artifact.clone().into())?.try_into()?;
		},
		tg::object::Object::File(file) => {
			let tg::file::Object::Node(file) = std::sync::Arc::make_mut(file) else {
				return Err(unsupported());
			};
			file.contents = bind(file.contents.clone().into())?
				.try_unwrap_blob()
				.map_err(|_| unsupported())?;
			for dependency in file.dependencies.values_mut().flatten() {
				if let Some(edge) = &mut dependency.0.node {
					let tg::graph::Edge::Object(object) = edge else {
						return Err(unsupported());
					};
					*object = bind(object.clone())?;
				}
			}
		},
		_ => return Err(unsupported()),
	}
	let object = tg::Object::with_object(data);
	inputs.insert(id.clone(), object.clone());
	Ok(object)
}
