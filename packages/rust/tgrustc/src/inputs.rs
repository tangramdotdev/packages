use {
	std::{collections::BTreeMap, sync::Arc},
	tangram_client::prelude::*,
	tokio::sync::OnceCell,
};

pub async fn current_process() -> tg::Result<Option<tg::Process>> {
	let principal = tg::init()?
		.whoami(tg::whoami::Arg {
			location: Some(tg::Location::Local(tg::location::Local::default()).into()),
		})
		.await?;
	let tg::Principal::Process(id) = principal else {
		return Ok(None);
	};
	Ok(Some(tg::Process::new(id, tg::process::Options::default())))
}

pub async fn command(process: &tg::Process) -> tg::Result<Arc<tg::command::Object>> {
	match process.command().await? {
		tg::Either::Left(data) => Ok(tg::command::Object::try_from_data(data)?.into()),
		tg::Either::Right(command) => command.object().await,
	}
}

type Inputs = BTreeMap<tg::artifact::Id, tg::Artifact>;

// A proxy handles one invocation. All of its concurrent checkins share the same inputs.
pub async fn get(id: &tg::artifact::Id) -> tg::Result<tg::Artifact> {
	static INPUTS: OnceCell<Inputs> = OnceCell::const_new();
	let inputs = INPUTS.get_or_try_init(load).await?;
	inputs
		.get(id)
		.cloned()
		.ok_or_else(|| tg::error!(%id, "store path is not a declared Cargo input"))
}

async fn load() -> tg::Result<Inputs> {
	let objects = if let Some(process) = current_process().await? {
		command(&process).await?.children()
	} else {
		// Host Cargo has no sandbox identity. Read the completed toolchain
		// producer's outcome instead of accepting IDs from the environment.
		let id = std::env::var("TGRUSTC_TOOLCHAIN_PROCESS")
			.map_err(|_| tg::error!("host Cargo requires a toolchain process"))?
			.parse()
			.map_err(|error| tg::error!(!error, "invalid toolchain process"))?;
		let process: tg::Process = tg::Process::new(id, tg::process::Options::default());
		process
			.wait(tg::process::wait::Options::default())
			.await?
			.into_output()?
			.objects()
	};
	let mut inputs: Inputs = objects
		.into_iter()
		.filter_map(|object| tg::Artifact::try_from(object).ok())
		.map(|artifact| (artifact.id(), artifact))
		.collect();
	// The SDK wrapper sets loader variables such as GCONV_PATH. Follow
	// its declared dependencies, without walking the whole toolchain.
	let executable = std::env::current_exe()
		.map_err(|error| tg::error!(!error, "failed to locate the proxy"))?;
	if let Some(store) = crate::checkout::store(&executable)
		&& let Ok(path) = executable.strip_prefix(store)
		&& let Some((root, suffix)) = path.to_str().and_then(|path| path.split_once('/'))
		&& let Ok(id) = root.parse::<tg::artifact::Id>()
		&& let Some(tg::Artifact::Directory(directory)) = inputs.get(&id)
	{
		let file = directory.get(suffix).await?;
		if file.is_file() {
			for dependency in file.dependencies().await? {
				inputs.entry(dependency.id()).or_insert(dependency);
			}
		}
	}
	Ok(inputs)
}
