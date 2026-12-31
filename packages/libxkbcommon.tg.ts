import * as bison from "bison" with { source: "./bison.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };
import * as xkeyboardConfig from "xkeyboard-config" with {
	source: "./xkeyboard-config.tg.ts",
};

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://xkbcommon.org/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "libxkbcommon",
	repository: "https://github.com/xkbcommon/libxkbcommon",
	version: "1.13.1",
	tag: "libxkbcommon/1.13.1",
	provides: { libraries: ["xkbcommon"] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:aeb951964c2f7ecc08174cb5517962d157595e9e3f38fc4a130b91dc2f9fec18";
	return std.download.fromGithub({
		checksum,
		owner: "xkbcommon",
		repo: name,
		source: "tag",
		tag: `xkbcommon-${version}`,
	});
}

export function deps() {
	return std.deps({
		bison: { build: bison.self, kind: "buildtime" },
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
						"-Denable-tools=false",
						"-Denable-wayland=false",
						"-Denable-x11=false",
						"-Denable-xkbregistry=false",
						"-Dxkb-config-root=/usr/share/X11/xkb",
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

export async function test() {
	return std.assert.pkg(self, {
		env: { XKB_CONFIG_ROOT: await tg`${xkeyboardConfig.self()}/share/X11/xkb` },
		libraries: std.assert.allLibraries(metadata.provides.libraries, {
			testSource: `
				#include <xkbcommon/xkbcommon.h>
				int main(void) {
					struct xkb_context *context = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
					if (!context) return 1;
					struct xkb_keymap *keymap = xkb_keymap_new_from_names(context, NULL, XKB_KEYMAP_COMPILE_NO_FLAGS);
					if (!keymap) return 1;
					xkb_keymap_unref(keymap);
					xkb_context_unref(context);
					return 0;
				}
			`,
		}),
	});
}
