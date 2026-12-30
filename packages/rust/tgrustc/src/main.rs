use tangram_client::prelude::*;

mod args;
mod checkout;
mod driver;
mod inputs;
mod launcher;
mod metadata;
mod outer;
mod passthrough;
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
	let mut args = std::env::args().skip(1).peekable();
	let kind = match args.peek().map(String::as_str) {
		Some("runner") => Some(runner::Kind::BuildScript),
		Some("test") => Some(runner::Kind::Test),
		_ => None,
	};
	if let Some(kind) = kind {
		tg::init()?;
		return runtime()?.block_on(runner::run(kind));
	}

	let args = args::Args::parse(args)?;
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
	runtime()?.block_on(outer::run(args))
}

fn runtime() -> tg::Result<tokio::runtime::Runtime> {
	tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.map_err(|error| tg::error!("failed to build tokio runtime: {error}"))
}

// Host Cargo needs writable copies of cached outputs and can pass host-only linker flags.
fn host_cargo() -> bool {
	std::env::var("TGRUSTC_HOST_CARGO").is_ok_and(|value| value == "1")
}
