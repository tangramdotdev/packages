import * as brotli from "brotli" with { source: "./brotli.tg.ts" };
import * as bzip2 from "bzip2" with { source: "./bzip2" };
import * as libpng from "libpng" with { source: "./libpng.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://freetype.org/",
	license: "FTL OR GPL-2.0-or-later",
	name: "freetype",
	repository: "https://gitlab.freedesktop.org/freetype/freetype",
	version: "2.14.3",
	tag: "freetype/2.14.3",
	provides: {
		libraries: [{ name: "freetype", pkgConfigName: "freetype2" }],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:36bc4f1cc413335368ee656c42afca65c5a3987e8768cc28cf11ba775e785a5f";
	return std.download
		.extractArchive({
			base: "https://download.savannah.gnu.org/releases/freetype",
			checksum,
			extension: ".tar.xz",
			name,
			version,
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		brotli: brotli.self,
		bzip2: bzip2.self,
		libpng: libpng.self,
		python: { build: python.self, kind: "buildtime" },
		zlib: zlib.self,
	});
}

export type Arg = meson.BuildArg & std.deps.Arg<typeof deps>;

export function self(...args: tg.Args<Arg>) {
	return meson.build(
		{
			deps,
			source: source(),
			phases: {
				configure: {
					args: [
						"--default-library=both",
						"-Dbrotli=enabled",
						"-Dbzip2=enabled",
						"-Dpng=enabled",
						"-Dzlib=system",
					],
				},
			},
		},
		...args,
	);
}

export default self;

export function test() {
	return std.assert.pkg(self, {
		libraries: metadata.provides.libraries.map((library) => ({
			...library,
			runtimeDeps: [brotli.self(), bzip2.self(), libpng.self(), zlib.self()],
			testSource: `
				#include <ft2build.h>
				#include FT_FREETYPE_H
				int main(void) {
					FT_Library library;
					if (FT_Init_FreeType(&library)) return 1;
					return FT_Done_FreeType(library);
				}
			`,
		})),
	});
}
