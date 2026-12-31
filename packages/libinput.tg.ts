import * as libevdev from "libevdev" with { source: "./libevdev.tg.ts" };
import * as libudev from "libudev" with { source: "./libudev.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://wayland.freedesktop.org/libinput/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "libinput",
	repository: "https://gitlab.freedesktop.org/libinput/libinput",
	version: "1.31.3",
	tag: "libinput/1.31.3",
	provides: {
		libraries: [{ name: "input", pkgConfigName: "libinput", staticlib: false }],
	},
};

export function source() {
	const { name, repository, version } = metadata;
	const base = `${repository}/-/archive/${version}`;
	const checksum =
		"sha256:01414457befc3d1c68a328ebe01eacec8e7077a4ff08e181f5659daf9f50930e";
	return std.download
		.extractArchive({ base, checksum, extension: ".tar.gz", name, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		libevdev: libevdev.self,
		libudev: libudev.self,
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
						"-Ddebug-gui=false",
						"-Dlibwacom=false",
						"-Dlua-plugins=disabled",
						"-Dmtdev=false",
						"-Dtests=false",
					],
				},
			},
		},
		...args,
	);
	std.assert.supportedHost(arg.host, metadata);
	const output = await meson.build(arg);
	return std.directory.keepSubdirectories(output, "include", "lib", "share");
}

export default self;

export function test() {
	return std.assert.pkg(self, {
		libraries: metadata.provides.libraries.map((library) => ({
			...library,
			runtimeDeps: [libevdev.self(), libudev.self()],
			testSource: `
				#include <libinput.h>
				int main(void) {
					return !libinput_config_status_to_str(LIBINPUT_CONFIG_STATUS_SUCCESS);
				}
			`,
		})),
	});
}
