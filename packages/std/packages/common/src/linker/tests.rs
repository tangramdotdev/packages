use super::*;

#[test]
fn nested_inputs_are_bound_without_looking_up_parsed_ids() {
	let input: tg::Object = tg::File::with_contents("external").into();
	let id = input.id();
	for text in [
		format!(r#"tg.directory({{"entry":tg.symlink({id})}})"#),
		format!(r#"tg.file({{"contents":"x","dependencies":{{"input":{id}}}}})"#),
	] {
		let object = text
			.parse::<tg::Value>()
			.unwrap()
			.try_unwrap_object()
			.unwrap();
		let root = object.id();
		let (inline, needed) = collect(vec![object]);
		assert_eq!(needed, BTreeSet::from([id.clone()]));
		assert!(bind_object(&root, &inline, &mut Objects::new()).is_err());
		let mut inputs = Objects::from([(id.clone(), input.clone())]);
		let bound = bind_object(&root, &inline, &mut inputs).unwrap();
		assert_eq!(root, bound.id());
		assert!(complete(&bound));
	}
}

#[tokio::test]
async fn inline_environment_satisfies_an_argument_reference() {
	let id = tg::File::with_contents("shared").id();
	let mut args = payload::args(&format!("[tg.template({id})]")).unwrap();
	let mut env =
		payload::env(r#"tg.mutation({"kind":"set","value":{"A":tg.file("shared")}})"#).unwrap();
	bind(&mut args, Some(&mut env)).await.unwrap();
	assert!(complete(&args[0].objects()[0]));
}
