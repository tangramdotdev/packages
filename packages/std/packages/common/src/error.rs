use {
	anstream::eprintln, crossterm::style::Stylize as _, std::fmt::Write as _,
	tangram_client::prelude::*, tangram_either::Either,
};

/// Print the error, its sources, and their locations and diagnostics.
pub fn print_error(error: tg::Error) {
	let mut stack = vec![tg::Named::with_node(error)];

	while let Some(named_error) = stack.pop() {
		let error_handle = &named_error.node;

		// Get the object from the handle.
		let Some(error) = error_handle.state().object().map(|o| o.unwrap_error()) else {
			eprintln!("{} {}", "->".red(), error_handle.id());
			continue;
		};

		// Print the message.
		let message = error.message.as_deref().unwrap_or("an error occurred");
		eprintln!("{} {}", "->".red(), message.replace('\n', "\n   "));

		// Print the values.
		for (key, value) in &error.values {
			eprintln!("   {key} = {value}");
		}

		// Print the location.
		if let Some(location) = &error.location {
			let mut location = location.clone();
			if let tg::error::File::Module(module) = &mut location.file {
				module.referent.options.inherit_name(&named_error.name);
			}
			print_error_location(&location);
		}

		// Print the stack.
		if let Some(error_stack) = &error.stack {
			for loc in error_stack {
				let mut location = loc.clone();
				if let tg::error::File::Module(module) = &mut location.file {
					module.referent.options.inherit_name(&named_error.name);
				}
				print_error_location(&location);
			}
		}

		// Print the diagnostics.
		if let Some(diagnostics) = &error.diagnostics {
			for diag in diagnostics {
				let mut diagnostic = diag.clone();
				if let Some(location) = &mut diagnostic.location {
					location
						.module
						.referent
						.options
						.inherit_name(&named_error.name);
				}
				let severity = match diagnostic.severity {
					tg::diagnostic::Severity::Error => "error",
					tg::diagnostic::Severity::Warning => "warning",
					tg::diagnostic::Severity::Info => "info",
					tg::diagnostic::Severity::Hint => "hint",
				};
				eprintln!("{} {}", severity, diagnostic.message);
				if let Some(location) = &diagnostic.location {
					print_location(&location.module, &location.range);
				}
			}
		}

		// Add the source to the stack.
		if let Some(source) = &error.source {
			let source_handle = match &source.node {
				Either::Left(object) => tg::Error::with_object(object.as_ref().clone()),
				Either::Right(handle) => (**handle).clone(),
			};
			let mut named_source = tg::Named::new(source_handle, source.name.clone());
			named_source.inherit(&named_error);
			stack.push(named_source);
		}
	}
}

fn print_error_location(location: &tg::error::Location) {
	match &location.file {
		tg::error::File::Internal(path) => {
			eprintln!(
				"   internal:{}:{}:{}",
				path.display(),
				location.range.start.line + 1,
				location.range.start.character + 1
			);
		},
		tg::error::File::Module(module) => {
			print_location(module, &location.range);
		},
	}
}

fn print_location(module: &tg::Module, range: &tg::Range) {
	match &module.referent.node {
		tg::module::Source::Path(path) => {
			eprint!(
				"   {}:{}:{}",
				path.display(),
				range.start.line + 1,
				range.start.character + 1,
			);
			eprintln!();
		},
		tg::module::Source::Edge(_edge) => {
			let mut title = String::new();
			if let Some(tag) = module.referent.tag() {
				write!(title, "{tag}").unwrap();
				if let Some(path) = module.referent.path() {
					write!(title, ":{}", path.display()).unwrap();
				}
			} else if let Some(path) = module.referent.path() {
				if path
					.components()
					.next()
					.is_some_and(|component| matches!(component, std::path::Component::Normal(_)))
				{
					write!(title, "./").unwrap();
				}
				write!(title, "{}", path.display()).unwrap();
			} else {
				write!(title, "<unknown>").unwrap();
			}
			eprint!(
				"   {title}:{}:{}",
				range.start.line + 1,
				range.start.character + 1,
			);
			eprintln!();
		},
	}
}
