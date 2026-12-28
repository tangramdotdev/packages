use tangram_client::prelude::*;

type Result<T> = std::result::Result<T, &'static str>;

pub fn args(raw: &str) -> Result<Vec<tg::Template>> {
	let value = raw
		.parse::<tg::Value>()
		.map_err(|_| "a Tangram array of templates")?;
	let tg::Value::Array(values) = value else {
		return Err("an array of templates");
	};
	let mut args = Vec::new();
	for value in values {
		let tg::Value::Template(value) = value else {
			return Err("an array of templates");
		};
		validate_template(&value)?;
		args.push(value);
	}
	Ok(args)
}

pub fn env(raw: &str) -> Result<tg::Mutation> {
	let value = raw
		.parse::<tg::Value>()
		.map_err(|_| "a Tangram environment mutation")?;
	let tg::Value::Mutation(mut mutation) = value else {
		return Err("an outer set or unset environment mutation");
	};
	match &mut mutation {
		tg::Mutation::Set { value } => {
			let tg::Value::Map(map) = value.as_mut() else {
				return Err("an outer set mutation containing a map");
			};
			for value in map.values_mut() {
				validate_value(value)?;
			}
		},
		tg::Mutation::Unset => {},
		_ => return Err("an outer set or unset environment mutation"),
	}
	Ok(mutation)
}

fn validate_value(value: &mut tg::Value) -> Result<()> {
	if let tg::Value::Mutation(mutation) = value {
		validate_mutation(mutation)?;
	} else {
		validate_renderable(value)?;
	}
	Ok(())
}

fn validate_mutation(mutation: &mut tg::Mutation) -> Result<()> {
	match mutation {
		tg::Mutation::Append { values } | tg::Mutation::Prepend { values } => {
			if !values
				.iter()
				.all(|value| matches!(value, tg::Value::String(_)))
			{
				return Err("strings in an append or prepend mutation");
			}
		},
		tg::Mutation::Merge { .. } => {
			return Err("a supported per-variable environment mutation");
		},
		tg::Mutation::Prefix { template, .. } | tg::Mutation::Suffix { template, .. } => {
			validate_template(template)?;
		},
		tg::Mutation::Set { value } | tg::Mutation::SetIfUnset { value } => {
			validate_renderable(value)?;
		},
		tg::Mutation::Unset => {},
	}
	Ok(())
}

fn validate_renderable(value: &mut tg::Value) -> Result<()> {
	match value {
		tg::Value::Bool(_) | tg::Value::Null | tg::Value::Number(_) | tg::Value::String(_) => {},
		tg::Value::Object(object) => {
			let artifact = tg::Artifact::try_from(object.clone())
				.map_err(|_| "an artifact environment value")?;
			*value = tg::Value::Template(common::template_from_artifact(artifact));
		},
		tg::Value::Template(template) => validate_template(template)?,
		_ => return Err("a renderable scalar, artifact, or template environment value"),
	}
	Ok(())
}

fn validate_template(template: &tg::Template) -> Result<()> {
	for component in &template.components {
		match component {
			tg::template::Component::Artifact(_) | tg::template::Component::String(_) => {},
			tg::template::Component::Placeholder(_) => {
				return Err("a template without unresolved placeholders");
			},
			tg::template::Component::Secret(_) => return Err("a template without secrets"),
		}
	}
	Ok(())
}

#[cfg(test)]
mod tests;
