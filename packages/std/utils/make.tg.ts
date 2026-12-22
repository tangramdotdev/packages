import * as bootstrap from "../bootstrap.tg.ts";
import * as std from "../tangram.ts";
import { autotoolsInternal, prerequisites } from "../utils.tg.ts";

export const metadata = {
	name: "make",
	version: "4.4.1",
	tag: "make/4.4.1",
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:dd16fb1d67bfab79a72f5e8390735c49e3e8e70b4945a15ab1f81ddb78658fb3";
	return std.download.fromGnu({ name, version, checksum });
}

export type Arg = {
	build?: string | null;
	env?: std.env.Arg | null;
	host?: string | null;
	sdk?: std.sdk.Arg | null;
	source?: tg.Directory | null;
};

export async function build(...args: tg.Args<Arg>) {
	const {
		build: build_,
		env: env_,
		host: host_,
		sdk,
		source: source_,
	}: Arg = await tg.Args.apply({
		args,
		map: async (arg) => arg,
		reduce: {},
	});
	const host = host_ ?? std.triple.host();
	const build = build_ ?? host;

	const configure = {
		args: ["--disable-dependency-tracking"],
	};
	const phases = {
		configure,
	};

	// Use GNU C17 on musl because C23 treats the bundled fnmatch's declaration of getenv() as taking no arguments.
	const env = std.env.compose(
		env_ ?? null,
		prerequisites(host),
		std.triple.environment(host) === "musl"
			? { CFLAGS: tg.Mutation.prefix("-std=gnu17", " ") }
			: null,
	);

	return autotoolsInternal({
		build,
		host,
		env,
		phases,
		processName: metadata.name,
		...std.args.optional("sdk", sdk),
		source: source_ ?? source(),
	});
}

export default build;

export async function test() {
	const host = bootstrap.toolchainTriple(std.triple.host());
	const sdk = await bootstrap.sdk(host);
	return build({ host, sdk: "none", env: sdk });
}
