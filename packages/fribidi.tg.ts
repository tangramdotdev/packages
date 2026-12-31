import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://github.com/fribidi/fribidi",
	license: "LGPL-2.1-or-later AND Unicode-DFS-2016",
	name: "fribidi",
	repository: "https://github.com/fribidi/fribidi",
	version: "1.0.18",
	tag: "fribidi/1.0.18",
	provides: {
		libraries: ["fribidi"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:1de5e8073d035388b71d0b2d452b1da1f8caeea8a7702997b401fe1b6250727f";
	return std.download.fromGithub({
		checksum,
		compression: "xz",
		owner: name,
		repo: name,
		source: "release",
		tag: `v${version}`,
		version,
	});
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
						"-Dbin=false",
						"-Ddocs=false",
						"-Dtests=false",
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
			pkgConfigName: "fribidi",
			testSource: `
				#include <fribidi.h>
				#include <string.h>
				int main(void) {
					const FriBidiChar input[] = { 'A', 0x05D0, 0x05D1 };
					const FriBidiChar expected[] = { 'A', 0x05D1, 0x05D0 };
					FriBidiChar output[3];
					FriBidiParType direction = FRIBIDI_PAR_LTR;
					if (!fribidi_log2vis(input, 3, &direction, output, NULL, NULL, NULL)) return 1;
					return memcmp(output, expected, sizeof(expected)) != 0;
				}
			`,
		}),
	});
}
