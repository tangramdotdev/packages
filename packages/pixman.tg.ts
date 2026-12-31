import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://www.pixman.org/",
	license: "MIT",
	name: "pixman",
	repository: "https://gitlab.freedesktop.org/pixman/pixman",
	version: "0.46.2",
	tag: "pixman/0.46.2",
	provides: {
		libraries: ["pixman-1"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:3e0de5ba6e356916946a3d958192f15505dcab85134771bfeab4ce4e29bbd733";
	return std.download
		.extractArchive({
			base: "https://cairographics.org/releases",
			checksum,
			extension: ".tar.gz",
			name,
			version,
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = meson.BuildArg;

export function self(...args: tg.Args<Arg>) {
	return meson.build(
		{
			source: source(),
			phases: {
				configure: {
					args: [
						"--default-library=both",
						"-Ddemos=disabled",
						"-Dtests=disabled",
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
		libraries: std.assert.allLibraries(metadata.provides.libraries, {
			testSource: `
				#include <pixman.h>
				int main(void) {
					return pixman_version() != PIXMAN_VERSION;
				}
			`,
		}),
	});
}
