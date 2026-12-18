use super::*;

#[test]
fn references_outside_the_proxys_installation() {
	let id = tg::File::with_contents("file").id().to_string();
	let pattern = artifact_reference_pattern(Path::new("/usr/bin/tgcc")).unwrap();
	for installation in ["/opt/tangram", "/var/lib/tangram"] {
		for directory in ["store", "checkouts"] {
			let reference = format!("{installation}/{directory}/{id}");
			let arg = format!("-Wl,-rpath,{reference}/lib");
			assert_eq!(pattern.find(&arg).unwrap().as_str(), reference);
		}
	}
	assert!(
		pattern
			.find(&format!("/var/lib/unrelated/store/{id}"))
			.is_none()
	);
}

#[test]
fn references_in_the_proxys_installation() {
	let id = tg::File::with_contents("file").id().to_string();
	for installation in ["/var/lib/tangram", "/home/user/custom data"] {
		for directory in ["store", "checkouts"] {
			let executable = PathBuf::from(format!("{installation}/{directory}/{id}"));
			let pattern = artifact_reference_pattern(&executable).unwrap();
			let reference = format!("{installation}/store/{id}");
			let arg = format!("linker={reference}");
			assert_eq!(pattern.find(&arg).unwrap().as_str(), reference);
			assert!(pattern.find(&format!("/unrelated/store/{id}")).is_none());
		}
	}
}
