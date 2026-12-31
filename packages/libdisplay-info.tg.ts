import * as hwdata from "hwdata" with { source: "./hwdata.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://emersion.pages.freedesktop.org/libdisplay-info/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "libdisplay-info",
	repository: "https://gitlab.freedesktop.org/emersion/libdisplay-info",
	version: "0.4.0",
	tag: "libdisplay-info/0.4.0",
	provides: {
		libraries: [{ name: "display-info", pkgConfigName: "libdisplay-info" }],
	},
};

export function source() {
	const { name, repository, version } = metadata;
	const base = `${repository}/-/releases/${version}/downloads`;
	const checksum =
		"sha256:43b180baa143e2035654759d84e2b2f5ee77d5fe817c423838c7fe59c0d68459";
	return std.download
		.extractArchive({ base, checksum, extension: ".tar.xz", name, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		hwdata: { build: hwdata.self, kind: "full" },
		python: { build: python.self, kind: "buildtime" },
	});
}

export type Arg = meson.BuildArg & std.deps.Arg<typeof deps>;

export async function self(...args: tg.Args<Arg>) {
	const arg = await meson.arg(
		{
			deps,
			source: source(),
			phases: { configure: { args: ["--default-library=both"] } },
		},
		...args,
	);
	std.assert.supportedHost(arg.host, metadata);
	return meson.build(arg);
}

export default self;

export function test() {
	return std.assert.pkg(self, std.assert.defaultSpec(metadata));
}
