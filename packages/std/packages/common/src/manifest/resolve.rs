use super::*;

type Objects = BTreeMap<tg::object::Id, tg::Object>;

pub(super) fn object(id: &tg::object::Id, objects: &Objects) -> tg::Object {
	objects
		.get(id)
		.cloned()
		.unwrap_or_else(|| tg::Object::with_id(id.clone()))
}

type Lookup<'a> = dyn Fn(&tg::object::Id) -> tg::Result<tg::Object> + 'a;

// Replace deserialized references with the original dependency handles, including their state.
pub(crate) fn template(template: &mut tg::Template, lookup: &Lookup<'_>) -> tg::Result<()> {
	for component in &mut template.components {
		if let tg::template::Component::Artifact(artifact) = component {
			*artifact = lookup(&artifact.id().into())?.try_into()?;
		}
	}
	Ok(())
}

fn value(value: &mut tg::Value, lookup: &Lookup<'_>) -> tg::Result<()> {
	match value {
		tg::Value::Object(handle) => *handle = lookup(&handle.id())?,
		tg::Value::Template(value) => template(value, lookup)?,
		tg::Value::Mutation(value) => mutation(value, lookup)?,
		tg::Value::Array(values) => {
			for item in values {
				self::value(item, lookup)?;
			}
		},
		tg::Value::Map(values) => {
			for item in values.values_mut() {
				self::value(item, lookup)?;
			}
		},
		tg::Value::Module(module) => {
			if let tg::module::Source::Edge(edge) = &mut module.referent.node {
				match edge {
					tg::graph::Edge::Index(_) => {},
					tg::graph::Edge::Object(handle) => *handle = lookup(&handle.id())?,
					tg::graph::Edge::Pointer(pointer) => {
						pointer.graph = lookup(&pointer.graph.id().into())?
							.try_unwrap_graph()
							.map_err(|_| tg::error!("expected a graph"))?;
					},
				}
			}
		},
		_ => {},
	}
	Ok(())
}

pub(crate) fn mutation(mutation: &mut tg::Mutation, lookup: &Lookup<'_>) -> tg::Result<()> {
	match mutation {
		tg::Mutation::Unset => {},
		tg::Mutation::Set { value: item } | tg::Mutation::SetIfUnset { value: item } => {
			value(item, lookup)?;
		},
		tg::Mutation::Prepend { values } | tg::Mutation::Append { values } => {
			for item in values {
				value(item, lookup)?;
			}
		},
		tg::Mutation::Prefix { template: item, .. }
		| tg::Mutation::Suffix { template: item, .. } => template(item, lookup)?,
		tg::Mutation::Merge { value: values } => {
			for item in values.values_mut() {
				value(item, lookup)?;
			}
		},
	}
	Ok(())
}
