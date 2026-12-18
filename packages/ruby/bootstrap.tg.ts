import * as std from "std" with { source: "../std" };

/** Source code for the version of Ruby to bootstrap. */
export async function source() {
	return await std.download
		.extractArchive({
			url: "https://cache.ruby-lang.org/pub/ruby/3.1/ruby-3.1.6.tar.gz",
			checksum:
				"sha256:0d0dafb859e76763432571a3109d1537d976266be3083445651dc68deed25c22",
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

/** Returns an older version of Ruby that is only used to bootstrap it. */
export async function ruby(host: string) {
	const build = await std.autotools.build({
		env: {
			CFLAGS: tg.Mutation.suffix("-std=gnu17", " "),
		},
		host,
		source: source(),
		phases: {
			// The bootstrap interpreter needs the standard library and extensions only.
			install: { args: ["INSTRUBY_OPTS=--exclude=bundled-gems"] },
			configure: {
				args: [
					"--disable-install-doc",
					// Skip fiddle ext: its bundled libffi-3.2.1 libtool is incompatible with dash.
					"--with-out-ext=fiddle",
				],
			},
		},
	});

	const rubylib = await libraryPath(build, "3.1.0");
	const unwrapped = build.get("bin/ruby").then(tg.File.expect);
	return tg.directory({
		["bin/ruby"]: std.wrap({
			executable: unwrapped,
			env: {
				RUBYLIB: tg.Mutation.suffix(rubylib, ":"),
				GEM_PATH: tg.Mutation.suffix(tg`${build}/lib/ruby/gems/3.1.0`, ":"),
			},
		}),
	});
}

/** Locate the platform directory that Ruby installed, including the Darwin version when present. */
export async function libraryPath(ruby: tg.Directory, version: string) {
	const lib = await ruby.get(`lib/ruby/${version}`).then(tg.Directory.expect);
	for await (const [platform, entry] of lib) {
		if (entry instanceof tg.Directory && (await entry.tryGet("rbconfig.rb"))) {
			const paths = ["site_ruby/", "vendor_ruby/", ""].flatMap((prefix) => [
				tg`${ruby}/lib/ruby/${prefix}${version}`,
				tg`${ruby}/lib/ruby/${prefix}${version}/${platform}`,
				...(prefix ? [tg`${ruby}/lib/ruby/${prefix}`] : []),
			]);
			return tg.Template.join(":", ...(await Promise.all(paths)));
		}
	}
	throw new Error("Could not find the installed Ruby configuration.");
}
