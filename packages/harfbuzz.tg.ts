import * as freetype from "freetype" with { source: "./freetype.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://harfbuzz.github.io/",
	license: "MIT",
	name: "harfbuzz",
	repository: "https://github.com/harfbuzz/harfbuzz",
	version: "15.0.0",
	tag: "harfbuzz/15.0.0",
	provides: {
		libraries: [
			{ name: "harfbuzz", pkgConfigName: "harfbuzz", staticlib: false },
		],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:968536e9abd782f07f7954044c0c4020199fcdd39b41d221ec42d2a3be4a44df";
	return std.download.fromGithub({
		checksum,
		compression: "xz",
		owner: name,
		repo: name,
		source: "release",
		tag: version,
		version,
	});
}

export async function deps() {
	return {
		...(await freetype.deps()),
		...(await std.deps({ freetype: freetype.self })),
	};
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
						"-Dauto_features=disabled",
						"-Dfreetype=enabled",
						"-Dgpu=disabled",
						"-Draster=disabled",
						"-Dsubset=disabled",
						"-Dtests=disabled",
						"-Dutilities=disabled",
						"-Dvector=disabled",
						"-Dwith_libstdcxx=true",
					],
				},
			},
		},
		...args,
	);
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
				#include <hb.h>
				int main(void) {
					hb_buffer_t *buffer = hb_buffer_create();
					hb_buffer_add_utf8(buffer, "abc", -1, 0, -1);
					hb_buffer_guess_segment_properties(buffer);
					int ok = hb_buffer_get_direction(buffer) == HB_DIRECTION_LTR &&
						hb_buffer_get_script(buffer) == HB_SCRIPT_LATIN;
					hb_buffer_destroy(buffer);
					return !ok;
				}
			`,
		})),
	});
}
