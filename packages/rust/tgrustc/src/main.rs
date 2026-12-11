use tangram_client::prelude::*;

mod args;
mod cache;
mod caller;
mod checkout;
mod driver;
mod early;
mod launcher;
mod outer;
mod passthrough;
mod record;
mod runner;
mod source;

fn main() {
	if let Err(error) = main_inner() {
		eprintln!("tgrustc: {}", error.trace());
		std::process::exit(1);
	}
}

fn main_inner() -> tg::Result<()> {
	if std::env::var("TGRUSTC_DRIVER").is_ok() {
		return driver::run();
	}
	if std::env::var("TGRUSTC_RUNNER_DRIVER").is_ok() {
		return runner::run_driver();
	}
	// Print the record of a host build's caller environment, whose arguments name the variables that the build sets.
	if std::env::args().nth(1).as_deref() == Some("caller-env") {
		let names = std::env::args().skip(2).collect::<Vec<_>>();
		return caller::print(&names);
	}
	// The runner subcommand has its own argv shape; dispatch before parsing
	// rustc args.
	if std::env::args().nth(1).as_deref() == Some("runner") {
		tg::init()?;
		return runtime()?.block_on(cache::retry(runner::run));
	}

	let args = args::Args::parse()?;
	if passthrough::applies(&args)? {
		return passthrough::exec(&args);
	}
	if passthrough::uses_legacy_layout(&args) {
		eprintln!(
			"tgrustc: Cargo is using the legacy build-dir layout, so this compilation runs on the host without caching"
		);
		return passthrough::exec(&args);
	}
	tg::init()?;
	runtime()?.block_on(cache::retry(async || outer::run(&args).await))
}

fn runtime() -> tg::Result<tokio::runtime::Runtime> {
	tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.map_err(|error| tg::error!("failed to build tokio runtime: {error}"))
}

#[must_use]
pub fn host() -> &'static str {
	#[cfg(all(target_arch = "aarch64", target_os = "macos"))]
	{
		"aarch64-darwin"
	}
	#[cfg(all(target_arch = "aarch64", target_os = "linux"))]
	{
		"aarch64-linux"
	}
	#[cfg(all(target_arch = "x86_64", target_os = "macos"))]
	{
		"x86_64-darwin"
	}
	#[cfg(all(target_arch = "x86_64", target_os = "linux"))]
	{
		"x86_64-linux"
	}
}
