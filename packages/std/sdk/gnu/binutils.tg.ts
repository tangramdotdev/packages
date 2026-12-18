import * as std from "../../tangram.ts";

export const metadata = {
	homepage: "https://www.gnu.org/software/binutils/",
	license: "GPL-3.0-or-later",
	name: "binutils",
	repository: "https://sourceware.org/git/gitweb.cgi?p=binutils-gdb.git",
	version: "2.47",
	tag: "binutils/2.47",
};

export async function source(build: string) {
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

export type Arg = Omit<std.autotools.Arg, "deps"> & {
	target?: string;
};

/** Obtain the GNU binutils. */
export async function build(...args: tg.Args<Arg>) {
	// First collect args to extract target before passing to autotools.arg.
	// biome-ignore lint/suspicious/noExplicitAny: Arg contains fields not in autotools.Arg.
	const collected = await tg.Args.apply<
		any,
		tg.ValueOrMaybeMutationMap<any>,
		any
	>({
		args,
		map: async (arg) => arg,
		reduce: {
			env: (a, b) => std.env.arg(a ?? null, b ?? null),
			sdk: (a, b) => std.sdk.mergeArg(a, b),
		},
	});
	const { target: target_, fortifySource: fortifySource_, ...rest } = collected;

	const arg = await std.autotools.arg(
		{ source: source(std.triple.host()) },
		rest,
	);
	const { build, env: env_, host, sdk, source: source_ } = arg;
	const target = target_ ?? host;
	const fortifySource = fortifySource_ ?? false;

	// Collect configuration.
	const configure = {
		args: [
			"--disable-dependency-tracking",
			"--disable-nls",
			"--disable-werror",
			"--enable-deterministic-archives",
			"--enable-gprofng=no",
			tg`--with-sysroot=${tg.output}`,
			`--build=${build}`,
			`--host=${host}`,
			`--target=${target}`,
		],
	};

	// NOTE: We could pull in `dependencies.texinfo` to avoid needing to set `MAKEINFO=true`, but we do not need the docs here and texinfo transitively adds more rebuilds than the other required dependencies, which would increase the total build time needlessly.
	const makeinfoOverride = {
		args: ["MAKEINFO=true"],
	};

	const phases = {
		configure,
		build: makeinfoOverride,
		install: makeinfoOverride,
	};

	const envs: tg.Args<std.env.Arg> = [];
	envs.push({
		CFLAGS: tg.Mutation.suffix("-Wno-implicit-function-declaration", " "),
	});
	const env = std.env.compose(...envs, env_ ?? null);

	const output = await std.autotools.build({
		...std.args.optional("bootstrap", arg.bootstrap),
		...std.args.optional("sandbox", arg.sandbox),
		build,
		host,
		defaultCrossArgs: false,
		defaultCrossEnv: false,
		fortifySource,
		env,
		opt: "3",
		phases,
		...std.args.optional("sdk", sdk),
		source: source_,
	});

	return output;
}

export default build;

export async function test() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk/gnu/binutils.tg.ts#test: requires Linux");
		return null;
	}

	const binaries = [
		"ar",
		"as",
		"ld",
		"nm",
		"objcopy",
		"objdump",
		"ranlib",
		"strip",
	];

	return std.assert.pkg(build, {
		binaries: binaries.map((name) =>
			std.assert.displaysVersion(name, metadata.version),
		),
	});
}
