use crate::args::Args;
use std::{
	os::unix::process::CommandExt,
	path::{Path, PathBuf},
};
use tangram_client::prelude::*;

// Bypass the sandbox and exec directly on the host. Triggered when
// `TGRUSTC_PASSTHROUGH_PROJECT_DIR` is set (the `run_integration` Mode 2
// contract). Build scripts must passthrough because the SDK's wrapping linker
// emits std.wrap-style binaries that cannot locate the artifacts directory
// outside a tangram-managed tree, unless `TGRUSTC_PROXY_BUILD_SCRIPTS` is set
// because the runner runs them in a sandbox. Workspace-member compiles (source
// inside the project dir) and probe invocations (no source file) also
// passthrough; vendored deps go through the sandbox.
pub fn applies(args: &Args) -> tg::Result<bool> {
	// Compile a workspace member directly when a workspace wrapper, such as Clippy, takes the place of rustc.
	if args.has_workspace_wrapper() {
		return Ok(true);
	}
	let Ok(project_dir) = std::env::var("TGRUSTC_PASSTHROUGH_PROJECT_DIR") else {
		return Ok(false);
	};
	if args.is_build_script() && std::env::var_os("TGRUSTC_PROXY_BUILD_SCRIPTS").is_none() {
		return Ok(true);
	}
	let project_dir = PathBuf::from(project_dir);
	let cwd = std::env::current_dir().map_err(|error| tg::error!("failed to read cwd: {error}"))?;
	for arg in &args.passthrough {
		let path = Path::new(arg);
		if path.extension().is_none_or(|ext| ext != "rs") {
			continue;
		}
		let absolute = if path.is_absolute() {
			path.to_path_buf()
		} else {
			cwd.join(path)
		};
		return Ok(absolute.starts_with(&project_dir));
	}
	Ok(true)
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
	command.args(&args.passthrough);
	if let Some(out_dir) = &args.out_dir {
		command.arg("--out-dir").arg(out_dir);
	}
	let err = command.exec();
	Err(tg::error!("failed to exec rustc for passthrough: {err}"))
}
