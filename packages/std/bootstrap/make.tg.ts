import * as std from "../tangram.ts";
import { autotoolsInternal } from "../utils.tg.ts";
import { sdk } from "./sdk.tg.ts";

export const metadata = {
	homepage: "https://www.gnu.org/software/make/",
	license: "GPLv3",
	name: "make",
	repository: "https://savannah.gnu.org/projects/make/",
	version: "4.4.1",
	tag: "make/4.4.1",
	provides: {
		binaries: ["make"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:dd16fb1d67bfab79a72f5e8390735c49e3e8e70b4945a15ab1f81ddb78658fb3";
	return std.download.fromGnu({ name, version, checksum });
}

export type Arg = {
	host?: string | null;
};

export async function build(...args: tg.Args<Arg>) {
	const arg = await tg.Args.apply<Arg, tg.ValueOrMaybeMutationMap<Arg>, Arg>({
		args,
		map: async (a) => a,
		reduce: {},
	});
	const host = arg.host ?? std.triple.host();

	const configure = {
		args: ["--disable-dependency-tracking"],
	};
	const build = "./build.sh";
	const install: std.phases.PhaseArg = {
		pre: await tg`mkdir -p ${tg.output}/bin`,
		body: await tg`cp make ${tg.output}/bin`,
	};
	const phases: std.phases.Arg = {
		configure,
		build,
		install,
	};

	// The bootstrap install drops the extended attributes that record a wrapper's dependencies.
	// Link make directly against the system libraries on macOS and statically on Linux.
	const env = std.env.compose(sdk(host), {
		...(std.triple.os(host) === "linux" ? { CC: "cc -static" } : {}),
		TANGRAM_LINKER_PASSTHROUGH: true,
	});

	const output = await autotoolsInternal({
		sdk: "none",
		env,
		host,
		opt: "s",
		phases,
		prefixArg: "none",
		processName: metadata.name,
		source: source(),
	});
	return output;
}

export default build;

export async function test() {
	const output = await build();
	const executable = await output.get("bin/make").then(tg.File.expect);

	// A wrapper with missing dependency metadata can still run if its executable is already in the store.
	tg.assert(
		(await std.wrap.Manifest.read(executable)) === undefined,
		"expected the bootstrap make executable to be unwrapped",
	);
	tg.assert(
		Object.keys(await executable.dependencies).length === 0,
		"expected the bootstrap make executable to have no artifact dependencies",
	);

	const version = await std
		.build(std.shBootstrap`${executable} --version > ${tg.output}`)
		.then(tg.File.expect);
	tg.assert(
		(await version.text).startsWith(`GNU Make ${metadata.version}`),
		"expected the bootstrap make to run",
	);

	return output;
}
