import * as cairo from "cairo" with { source: "./cairo.tg.ts" };
import * as fribidi from "fribidi" with { source: "./fribidi.tg.ts" };
import * as glib from "glib" with { source: "./glib.tg.ts" };
import * as harfbuzz from "harfbuzz" with { source: "./harfbuzz.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://docs.gtk.org/Pango/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "LGPL-2.1-or-later",
	name: "pango",
	repository: "https://gitlab.gnome.org/GNOME/pango",
	version: "1.58.3",
	tag: "pango/1.58.3",
	provides: {
		libraries: [
			{ name: "pango-1.0", pkgConfigName: "pango", staticlib: false },
			{ name: "pangocairo-1.0", pkgConfigName: "pangocairo", staticlib: false },
			{ name: "pangoft2-1.0", pkgConfigName: "pangoft2", staticlib: false },
		],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:bab2411e28bfa926997be9846761ca67f6eb333f57d3bd6ef27fc576f9a38aac";
	const series = version.split(".").slice(0, 2).join(".");
	return std.download
		.extractArchive({
			base: `https://download.gnome.org/sources/${name}/${series}`,
			checksum,
			extension: ".tar.xz",
			name,
			version,
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export async function deps() {
	return {
		...(await cairo.deps()),
		...(await glib.deps()),
		...(await std.deps({
			cairo: cairo.self,
			fribidi: fribidi.self,
			glib: { build: glib.self, kind: "full" },
			harfbuzz: harfbuzz.self,
		})),
	};
}

export type Arg = meson.BuildArg & std.deps.Arg<typeof deps>;

export async function self(...args: tg.Args<Arg>) {
	const resolved = await meson.arg(
		{
			deps,
			source: source(),
			phases: {
				prepare: 'export LDFLAGS="${LDFLAGS:-} -Wl,-rpath-link,$LIBRARY_PATH"',
				configure: {
					args: [
						"-Dauto_features=disabled",
						"-Dbuild-examples=false",
						"-Dbuild-testsuite=false",
						"-Dfontconfig=enabled",
						"-Dfreetype=enabled",
					],
				},
			},
		},
		...args,
	);
	std.assert.supportedHost(resolved.host, metadata);
	return meson.build(resolved);
}

export default self;

export async function test() {
	const host = std.triple.host();
	const artifacts = await std.deps.artifacts(deps, { build: host, host });
	const runtimeDeps = Object.values(artifacts).filter(
		(artifact): artifact is tg.Directory => artifact !== undefined,
	);
	return std.assert.pkg(self, {
		libraries: metadata.provides.libraries.map((library) => ({
			...library,
			runtimeDeps,
			testSource: `
				#include <pango/${library.pkgConfigName}.h>
				int main(void) {
				#ifdef PANGO_TYPE_CAIRO_FONT_MAP
					return !pango_cairo_font_map_get_type();
				#elif defined(PANGO_TYPE_FT2_FONT_MAP)
					return !pango_ft2_font_map_get_type();
				#else
					return pango_version() != PANGO_VERSION;
				#endif
				}
			`,
		})),
	});
}
