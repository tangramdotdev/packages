import * as expat from "expat" with { source: "./expat.tg.ts" };
import * as libffi from "libffi" with { source: "./libffi.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://wayland.freedesktop.org/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "wayland",
	repository: "https://gitlab.freedesktop.org/wayland/wayland",
	version: "1.26.0",
	tag: "wayland/1.26.0",
	provides: {
		binaries: ["wayland-scanner"],
		headers: ["wayland-client.h", "wayland-server.h"],
		libraries: [
			"wayland-client",
			"wayland-cursor",
			"wayland-egl",
			"wayland-server",
		],
	},
};

export function source() {
	const { name, repository, version } = metadata;
	const base = `${repository}/-/releases/${version}/downloads`;
	const checksum =
		"sha256:64176eaa46e4969903e286f8e5ef8331affc17fdf03ac9b58381d2b23162b7a3";
	return std.download
		.extractArchive({ base, checksum, extension: ".tar.xz", name, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		expat: expat.self,
		libffi: libffi.self,
		python: { build: python.self, kind: "buildtime" },
	});
}

export type Arg = meson.BuildArg & std.deps.Arg<typeof deps>;

export async function self(...args: tg.Args<Arg>) {
	const resolved = await meson.arg(
		{
			deps,
			source: source(),
			phases: {
				configure: {
					args: [
						"--default-library=both",
						"-Ddocumentation=false",
						"-Ddtd_validation=false",
						"-Dtests=false",
					],
				},
			},
		},
		...args,
	);
	std.assert.supportedHost(resolved.host, metadata);
	return meson.build(resolved);
}

export default self;

export function test() {
	return std.assert.pkg(self, {
		...std.assert.defaultSpec(metadata),
		libraries: std.assert.allLibraries(metadata.provides.libraries, {
			runtimeDeps: [libffi.self()],
		}),
	});
}
