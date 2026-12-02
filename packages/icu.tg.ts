import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://icu.unicode.org",
	name: "icu",
	license: "https://github.com/unicode-org/icu?tab=License-1-ov-file#readme",
	repository: "https://github.com/unicode-org/icu",
	version: "78.3",
	tag: "icu/78.3",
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
		"sha256:3a2e7a47604ba702f345878308e6fefeca612ee895cf4a5f222e7955fabfe0c0";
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
		/* Instead of producing an install directory, the output will be the in-tree build directory. Used for cross-compilation. */
		skipInstall?: boolean;
	};

export async function build(...args: tg.Args<Arg>) {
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

	const prepare = { command: tg.Mutation.prefix("mkdir work && cd work") };
	const configureArgs: tg.Unresolved<Array<tg.Template.Arg>> = [
		"--enable-static",
	];

	// If cross-compiling, we first need to provide a native installation for the build machine.
	const build_ = customOptions.build ?? customOptions.host ?? std.triple.host();
	const host = customOptions.host ?? std.triple.host();
	const isCross = build_ !== host;
	if (isCross) {
		const buildIcu = build({
			build: build_,
			host: build_,
			skipInstall: true,
		});
		configureArgs.push(tg`--with-cross-build=${buildIcu}`);
		// FIXME - fix the failing configure check, this is a hack.
		configureArgs.push("ac_cv_c_bigendian=no");
	}
	const configure = {
		command: tg`${sourceDir}/source/configure`,
		args: configureArgs,
	};

	let phases: tg.Unresolved<std.phases.Arg> = { prepare, configure };
	if (skipInstall) {
		phases = {
			...phases,
			install: tg`cp -R . ${tg.output}`,
		};
	}

	return std.autotools.build(
		{
			build: build_,
			buildInTree: !skipInstall,
			deps,
			host,
			phases,
			source: sourceDir,
		},
		...args,
	);
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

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
			icuinfo: { testArgs: [], snapshot: "78.3" },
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
	return await std.assert.pkg(build, spec);
}
