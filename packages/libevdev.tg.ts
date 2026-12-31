import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://www.freedesktop.org/wiki/Software/libevdev/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "libevdev",
	repository: "https://gitlab.freedesktop.org/libevdev/libevdev",
	version: "1.13.7",
	tag: "libevdev/1.13.7",
	provides: { libraries: [{ name: "evdev", pkgConfigName: "libevdev" }] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:0caf824971108f15bb2ad356433bae198d7d3bf1e82d43f63626e069e060bfa6";
	return std.download
		.extractArchive({
			base: "https://www.freedesktop.org/software/libevdev",
			extension: ".tar.xz",
			name,
			version,
			checksum,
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
						"-Ddocumentation=disabled",
						"-Dtests=disabled",
						"-Dtools=disabled",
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
		libraries: metadata.provides.libraries.map((library) => ({
			...library,
			testSource: `
				#include <libevdev/libevdev.h>
				int main(void) {
					return libevdev_event_code_from_name(EV_KEY, "KEY_A") != KEY_A;
				}
			`,
		})),
	});
}
