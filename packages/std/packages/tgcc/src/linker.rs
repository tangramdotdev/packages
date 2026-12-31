use {
	common::linker::payload, proxy::options, std::collections::BTreeMap, tangram_client::prelude::*,
};

pub const ARGS: &str = "TANGRAM_LINKER_WRAPPER_ARGS";
pub const ENV: &str = "TANGRAM_LINKER_WRAPPER_ENV";

// Only linker options reach tgld. In particular, an overridden environment
// control must not add a dependency to the compiler's command.
pub fn objects(cli: &[String], env: &BTreeMap<String, tg::Value>) -> tg::Result<Vec<tg::Object>> {
	let raw = |name| {
		env.get(name)
			.and_then(|value| value.try_unwrap_string_ref().ok())
			.map(String::as_str)
	};
	let mut args = raw(ARGS);
	let mut vars = raw(ENV);
	let mut passthrough = raw("TANGRAM_LINKER_PASSTHROUGH");
	let mut flags = Vec::new();
	let mut iter = cli.iter();
	while let Some(arg) = iter.next() {
		match arg.as_str() {
			"-c" | "-E" | "-S" | "-M" | "-MM" => return Ok(Vec::new()),
			"-Xlinker" => flags.extend(iter.next().map(String::as_str)),
			_ if arg != "-g" && super::CC_OPTIONS_WITH_VALUE.contains(&arg.as_str()) => {
				iter.next();
			},
			_ => {
				if let Some(list) = arg.strip_prefix("-Wl,") {
					flags.extend(list.split(','));
				}
			},
		}
	}
	let mut flags = flags.into_iter();
	while let Some(flag) = flags.next() {
		if flag == "--" {
			break;
		}
		if matches!(flag, "-L" | "--library-path" | "-o" | "--output") {
			flags.next();
			continue;
		}
		let (name, value) = flag
			.split_once('=')
			.map_or((flag, None), |(k, v)| (k, Some(v)));
		match options::name(name) {
			Some("linker-wrapper-args") => args = value,
			Some("linker-wrapper-env") => vars = value,
			Some("linker-passthrough") => passthrough = Some(value.unwrap_or("true")),
			_ => {},
		}
	}
	if args.is_none() && vars.is_none() {
		return Ok(Vec::new());
	}
	if let Some(value) = passthrough
		&& options::boolean(value.as_ref(), "TANGRAM_LINKER_PASSTHROUGH")?
	{
		return Ok(Vec::new());
	}
	let mut objects = Vec::new();
	if let Some(args) = args {
		let args = payload::args(args).map_err(|expected| options::invalid(ARGS, expected))?;
		objects.extend(args.iter().flat_map(tg::Template::objects));
	}
	if let Some(vars) = vars {
		let env = payload::env(vars).map_err(|expected| options::invalid(ENV, expected))?;
		objects.extend(env.objects());
	}
	Ok(objects)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn selects_only_effective_linker_inputs() {
		let old = tg::File::with_contents("old").id();
		let new = tg::File::with_contents("new").id();
		let env = BTreeMap::from([
			(ARGS.to_owned(), format!("[tg.template({old})]").into()),
			(
				ENV.to_owned(),
				format!(r#"tg.mutation({{"kind":"set","value":{{"A":{old}}}}})"#).into(),
			),
		]);
		let flags = [
			"-g".to_owned(),
			format!("-Wl,--tg-linker-wrapper-args=[tg.template({new})]"),
			"-Xlinker".to_owned(),
			r#"--tangram-linker-wrapper-env=tg.mutation({"kind":"unset"})"#.to_owned(),
		];
		let selected = objects(&flags, &env).unwrap();
		assert_eq!(selected.len(), 1);
		assert_eq!(selected[0].id(), new.into());
		for option in ["-c", "-E", "-S", "-M", "-MM", "-Wl,--tg-linker-passthrough"] {
			assert!(objects(&[option.to_owned()], &env).unwrap().is_empty());
		}
		for option in ["--", "-L", "--library-path", "-o", "--output"] {
			let flag = format!("-Wl,{option},--tg-linker-wrapper-args=[]");
			assert_eq!(objects(&[flag], &env).unwrap().len(), 2);
		}
	}

	#[test]
	fn diagnostics_omit_payloads() {
		let cli = [
			"-Xlinker".to_owned(),
			"--tg-linker-wrapper-args=SECRET_MARKER".to_owned(),
		];
		let error = objects(&cli, &BTreeMap::new()).unwrap_err().to_string();
		assert!(error.contains("invalid control"));
		assert!(!error.contains("SECRET_MARKER"));
	}
}
