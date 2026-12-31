import * as glslang from "glslang" with { source: "./glslang.tg.ts" };
import * as hwdata from "hwdata" with { source: "./hwdata.tg.ts" };
import * as libdisplayInfo from "libdisplay-info" with {
	source: "./libdisplay-info.tg.ts",
};
import * as libdrm from "libdrm" with { source: "./libdrm.tg.ts" };
import * as libffi from "libffi" with { source: "./libffi.tg.ts" };
import * as libinput from "libinput" with { source: "./libinput.tg.ts" };
import * as libseat from "libseat" with { source: "./libseat.tg.ts" };
import * as libxkbcommon from "libxkbcommon" with {
	source: "./libxkbcommon.tg.ts",
};
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as pixman from "pixman" with { source: "./pixman.tg.ts" };
import * as std from "std" with { source: "./std" };
import * as vulkan from "vulkan" with { source: "./vulkan.tg.ts" };
import * as wayland from "wayland" with { source: "./wayland.tg.ts" };
import * as waylandProtocols from "wayland-protocols" with {
	source: "./wayland-protocols.tg.ts",
};

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://wlroots.pages.freedesktop.org/wlroots/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "wlroots",
	repository: "https://gitlab.freedesktop.org/wlroots/wlroots",
	version: "0.20.2",
	tag: "wlroots/0.20.2",
	provides: { libraries: ["wlroots-0.20"] },
};

export function source() {
	const { name, repository, version } = metadata;
	const base = `${repository}/-/archive/${version}`;
	const checksum =
		"sha256:972c7ac44b17828f4702bfae7cd8347346a3fb5b2c1076cfa2c3fcedac5ec343";
	return std.download
		.extractArchive({ base, checksum, extension: ".tar.gz", name, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export async function deps() {
	return {
		...(await libinput.deps()),
		...(await std.deps({
			glslang: { build: glslang.self, kind: "buildtime" },
			hwdata: { build: hwdata.self, kind: "full" },
			libdisplayInfo: libdisplayInfo.self,
			libdrm: libdrm.self,
			libffi: libffi.self,
			libinput: { build: libinput.self, kind: "full" },
			libseat: libseat.self,
			libxkbcommon: libxkbcommon.self,
			pixman: pixman.self,
			vulkan: vulkan.self,
			wayland: { build: wayland.self, kind: "full" },
			waylandProtocols: { build: waylandProtocols.self, kind: "full" },
		})),
	};
}

export type Arg = meson.BuildArg & std.deps.Arg<typeof deps>;

export async function self(...args: tg.Args<Arg>) {
	const arg = await meson.arg(
		{
			deps,
			source: source(),
			phases: {
				prepare: 'export LDFLAGS="${LDFLAGS:-} -Wl,-rpath-link,$LIBRARY_PATH"',
				configure: {
					args: [
						"--default-library=both",
						"-Dauto_features=disabled",
						"-Dbackends=drm,libinput",
						"-Dexamples=false",
						"-Drenderers=vulkan",
						"-Dsession=enabled",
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
	const host = std.triple.host();
	const artifacts = await std.deps.artifacts(deps, { build: host, host });
	const runtimeDeps = Object.values(artifacts).filter(
		(artifact): artifact is tg.Directory => artifact !== undefined,
	);
	return std.assert.pkg(self, {
		libraries: std.assert.allLibraries(metadata.provides.libraries, {
			runtimeDeps,
			testSource: `
				#define WLR_USE_UNSTABLE
				#include <wlr/config.h>
				#include <wlr/render/pixman.h>
				#if !WLR_HAS_VULKAN_RENDERER || !WLR_HAS_DRM_BACKEND || !WLR_HAS_LIBINPUT_BACKEND
				#error The required backends are missing.
				#endif
				int main(void) {
					struct wlr_renderer *renderer = wlr_pixman_renderer_create();
					if (!renderer || !wlr_renderer_is_pixman(renderer)) return 1;
					wlr_renderer_destroy(renderer);
					return 0;
				}
			`,
		}),
	});
}
