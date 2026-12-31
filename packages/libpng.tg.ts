import * as std from "std" with { source: "./std" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://www.libpng.org/pub/png/libpng.html",
	license: "libpng-2.0",
	name: "libpng",
	repository: "https://github.com/pnggroup/libpng",
	version: "1.6.59",
	tag: "libpng/1.6.59",
	provides: {
		headers: ["png.h"],
		libraries: [{ name: "png16", pkgConfigName: "libpng" }],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:d80dd2a38a37f803cb9b6ac7b14bd6e74ddc3b654780a8380bdf93523fdb4389";
	return std.download
		.extractArchive({
			base: "https://download.sourceforge.net/libpng",
			checksum,
			extension: ".tar.xz",
			name,
			version,
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({ zlib: zlib.self });
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export function self(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			deps,
			source: source(),
			phases: {
				configure: { args: ["--disable-tests", "--disable-tools"] },
			},
		},
		...args,
	);
}

export default self;

export function test() {
	return std.assert.pkg(self, {
		...std.assert.defaultSpec(metadata),
		libraries: metadata.provides.libraries.map((library) => ({
			...library,
			runtimeDeps: [zlib.self()],
			testSource: `
				#include <png.h>
				int main(void) {
					return png_access_version_number() != PNG_LIBPNG_VER;
				}
			`,
		})),
	});
}
