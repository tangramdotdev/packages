use {
	super::{dependency_source, is_library_output, output_directory},
	tangram_client::prelude::*,
};

#[test]
fn dependency_source_requires_a_command_input() {
	let source = tg::Artifact::from(tg::Directory::builder().build());
	let template = tg::Template::builder()
		.artifact(source.clone())
		.string("/src/lib.rs")
		.build();
	let path = tg::command::Value::String(format!("/store/{}/src/lib.rs", source.id()).into());
	assert!(dependency_source(&[path]).is_none());
	let arg = tg::command::Value::String(template.into());
	assert_eq!(dependency_source(&[arg]).unwrap().id(), source.id());
}

#[test]
fn library_outputs_are_metadata_and_libraries() {
	for (name, expected) in [
		("libtracing-0123.rmeta", true),
		("libtracing-0123.rlib", true),
		("tracing-0123.d", false),
		("libmacros-0123.so", false),
		("build_script_build-0123", false),
	] {
		assert_eq!(is_library_output(name), expected, "{name}");
	}
}

#[test]
fn generated_directory_requires_a_command_input() {
	let directory = tg::Artifact::from(tg::Directory::builder().build());
	let path = tg::command::Value::String(format!("/store/{}", directory.id()).into());
	assert!(output_directory(&path).is_none());
	let template = tg::Template::builder().artifact(directory.clone()).build();
	let input = tg::command::Value::String(template.into());
	assert_eq!(output_directory(&input).unwrap().id(), directory.id());
}
