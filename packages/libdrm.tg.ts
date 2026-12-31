import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://dri.freedesktop.org/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "libdrm",
	repository: "https://gitlab.freedesktop.org/mesa/drm",
	version: "2.4.134",
	tag: "libdrm/2.4.134",
	provides: { libraries: ["drm"] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:ac5e74d157830eb8bee44c6a6bf3ad49774ef0dd2a72bdad74a8f20308b52a95";
	return std.download
		.extractArchive({
			base: "https://dri.freedesktop.org/libdrm",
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
		python: { build: python.self, kind: "buildtime" },
	});
}

export type Arg = meson.BuildArg & std.deps.Arg<typeof deps>;

export async function self(...args: tg.Args<Arg>) {
	const arg = await meson.arg(
		{
			deps,
			source: source(),
			phases: {
				configure: {
					args: [
						"--default-library=both",
						"-Dauto_features=disabled",
						"-Dtests=false",
					],
				},
			},
		},
		...args,
	);
	std.assert.supportedHost(arg.host, metadata);
	return meson.build(arg);
}

export default self;

export function test() {
	return std.assert.pkg(self, {
		libraries: std.assert.allLibraries(metadata.provides.libraries, {
			testSource: `
				#include <xf86drm.h>
				int main(void) {
					return drmGetNodeTypeFromFd(-1) != -1;
				}
			`,
		}),
	});
}
