import * as expat from "expat" with { source: "./expat.tg.ts" };
import * as freetype from "freetype" with { source: "./freetype.tg.ts" };
import * as gperf from "gperf" with { source: "./gperf.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://www.freedesktop.org/wiki/Software/fontconfig/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "fontconfig",
	repository: "https://gitlab.freedesktop.org/fontconfig/fontconfig",
	version: "2.18.4",
	tag: "fontconfig/2.18.4",
	provides: {
		libraries: [
			{ name: "fontconfig", pkgConfigName: "fontconfig", staticlib: false },
		],
	},
};

export function source() {
	const { name, repository, version } = metadata;
	const checksum =
		"sha256:cecf4125622ed674d5630b6deaeff43e3695afe197bdcc560363a1820d858112";
	return std.download
		.extractArchive({
			base: `${repository}/-/archive/${version}`,
			checksum,
			extension: ".tar.gz",
			name,
			version,
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export async function deps() {
	return {
		...(await freetype.deps()),
		...(await std.deps({
			expat: expat.self,
			freetype: freetype.self,
			gperf: { build: gperf.self, kind: "buildtime" },
		})),
	};
}

export type Arg = meson.BuildArg & std.deps.Arg<typeof deps>;

export async function self(...args: tg.Args<Arg>) {
	const resolved = await meson.arg(
		{
			deps,
			source: source(),
			// Use the host's font configuration under /etc/fonts and stage the installation in the output.
			prefixPath: "/",
			phases: {
				prepare: 'export LDFLAGS="${LDFLAGS:-} -Wl,-rpath-link,$LIBRARY_PATH"',
				configure: {
					args: [
						"-Dauto_features=disabled",
						"-Dcache-build=disabled",
						"-Dcache-dir=/var/cache/fontconfig",
						"-Dtemplate-dir=/usr/share/fontconfig/conf.avail",
						"-Dxml-backend=expat",
					],
				},
				install: { args: [tg`--destdir=${tg.output}`] },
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
				#include <fontconfig/fontconfig.h>
				#include <string.h>
				int main(void) {
					FcPattern *pattern = FcNameParse((const FcChar8 *)"Sans-14");
					if (!pattern) return 1;
					FcChar8 *family;
					int ok = FcPatternGetString(pattern, FC_FAMILY, 0, &family) == FcResultMatch &&
						strcmp((const char *)family, "Sans") == 0;
					FcPatternDestroy(pattern);
					return !ok;
				}
			`,
		})),
	});
}
