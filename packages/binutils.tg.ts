import * as std from "std" with { source: "./std" };
import * as texinfo from "texinfo" with { source: "./texinfo.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.gnu.org/software/binutils/",
	license: "GPL-3.0-or-later",
	name: "binutils",
	repository: "https://sourceware.org/git/gitweb.cgi?p=binutils-gdb.git",
	version: "2.47",
	tag: "binutils/2.47",
	provides: {
		binaries: [
			"addr2line",
			"ar",
			"c++filt",
			"elfedit",
			"nm",
			"objcopy",
			"objdump",
			"ranlib",
			"readelf",
			"size",
			"strings",
			"strip",
		],
	},
};

export async function source() {
	const { name, version } = metadata;

	const checksum =
		"sha256:6b65d318b49c3b59c329ba712c3f4f0b0282269ce6dc5a2038a100aaf309059f";

	return std.download.fromGnu({
		name,
		version,
		compression: "zst",
		checksum,
	});
}

export function deps() {
	return std.deps({
		texinfo: { build: texinfo.build, kind: "buildtime" },
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		staticBuild?: boolean;
		target?: string;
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

	const host = customOptions.host ?? std.triple.host();
	const build_ = customOptions.build ?? host;
	const target = customOptions.target ?? host;
	const staticBuild = customOptions.staticBuild ?? false;

	const buildPhase = staticBuild
		? `make configure-host && make LDFLAGS=-all-static`
		: `make`;

	let additionalEnv: std.env.Arg = {};
	let additionalArgs: Array<string> = [];
	if (staticBuild) {
		additionalEnv = {
			...additionalEnv,
			CC: await tg`${target}-cc --static -fPIC`,
			CXX: await tg`${target}-c++ -static-libstdc++ -fPIC`,
		};
		additionalArgs = [
			"--enable-shared=no",
			"--enable-static=yes",
			"--enable-static-link",
			"--disable-shared-plugins",
			"--disable-dynamicplugin",
		];
		if (std.triple.environment(target) === "musl") {
			/*
				Support musl >= 1.2.4 pending an upstream fix to binutils.
				https://musl.libc.org/releases.html
				"On the API level, the legacy "LFS64" ("large file support") interfaces, which were provided by macros remapping them to their standard names (#define stat64 stat and similar) have been deprecated and are no longer provided under the _GNU_SOURCE feature profile, only under explicit _LARGEFILE64_SOURCE. The latter will also be removed in a future version. Builds broken by this change can be fixed short-term by adding -D_LARGEFILE64_SOURCE to CFLAGS, but should be fixed to use the standard interfaces."
			*/
			additionalEnv = {
				...additionalEnv,
				CFLAGS: await tg.Mutation.prefix("-D_LARGEFILE64_SOURCE", " "),
			};
		}
	}

	// Collect configuration.
	const configure = {
		args: [
			tg`--with-sysroot=${tg.output}`,
			"--disable-dependency-tracking",
			"--disable-nls",
			"--disable-werror",
			"--enable-gprofng=no",
			`--build=${build_}`,
			`--host=${host}`,
			`--target=${target}`,
			...additionalArgs,
		],
	};

	const phases = {
		configure,
		build: buildPhase,
	};

	const env = std.env.arg(
		{ CFLAGS: tg.Mutation.suffix("-Wno-implicit-function-declaration", " ") },
		additionalEnv,
	);

	return std.autotools.build(
		{
			source: source(),
			deps,
			env,
			fortifySource: false,
			phases,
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
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
