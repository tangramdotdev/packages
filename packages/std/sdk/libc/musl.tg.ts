import * as bootstrap from "../../bootstrap.tg.ts";
import * as std from "../../tangram.ts";
import muslPermissionPatch from "./musl_permission.patch" with { type: "file" };

export const metadata = {
	name: "musl",
	version: "1.2.6",
	tag: "musl/1.2.6",
};

export async function source() {
	const { name, version } = metadata;
	const extension = ".tar.gz";
	const checksum =
		"sha256:d585fd3b613c66151fc3249e8ed44f77020cb5e6c1e635a616d3f9f82460512a";
	const base = `https://musl.libc.org/releases`;
	const mirrors = [
		`https://deb.debian.org/debian/pool/main/m/${name}/${name}_${version}.orig.tar.gz`,
	];
	return await std.download
		.extractArchive({ base, checksum, name, version, extension, mirrors })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap)
		.then((source) => bootstrap.patch(source, muslPermissionPatch));
}

export type Arg = {
	build?: string | null;
	env?: std.env.Arg | null;
	host?: string | null;
	sdk?: std.sdk.Arg | null;
	source?: tg.Directory | null;
	libcc?: tg.File | null;
};

export async function build(arg?: tg.Unresolved<Arg>) {
	const {
		build: build_,
		env: env_,
		host: host_,
		libcc = false,
		sdk,
		source: source_,
	} = arg ? await tg.resolve(arg) : {};
	const host = host_ ?? std.triple.host();
	const build = build_ ?? host;

	const isCrossCompiling =
		std.triple.arch(build) !== std.triple.arch(host) ||
		std.triple.os(build) !== std.triple.os(host) ||
		std.triple.environment(build) !== std.triple.environment(host);

	const commonFlags = [
		`--enable-debug`,
		`--enable-optimize=*`,
		`--build=${build}`,
		`--host=${host}`,
	];

	const additionalFlags: Array<string | tg.Template> = isCrossCompiling
		? [`CROSS_COMPILE="${host}-"`, `CC="${host}-gcc"`, "--disable-gcc-wrapper"]
		: [];

	if (libcc) {
		additionalFlags.push(await tg`LIBCC="${libcc}"`);
	}

	const configure = {
		args: [...commonFlags, ...additionalFlags],
	};

	const install = {
		args: [tg`DESTDIR="${tg.output}/${host}"`],
	};

	// The ld-musl symlink installed by default points to a broken absolute path that cannot be checked in. Replace with a relative symlink.
	const fixup = tg`cd ${tg.output}/${host}/lib && rm ${interpreterName(
		host,
	)} && ln -s libc.so ${interpreterName(host)}`;

	const phases = {
		configure,
		install,
		fixup,
	};

	const env: tg.Args<std.env.Arg> = [env_ ?? null];
	env.push({
		CPATH: tg.Mutation.unset() as tg.Mutation<tg.Template>,
		LIBRARY_PATH: tg.Mutation.unset() as tg.Mutation<tg.Template>,
		TANGRAM_LINKER_PASSTHROUGH: true,
	});

	// Compile the C library as position-independent code, so that musl's configure builds `libc.a` from the position-independent objects of `libc.so`, and a static position-independent executable can link it.
	env.push({ CFLAGS: tg.Mutation.suffix("-fPIC", " ") });

	return std.autotools.build({
		build,
		host,
		defaultCrossArgs: false,
		defaultCrossEnv: false,
		env: std.env.arg(...env),
		phases,
		prefixPath: "/", // It's going in a sysroot.
		...std.args.optional("sdk", sdk),
		source: source_ ?? source(),
	});
}

export default build;

export function interpreterPath(triple: string) {
	return `${triple}/lib/${interpreterName(triple)}`;
}

export function interpreterName(triple: string) {
	const arch = std.triple.arch(triple);
	return `ld-musl-${arch}.so.1`;
}

export function linkerPath(system: string) {
	const triple = std.triple.create(system, { environment: "musl" });
	return `${triple}/bin/ld`;
}
