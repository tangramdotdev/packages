use tangram_client::prelude::*;

mod env;
mod interpreter;
mod string;
pub use env::environment_value;
pub use interpreter::interpreter_args;
pub use string::{artifact_root, is_artifact_path, template_from_string};

pub mod options;

/// Preserve the path from the ancestor when checking out a nested artifact.
#[must_use]
pub fn checkout_node(artifact: &tg::Artifact) -> tg::node::Arg {
	tg::node::Arg::new(artifact.id().into(), artifact.state().ancestors())
}

/// Use the store entry and its subpath for a store checkin, or the checked-in artifact for a local path.
#[must_use]
pub fn template_from_checkin(output: tg::checkin::Output) -> tg::Template {
	let (id, path) = match output.source {
		tg::checkin::Source::Path { .. } => (output.artifact, None),
		tg::checkin::Source::Store { id, path } => (id, path),
	};
	let mut template = tg::Template::builder().artifact(tg::Artifact::with_id(id));
	if let Some(path) = path.filter(|path| !path.is_empty()) {
		template = template.string(format!("/{}", path.display()));
	}
	template.build()
}

#[cfg(test)]
mod tests;
