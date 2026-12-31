import * as cmake from "cmake" with { source: "./cmake" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self", "headers"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://www.vulkan.org/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "Apache-2.0 AND MIT",
	name: "vulkan",
	repository: "https://github.com/KhronosGroup/Vulkan-Loader",
	version: "1.4.370",
	tag: "vulkan/1.4.370",
	provides: {
		headers: ["vulkan/vulkan.h"],
		libraries: [{ name: "vulkan", staticlib: false }],
	},
};

const tag = `vulkan-sdk-${metadata.version}.0`;

export function source() {
	const checksum =
		"sha256:9cee8f35624609197e5d9893867bd49b6be2c527099925bf782c916883abaff3";
	return std.download.fromGithub({
		checksum,
		owner: "KhronosGroup",
		repo: "Vulkan-Loader",
		source: "tag",
		tag,
	});
}

export function headers(...args: tg.Args<cmake.BuildArg>) {
	const checksum =
		"sha256:e5c30210ffe513138552c12f5e3cc98224c9982df6ed93a4b7c76e7a8524ac1e";
	const source = std.download.fromGithub({
		checksum,
		owner: "KhronosGroup",
		repo: "Vulkan-Headers",
		source: "tag",
		tag,
	});
	return cmake.build(
		{
			source,
			phases: { configure: { args: ["-DVULKAN_HEADERS_ENABLE_TESTS=OFF"] } },
		},
		...args,
	);
}

export type Arg = cmake.BuildArg;

/** The loader discovers the graphics drivers installed on the host. */
export async function self(...args: tg.Args<Arg>) {
	const arg = await cmake.arg({ source: source() }, ...args);
	std.assert.supportedHost(arg.host, metadata);
	const include = await tg.build(headers, { build: arg.build, host: arg.host });
	const loader = await cmake.build(arg, {
		phases: {
			configure: {
				args: [
					tg`-DCMAKE_PREFIX_PATH=${include}`,
					"-DBUILD_WSI_XCB_SUPPORT=OFF",
					"-DBUILD_WSI_XLIB_SUPPORT=OFF",
					"-DBUILD_WSI_XLIB_XRANDR_SUPPORT=OFF",
				],
			},
		},
	});
	return tg.directory(include, loader);
}

export default self;

export function test() {
	return std.assert.pkg(self, {
		...std.assert.defaultSpec(metadata),
		libraries: metadata.provides.libraries.map((library) => ({
			...library,
			testSource: `
				#include <vulkan/vulkan.h>
				int main(void) {
					uint32_t version;
					return vkEnumerateInstanceVersion(&version) != VK_SUCCESS ||
						version < VK_API_VERSION_1_2;
				}
			`,
		})),
	});
}
