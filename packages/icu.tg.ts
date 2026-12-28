import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://icu.unicode.org",
	name: "icu",
	license: "https://github.com/unicode-org/icu?tab=License-1-ov-file#readme",
	repository: "https://github.com/unicode-org/icu",
	version: "79.1",
	tag: "icu/79.1",
	provides: {
		binaries: [
			"derb",
			"genbrk",
			"gencfu",
			"gencnval",
			"gendict",
			"icuexportdata",
			"icuinfo",
			"makeconv",
			"pkgdata",
			"uconv",
		],
		libraries: ["icudata", "icui18n", "icuio", "icutest", "icutu", "icuuc"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const owner = "unicode-org";
	const repo = name;
	const tag = `release-${version}`;
	const checksum =
		"sha256:06fa63ecb521048f8082f12ad988f6b678d90cbd88aafce24cbc94902b191d99";
	const pkgName = `icu4c-${version}-sources`;
	const url = `https://github.com/${owner}/${repo}/releases/download/${tag}/${pkgName}.tgz`;
	return std.download
		.extractArchive({ url, checksum })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		python: { build: python.self, kind: "buildtime" },
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		/** Return the native build directory for ICU's cross-compilation tools. */
		skipInstall?: boolean;
	};

export async function self(...args: tg.Args<Arg>) {
	// Extract custom options first.
	const customOptions = await tg.Args.apply<
		Arg,
		tg.ValueOrMaybeMutationMap<Arg>,
		Arg
	>({
		args: args as tg.Args<Arg>,
		map: async (arg) => arg,
		reduce: {},
	});
	const skipInstall = customOptions.skipInstall ?? false;

	const sourceDir = await tg.resolve(customOptions.source ?? source());

	const configureArgs: tg.Unresolved<Array<tg.Template.Arg>> = [
		"--config-cache",
		"--enable-static",
	];

	// Provide the native tools that ICU runs when cross-compiling.
	const host = customOptions.host ?? std.triple.host();
	const build = customOptions.build ?? host;
	if (build !== host) {
		const buildIcu = self({
			build,
			host: build,
			skipInstall: true,
			source: sourceDir,
		});
		configureArgs.push(tg`--with-cross-build=${buildIcu}`);
	}
	const configure = {
		command: tg`${sourceDir}/source/configure`,
		args: configureArgs,
	};

	const phases = {
		configure,
		...(skipInstall ? { install: tg`cp -R . ${tg.output}` } : {}),
	};

	return std.autotools.build(
		{
			build,
			deps,
			host,
			phases,
			source: sourceDir,
		},
		...args,
	);
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const hasUsage = { testArgs: ["--help"], snapshot: "Usage:" };
	const spec = {
		...std.assert.defaultSpec(metadata),
		binaries: std.assert.binaries(metadata.provides.binaries, {
			genbrk: hasUsage,
			gencfu: hasUsage,
			gencnval: { testArgs: ["--help"], snapshot: "usage" },
			gendict: hasUsage,
			icuinfo: { testArgs: [], snapshot: metadata.version },
			makeconv: { snapshot: "6.2" },
			pkgdata: { testArgs: ["--help"], snapshot: "usage:", exitOnErr: false },
		}),
		libraries: [
			{ name: "icudata", pkgConfigName: false },
			{ name: "icui18n", pkgConfigName: "icu-i18n" },
			{ name: "icuio", pkgConfigName: "icu-io" },
			{ name: "icutest", pkgConfigName: false },
			{ name: "icutu", pkgConfigName: false },
			{ name: "icuuc", pkgConfigName: "icu-uc" },
		],
	};
	return await std.assert.pkg(self, spec);
}
