use {
	crate::{args::Args, checkout},
	std::{os::unix::process::CommandExt as _, path::Path},
	tangram_client::prelude::*,
};

// Run workspace wrappers such as Clippy directly. In development mode, also run probes,
// build scripts and workspace crates locally so Cargo can reuse incremental outputs.
pub fn applies(args: &Args) -> tg::Result<bool> {
	if args.has_workspace_wrapper() {
		return Ok(true);
	}
	if std::env::var("TGRUSTC_PASSTHROUGH").as_deref() != Ok("1") {
		return Ok(false);
	}
	let (Some(path), Some(root)) = (args.source(), std::env::var_os("TGRUSTC_SOURCE_DIR")) else {
		return Ok(true);
	};
	let cwd = std::env::current_dir()
		.map_err(|error| tg::error!(!error, "failed to read the current directory"))?;
	Ok(args.is_build_script() || cwd.join(path).starts_with(root))
}

// Whether Cargo uses its legacy build-dir layout, the default before Cargo 1.100, which passes every unit the shared `deps` directory as `-L dependency=`. A snapshot of that directory holds the crate's own dependents, so the compilation's command would change on every build.
pub fn uses_legacy_layout(args: &Args) -> bool {
	args.passthrough.windows(2).any(|pair| {
		pair[0] == "-L"
			&& pair[1]
				.strip_prefix("dependency=")
				.is_some_and(|dir| Path::new(dir).ends_with("deps"))
	})
}

pub fn exec(args: &Args) -> tg::Result<()> {
	let mut command = std::process::Command::new(&args.rustc);
	// Cargo runs build scripts in its own environment, where the system loader may be absent.
	if args.is_build_script() {
		command.env_remove("TANGRAM_LINKER_PASSTHROUGH");
	}
	command.args(&args.passthrough);
	if let Some(out_dir) = &args.out_dir {
		// A local compilation bypasses the checkout that normally links the store for Cargo.
		if crate::host_cargo() && args.source().is_some() && args.emits_executable() {
			let store = checkout::executable_store()?;
			checkout::link_output_store(&store, Path::new(out_dir))?;
		}
		command.arg("--out-dir").arg(out_dir);
	}
	let err = command.exec();
	Err(tg::error!("failed to exec rustc for passthrough: {err}"))
}
