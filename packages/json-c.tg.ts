import * as cmake from "cmake" with { source: "./cmake" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://json-c.github.io/json-c/",
	license: "MIT",
	name: "json-c",
	repository: "https://github.com/json-c/json-c",
	version: "0.19",
	tag: "json-c/0.19",
	provides: {
		headers: ["json-c/json.h"],
		libraries: ["json-c"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:37ad0249902e301bd9052bf712e511fcc6acff4ecaad4b5900aad9ce564e26de";
	return std.download
		.extractArchive({
			base: "https://s3.amazonaws.com/json-c_releases/releases",
			checksum,
			extension: ".tar.gz",
			name,
			version,
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = cmake.BuildArg;

export function self(...args: tg.Args<Arg>) {
	return cmake.build(
		{
			source: source(),
			phases: {
				configure: { args: ["-DBUILD_APPS=OFF", "-DBUILD_TESTING=OFF"] },
			},
		},
		...args,
	);
}

export default self;

export function test() {
	return std.assert.pkg(self, {
		...std.assert.defaultSpec(metadata),
		libraries: std.assert.allLibraries(metadata.provides.libraries, {
			testSource: `
				#include <json-c/json.h>
				int main(void) {
					struct json_object *value = json_tokener_parse("42");
					int result = json_object_get_int(value);
					json_object_put(value);
					return result != 42;
				}
			`,
		}),
	});
}
