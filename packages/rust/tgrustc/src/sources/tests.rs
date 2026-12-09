use {
	super::{Sources, dependencies, insert_env, write},
	std::collections::BTreeMap,
	tangram_client::prelude::*,
};

fn source(name: &str) -> (String, tg::Artifact) {
	let file = tg::File::with_contents(name.to_owned());
	let entries = BTreeMap::from([(name.to_owned(), file.into())]);
	let artifact = tg::Artifact::from(tg::Directory::with_entries(entries));
	(artifact.id().to_string(), artifact)
}

#[test]
fn a_dependent_reads_the_sources_that_its_dependencies_recorded() {
	let temp = tempfile::tempdir().unwrap();
	let first = Sources::from([source("a"), source("b")]);
	let second = Sources::from([source("b"), source("c")]);
	write(temp.path(), "libfirst-abc", &first).unwrap();
	write(temp.path(), "libsecond-def", &second).unwrap();
	let externs = [
		format!("first={}", temp.path().join("libfirst-abc.rmeta").display()),
		format!(
			"second={}",
			temp.path().join("libsecond-def.rlib").display()
		),
	];
	let sources = dependencies(externs.iter().map(String::as_str));
	let expected = Sources::from([source("a"), source("b"), source("c")]);
	assert_eq!(
		sources.keys().collect::<Vec<_>>(),
		expected.keys().collect::<Vec<_>>()
	);
}

#[test]
fn a_dependent_does_not_read_the_sources_of_a_procedural_macro() {
	let temp = tempfile::tempdir().unwrap();
	write(temp.path(), "libmacros-abc", &Sources::from([source("a")])).unwrap();
	let value = format!("macros={}", temp.path().join("libmacros-abc.so").display());
	assert!(dependencies([value.as_str()]).is_empty());
}

#[test]
fn a_dependency_without_a_record_has_no_sources() {
	let temp = tempfile::tempdir().unwrap();
	let value = format!("first={}", temp.path().join("libfirst-abc.rmeta").display());
	assert!(dependencies([value.as_str(), "proc_macro"]).is_empty());
}

#[test]
fn the_environment_names_every_source() {
	let sources = Sources::from([source("a"), source("b")]);
	let mut env = tg::value::Map::new();
	insert_env(&mut env, &sources);
	let tg::Value::Template(template) = &env["TGRUSTC_DEPENDENCY_SOURCES_0"] else {
		panic!("expected a template");
	};
	let artifacts = template
		.components
		.iter()
		.filter(|component| matches!(component, tg::template::Component::Artifact(_)))
		.count();
	assert_eq!(artifacts, 2);
	assert_eq!(env.len(), 1);
}

#[test]
fn a_compilation_without_dependency_sources_has_no_variable() {
	let mut env = tg::value::Map::new();
	insert_env(&mut env, &Sources::new());
	assert!(env.is_empty());
}
