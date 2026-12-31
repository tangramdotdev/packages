import * as gperf from "gperf" with { source: "./gperf.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://github.com/eudev-project/eudev",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "LGPL-2.1-or-later",
	name: "libudev",
	repository: "https://github.com/eudev-project/eudev",
	version: "3.3.2",
	tag: "libudev/3.3.2",
	provides: {
		headers: ["libudev.h"],
		libraries: ["udev"],
	},
};

export function source() {
	const { version } = metadata;
	const checksum =
		"sha256:ccd413076d331ca0e59a33e6f0e1613fba117af7d8a27d34530e88825ba24579";
	return std.download.fromGithub({
		checksum,
		owner: "eudev-project",
		repo: "eudev",
		source: "release",
		tag: `v${version}`,
		version,
	});
}

export function deps() {
	return std.deps({
		gperf: { build: gperf.self, kind: "buildtime" },
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function self(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{
			deps,
			source: source(),
			phases: {
				configure: {
					args: ["--disable-programs", "--enable-static"],
				},
			},
		},
		...args,
	);
	std.assert.supportedHost(arg.host, metadata);
	return std.autotools.build(arg);
}

export default self;

export function test() {
	return std.assert.pkg(self, {
		...std.assert.defaultSpec(metadata),
		libraries: std.assert.allLibraries(metadata.provides.libraries, {
			testSource: `
				#include <libudev.h>
				int main(void) {
					struct udev *udev = udev_new();
					if (!udev) return 1;
					udev_unref(udev);
					return 0;
				}
			`,
		}),
	});
}
