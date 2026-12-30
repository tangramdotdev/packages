use {
	crate::{args::Args, checkout},
	std::{
		cell::Cell,
		collections::BTreeMap,
		fs,
		os::unix::fs::PermissionsExt as _,
		path::{Path, PathBuf},
	},
	tangram_client::prelude::*,
};

#[cfg(test)]
mod tests;

// A hint on Cargo's per-unit output directory identifies a process to ask for
// its command. It conveys no artifact IDs, permissions or file freshness.
const PRODUCER: &str = "user.tgrustc.producer";

#[derive(Default)]
pub(super) struct Directories {
	inputs: BTreeMap<tg::directory::Id, tg::Directory>,
	pub(super) reused: Cell<usize>,
}

pub(super) fn remember(args: &Args, output: &Path, process: &tg::process::Id) {
	if args.early_metadata().is_none() || checkout::profile_directory(output).is_none() {
		return;
	}
	let count = args
		.passthrough
		.iter()
		.filter(|arg| arg.starts_with("dependency="))
		.count();
	let _ = xattr::set(output, PRODUCER, format!("{count} {process}").as_bytes());
}

fn candidate(args: &Args) -> Option<(tg::process::Id, &Path)> {
	// The largest direct dependency usually has most of our search directories.
	// A missing, stale or misleading hint can only cost us a cache miss.
	let mut iter = args.passthrough.iter();
	let mut best = None;
	let mut largest = 0;
	while let Some(arg) = iter.next() {
		let value = if arg == "--extern" {
			iter.next().map(String::as_str)
		} else {
			arg.strip_prefix("--extern=")
		};
		let Some((_, path)) = value.and_then(|s| s.split_once('=')) else {
			continue;
		};
		let path = Path::new(path);
		if path.extension().is_none_or(|ext| ext != "rmeta") {
			continue;
		}
		let Some(parent) = path.parent() else {
			continue;
		};
		let Ok(Some(bytes)) = xattr::get(parent, PRODUCER) else {
			continue;
		};
		if let Ok(value) = std::str::from_utf8(&bytes)
			&& let Some((count, id)) = value.split_once(' ')
			&& let Ok(count) = count.parse::<usize>()
			&& count > largest
			&& let Ok(id) = id.parse()
		{
			best = Some((id, path));
			largest = count;
		}
	}
	best
}

pub(super) async fn load(args: &Args, driver: &tg::command::Executable) -> Option<Directories> {
	use tg::authorization::permission::process::Set;
	if args.links() {
		return None;
	}
	let (id, path) = candidate(args)?;
	let process: tg::Process = tg::Process::new(id.clone(), tg::process::Options::default());
	// Never wait for an unfinished producer or search remotes for a hint.
	let result = process
		.get(tg::process::get::Options {
			availability: true,
			location: Some(tg::Location::Local(tg::location::Local::default()).into()),
			..Default::default()
		})
		.await
		.ok()?;
	if !result.permissions.contains(Set::NODE_COMMAND_OBJECTS)
		|| !result.permissions.contains(Set::NODE_OUTPUT_OBJECTS)
		|| !result.availability?.node_command_objects
		|| result.data.id != id
		|| !result.data.status.is_finished()
		|| result.data.exit != Some(0)
		|| result.data.error.is_some()
	{
		return None;
	}
	let state = tg::process::State::try_from_data(result.data).ok()?;
	let tg::Either::Left(command) = state.command else {
		return None;
	};
	if command.executable.artifact.as_ref()? != &driver.artifact.as_ref()?.id()
		|| command.executable.path != driver.path
	{
		return None;
	}
	// Confirm the direct dependency came from this outcome.
	let tg::Value::Object(tg::Object::Directory(out)) = state.output? else {
		return None;
	};
	let file = out
		.get(Path::new("build").join(path.file_name()?))
		.await
		.ok()?;
	if file.id() != metadata_id(path)?.into() {
		return None;
	}
	command_directories(&command, &id)
}

// An inline command names its objects directly under the process. Restore this
// edge from the actual command response, never from data in the target tree.
fn command_directories(
	command: &tg::command::Data,
	process: &tg::process::Id,
) -> Option<Directories> {
	let mut arg = command.to_spawn_arg();
	arg.ancestors = command
		.objects()
		.into_iter()
		.map(|object| (object, vec![process.clone().into()]))
		.collect();
	let command = tg::command::Builder::try_with_spawn_arg(arg)
		.ok()?
		.build()
		.ok()?;
	let object = command.state().object()?.unwrap_command();
	let inputs = object
		.args
		.iter()
		.filter_map(|arg| {
			let tg::command::Value::String(tg::Value::Template(template)) = arg else {
				return None;
			};
			let [
				tg::template::Component::String(prefix),
				tg::template::Component::Artifact(tg::Artifact::Directory(dir)),
			] = template.components.as_slice()
			else {
				return None;
			};
			(prefix == "dependency=").then(|| (dir.id(), dir.clone()))
		})
		.collect();
	Some(Directories {
		inputs,
		..Default::default()
	})
}

// Compare the exact directory rustc would see, after excluding a sibling rlib.
// The computed IDs are equality keys only. Only a command supplies a handle.
pub(super) fn find(
	directories: &Directories,
	paths: &[(String, PathBuf)],
) -> Option<tg::Directory> {
	let [(name, path)] = paths else { return None };
	let file = metadata_id(path)?;
	let data = tg::directory::Data::Node(tg::graph::data::Directory::Leaf(
		tg::graph::data::DirectoryLeaf {
			entries: BTreeMap::from([(name.clone(), tg::graph::data::Edge::Object(file.into()))]),
		},
	));
	let key = tg::directory::Id::new(&data.serialize().ok()?);
	let directory = directories.inputs.get(&key)?;
	directories.reused.set(directories.reused.get() + 1);
	Some(directory.clone())
}

// Restrict local comparisons to rustc metadata with a single source dependency.
// Other references, links and store paths must go through normal checkin.
fn metadata_id(path: &Path) -> Option<tg::file::Id> {
	if path.extension()? != "rmeta"
		|| checkout::profile_directory(path.parent()?).is_none()
		|| checkout::store(path).is_some()
		|| path.canonicalize().ok()? != path
	{
		return None;
	}
	let [reference] = super::library_references(path)?.try_into().ok()?;
	let tg::reference::Node::Id(source) = reference.node() else {
		return None;
	};
	let source = tg::directory::Id::try_from(source.clone()).ok()?;
	if reference != tg::Reference::with_object(source.clone().into()) {
		return None;
	}
	let dependency = tg::graph::data::Dependency(tg::Referent::with_node(Some(
		tg::graph::data::Edge::Object(source.into()),
	)));
	let metadata = fs::metadata(path).ok()?;
	// Bound the memory used by the local comparison. Larger files still work
	// through the server's streaming checkin.
	if metadata.len() > 32 * 1024 * 1024 {
		return None;
	}
	let executable = metadata.permissions().mode() & 0o111 != 0;
	let contents = tg::Blob::with_bytes(fs::read(path).ok()?);
	let data = tg::file::Data::Node(tg::file::data::Node {
		contents: Some(contents.id()),
		dependencies: BTreeMap::from([(reference, Some(dependency))]),
		executable,
		module: None,
	});
	Some(tg::file::Id::new(&data.serialize().ok()?))
}
