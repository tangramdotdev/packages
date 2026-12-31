use super::*;

#[test]
fn nested_references_require_inputs() {
	let id: tg::object::Id = tg::Directory::with_entries(BTreeMap::new()).id().into();
	for text in [
		format!(r#"tg.directory({{"entry":tg.symlink({id})}})"#),
		format!(r#"tg.directory({{"children":[{{"directory":{id},"count":1,"last":"x"}}]}})"#),
		format!(r#"tg.file({{"contents":"x","dependencies":{{"input":{id}}}}})"#),
	] {
		let (_, needed) = collect(text.parse::<tg::Value>().unwrap().objects());
		assert_eq!(needed, BTreeSet::from([id.clone()]));
	}
}
