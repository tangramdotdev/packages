import * as cmake from "cmake" with { source: "./cmake" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://www.khronos.org/opengles/sdk/tools/Reference-Compiler/",
	license: "https://github.com/KhronosGroup/glslang/blob/main/LICENSE.txt",
	name: "glslang",
	repository: "https://github.com/KhronosGroup/glslang",
	version: "16.7.0",
	tag: "glslang/16.7.0",
	provides: { binaries: ["glslang"] },
};

export function source() {
	const checksum =
		"sha256:c0e4fff6c3399ef024b01c26153763e31ac82306709c5fb02da43f37407d1e4c";
	return std.download.fromGithub({
		checksum,
		owner: "KhronosGroup",
		repo: metadata.name,
		source: "tag",
		tag: "vulkan-sdk-1.4.370.0",
	});
}

export function deps() {
	return std.deps({ python: { build: python.self, kind: "buildtime" } });
}

export type Arg = cmake.BuildArg & std.deps.Arg<typeof deps>;

export function self(...args: tg.Args<Arg>) {
	return cmake.build(
		{
			deps,
			source: source(),
			phases: {
				configure: {
					args: [
						"-DCMAKE_BUILD_TYPE=Release",
						"-DENABLE_HLSL=OFF",
						"-DENABLE_OPT=OFF",
						"-DGLSLANG_TESTS=OFF",
					],
				},
			},
		},
		...args,
	);
}

export default self;

export async function test() {
	const compiler = await tg.build(self);
	const shader = tg.file(
		"#version 450\nvoid main() { gl_Position = vec4(0.0); }\n",
	);
	const spirv = await std.build`glslang -V -S vert ${shader} -o ${tg.output}`
		.env(compiler)
		.then(tg.File.expect);
	tg.assert((await spirv.length) > 0);
	return true;
}
