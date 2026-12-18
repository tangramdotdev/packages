import * as bzip2 from "bzip2" with { source: "./bzip2" };
import * as libiconv from "libiconv" with { source: "./libiconv.tg.ts" };
import * as openssl from "openssl" with { source: "./openssl.tg.ts" };
import * as std from "std" with { source: "./std" };
import * as xz from "xz" with { source: "./xz.tg.ts" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://libarchive.org",
	license:
		"https://raw.githubusercontent.com/libarchive/libarchive/master/COPYING",
	name: "libarchive",
	repository: "https://github.com/libarchive/libarchive",
	version: "3.8.8",
	tag: "libarchive/3.8.8",
	provides: {
		libraries: ["archive"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:3873a88801da067d0528a989af06877710529d50ee8fe6f3970cbb4302efb918";
	const extension = ".tar.xz";
	const base = `https://www.libarchive.org/downloads`;
	return std.download
		.extractArchive({ base, checksum, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		bzip2: bzip2.self,
		libiconv: {
			build: libiconv.self,
			kind: "runtime",
			when: { hostOs: "darwin" },
		},
		openssl: openssl.self,
		xz: xz.self,
		zlib: zlib.self,
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export function self(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			source: source(),
			deps,
			phases: {
				configure: {
					args: [
						"--disable-dependency-tracking",
						"--disable-rpath",
						"--with-pic",
					],
				},
			},
		},
		...args,
	);
}

export default self;

export async function test() {
	const os = std.triple.os(std.triple.host());
	const runtimeDeps: Array<tg.Unresolved<tg.Directory>> = [
		openssl.self(),
		zlib.self(),
		bzip2.self(),
		xz.self(),
	];
	if (os === "darwin") {
		runtimeDeps.push(libiconv.self());
	}
	const spec: std.assert.PackageSpec = {
		...std.assert.defaultSpec(metadata),
		libraries: std.assert.allLibraries(["archive"], { runtimeDeps }),
	};
	return await std.assert.pkg(self, spec);
}
