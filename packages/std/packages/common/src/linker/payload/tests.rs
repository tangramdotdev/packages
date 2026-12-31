use super::*;

#[test]
fn inline_artifact_contents_remain_available() {
	let parsed = args(r#"[tg.template(tg.file("inline payload"))]"#).unwrap();
	let mut objects = parsed[0].objects();
	for value in [
		r#"tg.file("inline payload")"#,
		r#"tg.template(tg.file("inline payload"))"#,
		r#"tg.mutation({"kind":"set","value":tg.file("inline payload")})"#,
		r#"tg.mutation({"kind":"set_if_unset","value":tg.file("inline payload")})"#,
		r#"tg.mutation({"kind":"prefix","template":tg.template(tg.file("inline payload"))})"#,
		r#"tg.mutation({"kind":"suffix","template":tg.template(tg.file("inline payload"))})"#,
	] {
		let parsed = env(&format!(
			"tg.mutation({{\"kind\":\"set\",\"value\":{{\"FILE\":{value}}}}})"
		))
		.unwrap();
		let dependencies = parsed.objects();
		assert_eq!(dependencies.len(), 1);
		objects.extend(dependencies);
	}
	for object in objects {
		let object = object.state().object().expect("expected the inline file");
		let file = object.try_unwrap_file().unwrap();
		let tg::file::Object::Node(file) = file.as_ref() else {
			panic!("expected a file node");
		};
		let object = file
			.contents
			.state()
			.object()
			.expect("expected the inline contents");
		let blob = object.try_unwrap_blob().unwrap();
		let tg::blob::Object::Leaf(leaf) = blob.as_ref() else {
			panic!("expected a blob leaf");
		};
		assert_eq!(leaf.bytes.as_ref(), b"inline payload");
	}
}

#[tokio::test]
async fn repeated_artifacts_share_one_manifest_dependency() {
	let id = tg::File::with_contents("payload").id();
	let raw = format!(r#"[tg.template({id}),tg.template(tg.file("payload"),"/subpath")]"#);
	let mut args = args(&raw).unwrap();
	let mut env = env(&format!(
		r#"tg.mutation({{"kind":"set","value":{{"ARTIFACT":{id}}}}})"#
	))
	.unwrap();
	crate::linker::bind(&mut args, Some(&mut env))
		.await
		.unwrap();
	assert!(
		args.iter()
			.flat_map(tg::Template::objects)
			.chain(env.objects())
			.all(|o| o.state().object().is_some())
	);
	let manifest = crate::Manifest {
		args: Some(args),
		env: Some(env),
		executable: crate::manifest::Executable::Content(tg::Template::from("echo")),
		interpreter: None,
	};

	// Keep the inline file even when the first reference names it by ID.
	let reference = tg::Reference::with_object(id.into());
	let dependencies = manifest.dependencies();
	assert_eq!(dependencies.len(), 1);
	let dependency = dependencies[&reference].as_ref().unwrap();
	let object = dependency.0.node.as_ref().unwrap();
	assert!(object.state().object().is_some());

	// Check that the same dependency survives a round trip through the wrapper.
	let output = tempfile::NamedTempFile::new().unwrap();
	std::fs::copy(std::env::current_exe().unwrap(), output.path()).unwrap();
	manifest.write_to_path(output.path());
	let restored = crate::Manifest::read_from_path(output.path())
		.unwrap()
		.unwrap();
	let dependencies = restored.dependencies();
	assert_eq!(dependencies.len(), 1);
	assert!(dependencies.contains_key(&reference));
}

#[test]
fn complete_payloads_and_runtime_types() {
	for text in [
		"[]",
		" \t\r\n[tg.template(\"hello, world=1\")]\r\n",
		r#"[tg.template("quote\"\\])}")]"#,
	] {
		assert!(args(text).is_ok(), "{text}");
	}
	for text in [
		"",
		"[",
		"[] []",
		"[] marker",
		"[]\u{a0}",
		"[\"string\"]",
		"[tg.template(1)]",
		r#"[tg.template(tg.placeholder("unresolved"))]"#,
		r#"[tg.template(tg.secret("group/secrets/key"))]"#,
		"[tg.template(\"unterminated)]",
	] {
		assert!(args(text).is_err(), "{text}");
	}
	for text in [
		r#"tg.mutation({"kind":"unset"})"#,
		r#"tg . mutation ( {"kind":"set","value":{}} )"#,
		r#"tg.mutation({"kind":"set","value":{"A":null,"B":true,"C":1,"D":"s","E":tg.template("t")}})"#,
		r#"tg.mutation({"kind":"set","value":{"A":tg.mutation({"kind":"set_if_unset","value":"a"}),"B":tg.mutation({"kind":"append","values":["a","b"]}),"C":tg.mutation({"kind":"prepend","values":[]}),"D":tg.mutation({"kind":"prefix","template":tg.template("p")}),"E":tg.mutation({"kind":"suffix","template":tg.template("s"),"separator":":"}),"F":tg.mutation({"kind":"unset"})}})"#,
	] {
		assert!(env(text).is_ok(), "{text}");
	}
	for value in [
		"[]",
		"{}",
		"tg.mutation({\"kind\":\"merge\",\"value\":{}})",
		"tg.mutation({\"kind\":\"append\",\"values\":[1]})",
		"tg.mutation({\"kind\":\"set\",\"value\":[]})",
		r#"tg.template(tg.placeholder("unresolved"))"#,
		r#"tg.secret("group/secrets/key")"#,
		r#"tg.template(tg.secret("group/secrets/key"))"#,
		r#"tg.mutation({"kind":"suffix","template":tg.template(tg.placeholder("unresolved"))})"#,
	] {
		assert!(
			env(&format!(
				"tg.mutation({{\"kind\":\"set\",\"value\":{{\"KEY\":{value}}}}})"
			))
			.is_err()
		);
	}
	for text in [
		r#"tg.mutation({"kind":"prepend","values":[]})"#,
		r#"tg.mutation({"kind":"set","value":[]})"#,
		r#"tg.mutation({"kind":"unset"}) {}"#,
		r#"tg.mutation({"kind":"unset"}])"#,
	] {
		assert!(env(text).is_err(), "{text}");
	}
}
