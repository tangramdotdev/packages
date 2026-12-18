import * as acl from "acl" with { source: "./acl.tg.ts" };
import * as attr from "attr" with { source: "./attr" };
import * as libcap from "libcap" with { source: "./libcap.tg.ts" };
import * as libiconv from "libiconv" with { source: "./libiconv.tg.ts" };
import * as std from "std" with { source: "./std" };
import alwaysPreserveXattrsPatch from "./std/utils/coreutils-always-preserve-xattrs.patch" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.gnu.org/software/coreutils/",
	license: "GPL-3.0-or-later",
	name: "coreutils",
	repository: "http://git.savannah.gnu.org/gitweb/?p=coreutils.git",
	version: "9.12",
	tag: "coreutils/9.12",
	provides: {
		binaries: [
			"cp",
			"install",
			"ls",
			"mv",
			"rm",
			"shuf",
			"sort",
			"tail",
			"tee",
			"touch",
			"true",
			"uname",
			"uniq",
			"wc",
			"whoami",
			"yes",
		],
	},
};

type SourceArg = Pick<std.autotools.Arg, "host">;

export async function source(...args: tg.Args<SourceArg>) {
	const { host } = await std.packages.applyArgs<SourceArg>(...args);
	const { name, version } = metadata;
	const checksum =
		"sha256:a480198559733e9b3da999e90543ac6f888a2caa544d8d664c5a1f17e528e210";
	const source = await std.download.fromGnu({
		name,
		version,
		compression: "xz",
		checksum,
	});

	// Only require extended attributes on Linux because GNU cp cannot copy them on macOS.
	if (std.triple.os(host) === "linux") {
		return std.patch(source, alwaysPreserveXattrsPatch);
	}

	return source;
}

export function deps() {
	return std.deps({
		acl: {
			build: acl.self,
			kind: "runtime",
			when: { hostOs: "linux" },
		},
		attr: {
			build: attr.self,
			kind: "runtime",
			when: { hostOs: "linux" },
		},
		libcap: {
			build: libcap.self,
			kind: "runtime",
			when: { hostOs: "linux" },
		},
		libiconv: {
			build: libiconv.self,
			kind: "runtime",
			when: { hostOs: "darwin" },
		},
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function self(...args: tg.Args<Arg>) {
	const { build, host }: Arg = await tg.Args.apply({
		args,
		map: ({ build, host }) => ({ build, host }),
		reduce: {},
	});
	const target = host ?? std.triple.host();

	// Use the build environment's install on macOS to preserve the extended attributes that record wrapper dependencies.
	const phases =
		std.triple.os(build ?? target) === "darwin"
			? { install: { args: ["'INSTALL=install -c'"] } }
			: {};

	return std.autotools.build(
		{
			source: source({ host: target }),
			deps,
			env: { FORCE_UNSAFE_CONFIGURE: true },
			phases,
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
	const spec = std.assert.defaultSpec(metadata);
	await std.assert.pkg(self, spec);

	const coreutils = await self();
	const output = await std.build`
		echo coreutils > input
		${coreutils}/bin/cp input copy
		${coreutils}/bin/install copy ${tg.output}
	`.then(tg.File.expect);
	tg.assert((await output.text) === "coreutils\n");

	return true;
}
