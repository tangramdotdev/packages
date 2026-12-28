use {
	super::{
		DyLdInterpreter, Executable, Interpreter, LdLinuxInterpreter, LdMuslInterpreter, Manifest,
		NormalInterpreter,
	},
	std::collections::BTreeMap,
	tangram_client::prelude::*,
};

#[test]
fn dependencies_include_every_manifest_field() {
	for manifest in manifests() {
		let dependencies = manifest.dependencies();
		let mut expected = vec![
			"executable",
			"argument",
			"environment",
			"environment template",
		];
		match &manifest.interpreter {
			Some(Interpreter::Normal(_)) => {
				expected.extend(["interpreter", "interpreter argument"]);
			},
			Some(Interpreter::LdLinux(_) | Interpreter::LdMusl(_)) => {
				expected.extend(["interpreter", "interpreter argument", "library", "preload"]);
			},
			Some(Interpreter::DyLd(_)) => expected.extend(["library", "preload"]),
			None => {},
		}
		assert_eq!(dependencies.len(), expected.len());
		for name in expected {
			let id = tg::File::with_contents(name).id();
			assert!(
				dependencies.contains_key(&tg::Reference::with_object(id.into())),
				"missing {name}"
			);
		}
	}
}

#[test]
fn wrapper_manifest_json_round_trips() {
	let json = r#"{
		"interpreter": {
			"kind": "ld-linux",
			"path": {"components": [{"kind": "string", "value": "/lib/ld.so"}]},
			"libraryPaths": [{"components": [{"kind": "string", "value": "/lib"}]}]
		},
		"executable": {"kind": "address", "value": 4096},
		"env": {"kind": "unset"}
	}"#;
	let expected: deser_value::Value = deser_json::from_str(json).unwrap();
	let manifest = Manifest::try_from_data(deser_json::from_str(json).unwrap()).unwrap();
	let actual = deser_value::to_value(&manifest.to_data()).unwrap();
	assert_eq!(actual, expected);
}

#[tokio::test]
async fn serialized_manifests_restore_dependency_handles() {
	tg::init().unwrap();
	for manifest in manifests() {
		let wrapper = tg::File::builder()
			.contents("wrapper")
			.dependencies(manifest.dependencies())
			.build()
			.unwrap();
		let json = deser_json::to_string(&manifest.to_data()).unwrap();
		let mut restored = Manifest::try_from_data(deser_json::from_str(&json).unwrap()).unwrap();
		restored.resolve_from_file(&wrapper).await.unwrap();
		assert_eq!(deser_json::to_string(&restored.to_data()).unwrap(), json);
		let expected = manifest.dependencies();
		let actual = restored.dependencies();
		assert_eq!(
			actual.keys().collect::<Vec<_>>(),
			expected.keys().collect::<Vec<_>>()
		);
		for (reference, dependency) in actual {
			let file = dependency
				.unwrap()
				.0
				.node
				.unwrap()
				.try_unwrap_file()
				.unwrap();
			let original = expected[&reference]
				.as_ref()
				.unwrap()
				.0
				.node
				.as_ref()
				.unwrap()
				.clone()
				.try_unwrap_file()
				.unwrap();
			// Rebuilding must use the dependency's in-memory object, not a fresh handle from its ID.
			assert!(std::sync::Arc::ptr_eq(
				&file.object().await.unwrap(),
				&original.object().await.unwrap(),
			));
		}
	}
}

#[tokio::test]
async fn serialized_manifests_restore_missing_dependencies() {
	tg::init().unwrap();
	for manifest in manifests() {
		let expected = manifest.dependencies();
		for retained in [0, 1] {
			let dependencies = expected
				.iter()
				.take(retained)
				.map(|(key, value)| (key.clone(), value.clone()))
				.collect::<BTreeMap<_, _>>();
			let wrapper = tg::File::builder()
				.contents("wrapper without complete dependency metadata")
				.dependencies(dependencies)
				.build()
				.unwrap();
			let json = deser_json::to_string(&manifest.to_data()).unwrap();
			let mut restored =
				Manifest::try_from_data(deser_json::from_str(&json).unwrap()).unwrap();
			restored.resolve_from_file(&wrapper).await.unwrap();
			assert_eq!(deser_json::to_string(&restored.to_data()).unwrap(), json);
			let actual = restored.dependencies();
			assert_eq!(
				actual.keys().collect::<Vec<_>>(),
				expected.keys().collect::<Vec<_>>()
			);
			for (reference, dependency) in expected.iter().take(retained) {
				let original = dependency.as_ref().unwrap().0.node.as_ref().unwrap();
				let recovered = actual[reference].as_ref().unwrap().0.node.as_ref().unwrap();
				let original = original.clone().try_unwrap_file().unwrap();
				let recovered = recovered.clone().try_unwrap_file().unwrap();
				assert!(std::sync::Arc::ptr_eq(
					&original.object().await.unwrap(),
					&recovered.object().await.unwrap(),
				));
			}
		}
	}
}

#[test]
fn serialized_manifests_omit_module_locations_and_ancestors() {
	let source = tg::module::Source::Path("tangram.ts".into());
	let mut module = tg::Module {
		kind: tg::module::Kind::TypeScript,
		referent: tg::Referent::with_node(source),
	};
	let expected = module.to_data();
	let remote = tg::location::Remote {
		name: "test".into(),
		region: None,
	};
	module.referent.options.ancestors = vec![tg::directory::Id::new(b"root").into()];
	module.referent.options.location = Some(tg::Location::Remote(remote));
	let manifest = Manifest {
		args: None,
		env: Some(tg::Mutation::Set {
			value: Box::new(tg::Value::Module(module)),
		}),
		executable: Executable::Content(tg::Template::from("echo")),
		interpreter: None,
	};

	let Some(tg::mutation::Data::Set { value }) = manifest.to_data().env else {
		panic!("expected an environment mutation");
	};
	assert_eq!(*value, tg::value::Data::Module(expected));
}

fn template(name: &str) -> tg::Template {
	crate::template_from_artifact(tg::File::with_contents(name).into())
}

fn manifests() -> Vec<Manifest> {
	let interpreters = [
		None,
		Some(Interpreter::Normal(NormalInterpreter {
			path: template("interpreter"),
			args: vec![template("interpreter argument")],
		})),
		Some(Interpreter::LdLinux(LdLinuxInterpreter {
			path: template("interpreter"),
			args: Some(vec![template("interpreter argument")]),
			library_paths: Some(vec![template("library")]),
			preloads: Some(vec![template("preload")]),
		})),
		Some(Interpreter::LdMusl(LdMuslInterpreter {
			path: template("interpreter"),
			args: Some(vec![template("interpreter argument")]),
			library_paths: Some(vec![template("library")]),
			preloads: Some(vec![template("preload")]),
		})),
		Some(Interpreter::DyLd(DyLdInterpreter {
			library_paths: Some(vec![template("library")]),
			preloads: Some(vec![template("preload")]),
		})),
	];
	interpreters
		.into_iter()
		.map(|interpreter| {
			let argument = template("argument");
			Manifest {
				interpreter,
				executable: Executable::Path(template("executable")),
				args: Some(vec![argument.clone(), argument]),
				env: Some(tg::Mutation::Merge {
					value: BTreeMap::from([(
						"files".into(),
						tg::Value::Array(vec![
							tg::File::with_contents("environment").into(),
							template("environment template").into(),
						]),
					)]),
				}),
			}
		})
		.collect()
}
