import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };

import * as libffi from "libffi" with { source: "../libffi.tg.ts" };
import * as gmp from "gmp" with { source: "../gmp" };
import * as libyaml from "libyaml" with { source: "../libyaml.tg.ts" };
import * as ncurses from "ncurses" with { source: "../ncurses.tg.ts" };
import * as openssl from "openssl" with { source: "../openssl.tg.ts" };
import * as readline from "readline" with { source: "../readline.tg.ts" };
import * as rust from "rust" with { source: "../rust" };
import * as zlib from "zlib-ng" with { source: "../zlib-ng.tg.ts" };

import * as bootstrap from "./bootstrap.tg.ts";

import skipUpdateGems from "./0001-skip-update-gems.patch" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://www.ruby-lang.org/",
	name: "ruby",
	license: "BSD-2-Clause",
	repository: "https://git.ruby-lang.org/ruby.git",
	run: "ruby",
	version: "4.0.6",
	tag: "ruby/4.0.6",
	provides: {
		binaries: [
			"bundle",
			"bundler",
			"erb",
			"gem",
			"irb",
			"racc",
			"rdoc",
			"ruby",
			"ri",
		],
	},
};

export async function source() {
	const { version } = metadata;
	const checksum =
		"sha256:837d299e8f7ddf2be31a229a7a7e019d354979825117989acb3b32b1a9be262a";
	const extension = ".tar.gz";
	const majorMinor = version.split(".").slice(0, 2).join(".");
	const url = `https://cache.ruby-lang.org/pub/ruby/${majorMinor}/ruby-${version}${extension}`;
	return std.download
		.extractArchive({ url, checksum })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		gmp: gmp.self,
		libffi: libffi.self,
		libyaml: libyaml.self,
		ncurses: ncurses.self,
		openssl: openssl.self,
		readline: readline.self,
		zlib: zlib.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg({ source: source() }, ...args);
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;
	const { build, host } = arg;
	const sourceDir = await std.patch(arg.source, skipUpdateGems, arg);
	const artifacts = await std.deps.artifacts(deps, arg);
	const { gmp: gmpArtifact, libyaml: libYamlArtifact } = artifacts;
	const tools = Object.values(artifacts).filter(
		(dep): dep is tg.Directory => dep !== undefined,
	);
	if (!arg.bootstrap) {
		// Ruby requires an existing interpreter to build.
		tools.push(
			await rust.self({ host: build, target: build }),
			await bootstrap.ruby(build),
		);
	}

	// Build ruby.
	const ruby = await std.autotools.build(
		{
			phases: {
				configure: {
					args: [
						// Skip documentation.
						"--disable-install-doc",
						// Enable optimized bignum.
						...(gmpArtifact ? [tg`--with-gmp-dir=${gmpArtifact}`] : []),
						// Required for `psych` to work with rdoc.
						...(libYamlArtifact ? [tg`--with-opt-dir=${libYamlArtifact}`] : []),
						// Work around glibc 2.43 qsort_r incompatibility.
						"ac_cv_func_qsort_r=no",
					],
				},
			},
		},
		{
			...arg,
			source: sourceDir,
			env: std.env.compose(...tools, arg.env ?? null),
		},
	);
	if (arg.bootstrap) return ruby;

	const version = libraryVersion(metadata.version);
	const rubylib = await bootstrap.libraryPath(ruby, version);

	// Create the GEM_PATH, GEM_HOME environment variable.
	const gems = [tg`${ruby}/lib/ruby/gems/${version}`];
	const gemPath = tg.Template.join(":", ...(await Promise.all(gems)));

	// Create the env used for wrapping ruby bins.
	const env = std.env.arg({
		RUBYLIB: rubylib,
		GEM_PATH: gemPath,
		GEM_HOME: gemPath,
	});

	// Preserve the libraries that Ruby loads through native extensions at runtime.
	const libraryPaths: std.wrap.LibraryPath[] = [];
	for (const artifact of [
		artifacts.libffi,
		artifacts.libyaml,
		artifacts.openssl,
		artifacts.zlib,
	]) {
		const path = await artifact?.tryGet("lib");
		if (path instanceof tg.Directory) {
			libraryPaths.push({ path, preserve: true });
		}
	}

	// Wrap Ruby itself.
	const unwrapped = ruby.get("bin/ruby").then(tg.File.expect);
	const rubyBin = std.wrap({
		executable: unwrapped,
		env,
		libraryPaths,
	});

	// Wrap the other binaries provided by ruby.
	const binNames = [
		"bundle",
		"bundler",
		"erb",
		"gem",
		"irb",
		"racc",
		"rdoc",
		"ri",
	];
	let bin = tg.directory();
	for (const name of binNames) {
		bin = tg.directory(bin, {
			[name]: std.wrap({
				env: std.env.compose(
					libYamlArtifact ?? null,
					name === "irb" && config !== undefined
						? { IRBRC: tg.Mutation.setIfUnset(tg.file(config)) }
						: null,
				),
				executable: tg.symlink(tg`${ruby}/bin/${name}`),
				interpreter: rubyBin,
			}),
		});
	}

	// Return an artifact containing the Ruby bin and symlinks to include/lib dirs.
	return tg.directory({
		bin: tg.directory(bin, { ["ruby"]: rubyBin }),
		include: tg.symlink(tg`${ruby}/include`),
		lib: tg.symlink(tg`${ruby}/lib`),
	});
}

export default self;

export type DownloadGemArg = {
	/** The name of the gem. */
	name: string;

	/** The version of the gem. */
	version: string;

	/** The checksum of the .gem file itself. */
	checksum: tg.Checksum;
};

/** Download and extract a .gem file from rubygems.org. */
export async function downloadGem(...args: tg.Args<DownloadGemArg>) {
	const arg = await tg.Args.apply<
		DownloadGemArg,
		tg.ValueOrMaybeMutationMap<DownloadGemArg>,
		DownloadGemArg
	>({
		args,
		map: (arg) => arg,
		reduce: { checksum: "set", name: "set", version: "set" },
	});
	const gemFile = std
		.download({
			url: `https://rubygems.org/downloads/${arg.name}-${arg.version}.gem`,
			checksum: arg.checksum,
		})
		.then((b) => tg.file(b as tg.Blob));

	return tg.directory({
		[`${arg.name}-${arg.version}.gem`]: gemFile,
	});
}

/** Libraries are installed under `x.y.0`. */
function libraryVersion(version: string) {
	const [major, minor] = version.split(".");
	return `${major}.${minor}.0`;
}

/** These are the gems required by the ruby build itself and installed by default. See `https://stdgems.org`. */
function bundledGems(): PromiseLike<tg.Directory> {
	const args: Array<{ name: string; version: string; checksum: tg.Checksum }> =
		[
			{
				name: "minitest",
				version: "5.27.0",
				checksum:
					"sha256:2d3b17f8a36fe7801c1adcffdbc38233b938eb0b4966e97a6739055a45fa77d5",
			},
			{
				name: "power_assert",
				version: "3.0.1",
				checksum:
					"sha256:8ce9876716cc74e863fcd4cdcdc52d792bd983598d1af3447083a3a9a4d34103",
			},
			{
				name: "rake",
				version: "13.3.1",
				checksum:
					"sha256:8c9e89d09f66a26a01264e7e3480ec0607f0c497a861ef16063604b1b08eb19c",
			},
			{
				name: "test-unit",
				version: "3.7.3",
				checksum:
					"sha256:242e22c6df990f11fb6abc2507a238f80810a903291f90d8573261554488175e",
			},
			{
				name: "rexml",
				version: "3.4.4",
				checksum:
					"sha256:19e0a2c3425dfbf2d4fc1189747bdb2f849b6c5e74180401b15734bc97b5d142",
			},
			{
				name: "rss",
				version: "0.3.1",
				checksum:
					"sha256:b46234c04551b925180f8bedfc6f6045bf2d9998417feda72f300e7980226737",
			},
			{
				name: "net-ftp",
				version: "0.3.9",
				checksum:
					"sha256:307817ccf7f428f79d083f7e36dbb46a9d1d375e0d23027824de1866f0b13b65",
			},
			{
				name: "net-imap",
				version: "0.6.1",
				checksum:
					"sha256:f99e94075bc760a6aca0d8ca636fd34422127203b4d19e801f0e0ff08b3a285a",
			},
			{
				name: "net-pop",
				version: "0.1.2",
				checksum:
					"sha256:848b4e982013c15b2f0382792268763b748cce91c9e91e36b0f27ed26420dff3",
			},
			{
				name: "net-smtp",
				version: "0.5.1",
				checksum:
					"sha256:ed96a0af63c524fceb4b29b0d352195c30d82dd916a42f03c62a3a70e5b70736",
			},
			{
				name: "matrix",
				version: "0.4.3",
				checksum:
					"sha256:a0d5ab7ddcc1973ff690ab361b67f359acbb16958d1dc072b8b956a286564c5b",
			},
			{
				name: "prime",
				version: "0.1.4",
				checksum:
					"sha256:4d755ebf7c2994a6f3a3fee0d072063be3fff2d4042ebff6cd5eebd4747a225e",
			},
		];

	return tg.directory(...args.map((arg) => downloadGem(arg)));
}

export async function test() {
	function hasVersion(name: string, version: string) {
		return std.assert.binary(name, { snapshot: version });
	}

	const binaries = [
		hasVersion("bundle", "4.0.16"),
		hasVersion("bundler", "4.0.16"),
		hasVersion("erb", "6.0.1.1"),
		hasVersion("gem", "4.0.16"),
		hasVersion("irb", "1.16.0"),
		hasVersion("racc", "1.8.1"),
		hasVersion("rdoc", "7.0.4"),
		hasVersion("ruby", metadata.version),
		hasVersion("ri", "7.0.4"),
	];
	const spec = {
		...std.assert.defaultSpec(metadata),
		binaries,
	};
	await std.assert.pkg(self, spec);

	const output = await $`
		rdoc --version > /dev/null 2>rdoc.err
		test ! -s rdoc.err || { cat rdoc.err >&2; exit 1; }
		ruby -rpsych -ryaml -ropenssl -rzlib -rfiddle -e 'puts "Hello, tangram!"' > ${tg.output}
	`
		.env(self())
		.then(tg.File.expect)
		.then((f) => f.text)
		.then((t) => t.trim());
	tg.assert(output.includes("Hello, tangram!"));

	return true;
}
