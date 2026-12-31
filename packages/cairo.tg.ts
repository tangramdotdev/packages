import * as fontconfig from "fontconfig" with { source: "./fontconfig.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as pixman from "pixman" with { source: "./pixman.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://cairographics.org/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "LGPL-2.1-only OR MPL-1.1",
	name: "cairo",
	repository: "https://gitlab.freedesktop.org/cairo/cairo",
	version: "1.18.6",
	tag: "cairo/1.18.6",
	provides: {
		libraries: [{ name: "cairo", pkgConfigName: "cairo", staticlib: false }],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:1c767308174337a74694da0f3ec069c271452163a1ef4540964c50c301f157d4";
	return std.download
		.extractArchive({
			base: "https://cairographics.org/releases",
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
		...(await fontconfig.deps()),
		...(await std.deps({ fontconfig: fontconfig.self, pixman: pixman.self })),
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
						"-Dfontconfig=enabled",
						"-Dfreetype=enabled",
						"-Dpng=enabled",
						"-Dzlib=enabled",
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
				#include <cairo.h>
				int main(void) {
					cairo_surface_t *surface = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, 10, 10);
					cairo_status_t status = cairo_surface_status(surface);
					cairo_surface_destroy(surface);
					return status != CAIRO_STATUS_SUCCESS;
				}
			`,
		})),
	});
}
