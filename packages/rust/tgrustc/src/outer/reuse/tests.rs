use super::*;

#[test]
fn only_an_exact_match_reuses_the_command_input() {
	let tmp = tempfile::tempdir().unwrap();
	let output = tmp.path().canonicalize().unwrap().join("build/lib/abc/out");
	fs::create_dir_all(&output).unwrap();
	let name = "libexample.rmeta";
	let path = output.join(name);
	let source = tg::Directory::builder().build();
	let reference = tg::Reference::with_object(source.id().into());
	let dep = tg::file::Dependency(tg::Referent::with_node(Some(source.into())));
	let file = tg::File::builder()
		.contents("contents")
		.dependencies([(reference.clone(), Some(dep))])
		.build()
		.unwrap();
	let directory = tg::Directory::builder().entry(name, file).build();
	let template = tg::Template::builder()
		.string("dependency=")
		.artifact(directory.clone())
		.build();
	let command = tg::Command::builder()
		.executable(tg::File::with_contents("compiler"))
		.arg("-L")
		.arg(tg::command::Value::String(template.into()))
		.build()
		.unwrap();
	let process = tg::process::Id::new();
	let data = command.state().object().unwrap().unwrap_command().to_data();
	let inputs = command_directories(&data, &process).unwrap();
	let paths = [(name.to_owned(), path.clone())];
	fs::write(&path, "contents").unwrap();
	assert!(find(&inputs, &paths).is_none());
	let write = |reference| {
		tg::file::xattrs::write_dependencies(
			&path,
			&[reference],
			tg::file::xattrs::Options::default(),
		)
		.unwrap();
	};
	write(reference);
	let matched = find(&inputs, &paths).unwrap();
	assert_eq!(matched.id(), directory.id());
	assert_eq!(matched.state().ancestors(), [tg::Id::from(process)]);
	assert!(find(&Directories::default(), &paths).is_none());
	assert!(find(&inputs, &[("other.rmeta".to_owned(), path.clone())]).is_none());
	assert!(
		find(
			&inputs,
			&[paths[0].clone(), ("other.rlib".to_owned(), path.clone())]
		)
		.is_none()
	);
	fs::write(&path, "modified").unwrap();
	assert!(find(&inputs, &paths).is_none());
	fs::write(&path, "contents").unwrap();
	fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
	assert!(find(&inputs, &paths).is_none());
	fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
	let other = tg::Directory::builder()
		.entry("other", tg::File::with_contents("other"))
		.build();
	write(tg::Reference::with_object(other.id().into()));
	assert!(find(&inputs, &paths).is_none());
	assert_eq!(inputs.reused.get(), 1);
}

#[test]
fn only_a_process_can_be_suggested_by_an_extern() {
	let tmp = tempfile::tempdir().unwrap();
	let file = tmp.path().join("libtest.rmeta");
	let args = Args::parse(
		[
			"rustc".to_owned(),
			format!("--extern=example={}", file.display()),
		]
		.into_iter(),
	)
	.unwrap();
	assert!(candidate(&args).is_none());
	let write = |id: &str| {
		xattr::set(tmp.path(), PRODUCER, format!("5 {id}").as_bytes()).unwrap();
	};
	write("invalid");
	assert!(candidate(&args).is_none());
	write(&tg::Directory::builder().build().id().to_string());
	assert!(candidate(&args).is_none());
	let process = tg::process::Id::new();
	write(&process.to_string());
	assert_eq!(candidate(&args), Some((process, file.as_path())));
}
