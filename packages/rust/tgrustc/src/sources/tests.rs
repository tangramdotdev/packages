use {
	super::{Sources, dependencies, insert_env, is_upstream, recorded, write},
	std::{collections::BTreeMap, path::Path},
	tangram_client::prelude::*,
};

fn source(name: &str) -> (String, tg::Artifact) {
	let file = tg::File::with_contents(name.to_owned());
	let entries = BTreeMap::from([(name.to_owned(), file.into())]);
	let artifact = tg::Artifact::from(tg::Directory::with_entries(entries));
	(artifact.id().to_string(), artifact)
}

fn artifacts(env: &tg::value::Map, name: &str) -> usize {
	let tg::Value::Template(template) = &env[name] else {
		panic!("expected a template");
	};
	template
		.components
		.iter()
		.filter(|component| matches!(component, tg::template::Component::Artifact(_)))
		.count()
}

#[test]
fn a_dependent_reads_the_sources_that_its_dependencies_recorded() {
	let temp = tempfile::tempdir().unwrap();
	let first = Sources::from([source("a"), source("b")]);
	let second = Sources::from([source("b"), source("c")]);
	let third = Sources::from([source("d")]);
	write(temp.path(), "libfirst-abc", &first).unwrap();
	write(temp.path(), "libsecond-def", &second).unwrap();
	write(temp.path(), "libthird", &third).unwrap();
	let externs = [
		format!("first={}", temp.path().join("libfirst-abc.rmeta").display()),
		format!(
			"second={}",
			temp.path().join("libsecond-def.rlib").display()
		),
		format!("third={}", temp.path().join("libthird.so").display()),
	];
	let sources = dependencies(externs.iter().map(String::as_str)).unwrap();
	let expected = Sources::from([source("a"), source("b"), source("c"), source("d")]);
	assert_eq!(
		sources.keys().collect::<Vec<_>>(),
		expected.keys().collect::<Vec<_>>()
	);
}

#[test]
fn a_dependent_reads_a_record_beside_a_path_with_a_comma() {
	let temp = tempfile::tempdir().unwrap();
	let directory = temp.path().join("one, two");
	write(&directory, "libfirst-abc", &Sources::from([source("a")])).unwrap();
	let value = format!(
		"noprelude:first={}",
		directory.join("libfirst-abc.rmeta").display()
	);
	assert_eq!(dependencies([value.as_str()]).unwrap().len(), 1);
}

#[test]
fn a_procedural_macro_records_no_sources() {
	let dependencies = Sources::from([source("a")]);
	let (_, own) = source("b");
	assert!(recorded(&dependencies, Some(&own), true).is_empty());
	assert_eq!(recorded(&dependencies, Some(&own), false).len(), 2);
	assert_eq!(recorded(&dependencies, None, false).len(), 1);
}

#[test]
fn a_dependency_without_a_record_has_no_sources() {
	let temp = tempfile::tempdir().unwrap();
	let value = format!("first={}", temp.path().join("libfirst-abc.rmeta").display());
	let sources = dependencies([value.as_str(), "proc_macro"]).unwrap();
	assert_eq!(sources.len(), 0);
}

#[test]
fn a_crate_is_upstream_only_outside_of_the_cargo_source_with_capped_lints() {
	let source = Path::new("/work/source");
	for (caps_lints, manifest, source, expected) in [
		(true, Some("/registry/foo-1.0.0"), Some(source), true),
		(false, Some("/registry/foo-1.0.0"), Some(source), false),
		(true, Some("/work/source/packages/foo"), Some(source), false),
		(true, Some("/work/source"), Some(source), false),
		(true, None, Some(source), false),
		(true, Some("/registry/foo-1.0.0"), None, false),
	] {
		let manifest = manifest.map(Path::new);
		assert_eq!(
			is_upstream(caps_lints, manifest, source),
			expected,
			"{caps_lints} {manifest:?} {source:?}"
		);
	}
}

#[test]
fn the_environment_names_every_source() {
	let sources = Sources::from([source("a"), source("b")]);
	let mut env = tg::value::Map::new();
	insert_env(&mut env, &sources);
	assert_eq!(artifacts(&env, "TGRUSTC_DEPENDENCY_SOURCES_0"), 2);
	assert_eq!(env.len(), 1);
}

#[test]
fn a_compilation_without_dependency_sources_has_no_variable() {
	let mut env = tg::value::Map::new();
	insert_env(&mut env, &Sources::new());
	assert!(env.is_empty());
}
