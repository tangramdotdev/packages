use super::{Report, is_metadata_notification, metadata_notification, notification};
use std::{collections::BTreeSet, path::Path};
use tangram_client::prelude::*;

#[test]
fn notifications_name_the_artifact_and_its_kind() {
	let line =
		br#"{"$message_type":"artifact","artifact":"/output/build/liba-1.rmeta","emit":"metadata"}
"#;
	let (path, emit) = notification(line).unwrap();
	assert_eq!(path, Path::new("/output/build/liba-1.rmeta"));
	assert_eq!(emit, "metadata");
	assert!(is_metadata_notification(line));
	let dep_info =
		br#"{"$message_type":"artifact","artifact":"/output/build/a-1.d","emit":"dep-info"}"#;
	assert_eq!(notification(dep_info).unwrap().1, "dep-info");
	assert!(!is_metadata_notification(dep_info));
	for line in [
		&br#"{"$message_type":"diagnostic","message":"unused"}"#[..],
		br#"{"$message_type":"artifact","artifact":"/out\"put/a.rmeta","emit":"metadata"}"#,
		b"warning: unused",
		b"",
	] {
		assert_eq!(notification(line), None);
	}
}

#[test]
fn the_proxy_writes_a_notification_that_it_reads() {
	let line = metadata_notification(Path::new("/target/release/deps/liba-1.rmeta"));
	assert_eq!(
		line,
		r#"{"$message_type":"artifact","artifact":"/target/release/deps/liba-1.rmeta","emit":"metadata"}"#,
	);
	assert!(is_metadata_notification(line.as_bytes()));
	let escaped = metadata_notification(Path::new("/a \"b\"\\c\n"));
	assert_eq!(
		escaped,
		r#"{"$message_type":"artifact","artifact":"/a \"b\"\\c\u000a","emit":"metadata"}"#,
	);
}

#[test]
fn reports_round_trip() {
	let artifact = tg::Artifact::from(tg::File::with_contents("metadata")).id();
	let artifact = tg::Referent::with_node(artifact);
	for env in [
		None,
		Some(BTreeSet::new()),
		Some(BTreeSet::from(["A".to_owned(), "B_C".to_owned()])),
	] {
		let report = Report {
			artifact: artifact.clone(),
			env,
			name: "liba-1.rmeta".to_owned(),
		};
		let line = report.line().unwrap();
		assert_eq!(Report::parse(&line), Some(report));
	}
	let unknown = Report {
		artifact: artifact.clone(),
		env: Some(BTreeSet::from(["A B".to_owned()])),
		name: "liba-1.rmeta".to_owned(),
	};
	assert_eq!(Report::parse(&unknown.line().unwrap()).unwrap().env, None);
	let nested = Report {
		artifact,
		env: None,
		name: "deps/liba-1.rmeta".to_owned(),
	};
	assert_eq!(nested.line(), None);
	for line in [
		"",
		"tgrustc-metadata",
		"tgrustc-other\ta\tb\t?",
		"rustc output",
	] {
		assert_eq!(Report::parse(line), None);
	}
}
