// The early report of a compilation's metadata. Cargo starts a crate's dependents as soon as rustc reports that it wrote the crate's metadata, before rustc generates code. Without this report, a sandboxed compilation reports its metadata only when the whole compilation finishes. The driver checks in the metadata as soon as rustc writes it and reports it on the process's own stdout, and the proxy materializes the metadata and passes the report to Cargo while the compilation runs.

use std::{
	collections::BTreeSet,
	fmt::Write as _,
	path::{Path, PathBuf},
};
use tangram_client::prelude::*;

#[cfg(test)]
mod tests;

// The first field of the line that reports the metadata.
const PREFIX: &str = "tgrustc-metadata";

// The value of the last field when the driver does not know which variables the compilation reads.
const UNKNOWN: &str = "?";

// The metadata that a compilation wrote, and the variables that the compilation reads, as its dependency information names them, or nothing if it is not known.
#[derive(Debug, PartialEq)]
pub struct Report {
	pub artifact: tg::Referent<tg::artifact::Id>,
	pub env: Option<BTreeSet<String>>,
	pub name: String,
}

// The artifact that a line of rustc's JSON output reports, and the kind of the artifact, such as `metadata` or `dep-info`.
pub fn notification(line: &[u8]) -> Option<(PathBuf, &str)> {
	let line = std::str::from_utf8(line).ok()?.trim_end();
	let rest = line.strip_prefix(r#"{"$message_type":"artifact","artifact":""#)?;
	let (path, rest) = rest.split_once(r#"","emit":""#)?;
	let emit = rest.strip_suffix(r#""}"#)?;
	// Read only a path without escapes, which is every path in the sandbox's output directory.
	if path.contains(['\\', '"']) {
		return None;
	}
	Some((PathBuf::from(path), emit))
}

impl Report {
	// Format the report as a line.
	#[must_use]
	pub fn line(&self) -> Option<String> {
		let env = match &self.env {
			Some(env) => {
				// Report a name that the line cannot hold as unknown.
				if env
					.iter()
					.any(|name| name.is_empty() || name.contains([' ', '\t', '\n']))
				{
					UNKNOWN.to_owned()
				} else {
					env.iter().cloned().collect::<Vec<_>>().join(" ")
				}
			},
			None => UNKNOWN.to_owned(),
		};
		if self.name.contains(['\t', '\n', '/']) {
			return None;
		}
		Some(format!(
			"{PREFIX}\t{}\t{}\t{env}\n",
			self.name, self.artifact
		))
	}

	// Parse a line that `line` formatted.
	#[must_use]
	pub fn parse(line: &str) -> Option<Self> {
		let mut fields = line.trim_end_matches('\n').split('\t');
		if fields.next()? != PREFIX {
			return None;
		}
		let name = fields.next()?.to_owned();
		let artifact = fields.next()?.parse().ok()?;
		let env = fields.next()?;
		if fields.next().is_some() || name.is_empty() || name.contains('/') {
			return None;
		}
		let env = (env != UNKNOWN).then(|| {
			env.split(' ')
				.filter(|name| !name.is_empty())
				.map(ToOwned::to_owned)
				.collect()
		});
		Some(Self {
			artifact,
			env,
			name,
		})
	}
}

// Format the line of rustc's JSON output that tells Cargo that the metadata at a path is ready.
#[must_use]
pub fn metadata_notification(path: &Path) -> String {
	let mut escaped = String::new();
	for c in path.to_string_lossy().chars() {
		match c {
			'"' => escaped.push_str("\\\""),
			'\\' => escaped.push_str("\\\\"),
			c if u32::from(c) < 0x20 => {
				let _ = write!(escaped, "\\u{:04x}", u32::from(c));
			},
			c => escaped.push(c),
		}
	}
	format!(r#"{{"$message_type":"artifact","artifact":"{escaped}","emit":"metadata"}}"#)
}

// Whether a line of rustc's JSON output reports metadata.
#[must_use]
pub fn is_metadata_notification(line: &[u8]) -> bool {
	notification(line).is_some_and(|(_, emit)| emit == "metadata")
}
