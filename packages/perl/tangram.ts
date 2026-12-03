import * as libffi from "libffi" with { source: "../libffi.tg.ts" };
import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };
import * as zlib from "zlib-ng" with { source: "../zlib-ng.tg.ts" };
import patches from "./patches" with { type: "directory" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.perl.org/",
	name: "perl",
	license: "GPL-1.0-or-later",
	repository: "https://github.com/Perl/perl5",
	version: "5.44.0",
	tag: "perl/5.44.0",
	provides: {
		binaries: ["perl"],
	},
};

export async function source() {
	const { name, version } = metadata;

	// Download raw source.
	const extension = ".tar.gz";
	const checksum =
		"sha256:3b855066b92491cb40e86affb1ca57d1a388aa43e51b91c7806a32c2f65f96c3";
	const base = `https://www.cpan.org/src/5.0`;
	return await std.download
		.extractArchive({ base, checksum, extension, name, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap)
		.then((source) => std.patch(source, patches));
}

export function deps() {
	return std.deps({
		libffi: libffi.build,
		zlib: zlib.build,
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function build(...args: tg.Args<Arg>) {
	const host =
		(
			await tg.Args.apply<Arg, tg.ValueOrMaybeMutationMap<Arg>, Arg>({
				args: args as tg.Args<Arg>,
				map: async (arg) => arg,
				reduce: {},
			})
		).host ?? std.triple.host();

	let pre;
	// The locale probe needs a non-C locale.
	if (
		std.triple.os(host) === "linux" &&
		std.triple.environment(host) !== "musl"
	) {
		const config = tg.file(
			"d_perl_lc_all_uses_name_value_pairs='define'\n" +
				"d_perl_lc_all_separator='undef'\n" +
				"d_perl_lc_all_category_positions_init='undef'\n",
		);
		pre = tg`cp ${config} config.over`;
	}

	const configure = {
		body: {
			args: [
				"-des",
				tg`-Dscriptdir=${tg.output}/bin`,
				"-Dinstallstyle=lib/perl5",
				"-Dusethreads",
				'-Doptimize="-O3 -pipe -fstack-protector -fwrapv -fno-strict-aliasing"',
			],
			command: "bash Configure",
		},
		...(pre ? { pre } : {}),
	};

	const arg = await std.autotools.arg(
		{
			deps,
			source: source(),
			buildInTree: true,
			prefixArg: "-Dprefix=",
			phases: { configure },
		},
		...args,
	);

	let perlArtifact = await std.autotools.build(arg);

	const wrappedPerl = await std.wrap(
		tg.symlink({ artifact: perlArtifact, path: "bin/perl" }),
		{
			env: {
				PERL5LIB: tg.Mutation.suffix(
					tg`${perlArtifact}/lib/perl5/${metadata.version}`,
					":",
				),
			},
		},
	);

	const scripts = [];
	const binDir = tg.Directory.expect(await perlArtifact.get("bin"));
	for await (const [name, artifact] of binDir) {
		if (artifact instanceof tg.File) {
			const metadata = await std.file.executableMetadata(artifact);
			if (
				metadata.format === "shebang" &&
				metadata.interpreter.includes("perl")
			) {
				scripts.push(name);
			}
		}
	}

	const wrappedScripts = await Promise.all(
		scripts.map(async (script) => {
			// Get the script artifact.
			const scriptArtifact = perlArtifact
				.get(`bin/${script}`)
				.then(tg.File.expect);

			// Wrap it.
			return [
				script,
				await std.wrap(scriptArtifact, {
					interpreter: wrappedPerl,
				}),
			];
		}),
	);

	for (const [scriptName, artifact] of wrappedScripts) {
		// Replace in the original artifact.
		perlArtifact = await tg.directory(perlArtifact, {
			[`bin/${scriptName}`]: artifact ?? null,
		});
	}

	return tg.directory(perlArtifact, {
		["bin/perl"]: wrappedPerl,
	});
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

/** Wrap a shebang'd perl script to use this package's bach as the interpreter.. */
export async function wrapScript(script: tg.File) {
	const scriptMetadata = await std.file.executableMetadata(script);
	if (
		scriptMetadata?.format !== "shebang" ||
		!scriptMetadata.interpreter.includes("perl")
	) {
		throw new Error("Expected a shebang sh or bash script");
	}
	const interpreter = tg.File.expect(await (await build()).get("bin/bash"));
	return std.wrap(script, { interpreter });
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	await std.assert.pkg(build, spec);

	const output = await $`perl -e 'print "hello\n"' > ${tg.output}`
		.env(build())
		.then(tg.File.expect)
		.then((f) => f.text);
	tg.assert(output === "hello\n");

	return true;
}
