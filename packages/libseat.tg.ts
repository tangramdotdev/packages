import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://sr.ht/~kennylevinsen/seatd/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "libseat",
	repository: "https://git.sr.ht/~kennylevinsen/seatd",
	version: "0.9.3",
	tag: "libseat/0.9.3",
	provides: { headers: ["libseat.h"], libraries: ["seat"] },
};

export function source() {
	const { repository, version } = metadata;
	const checksum =
		"sha256:302564d54d8e28191fadfd734f2675ecb0c9e0615a58011b89ef15dfa4dbaa96";
	return std.download
		.extractArchive({
			checksum,
			url: `${repository}/archive/${version}.tar.gz`,
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = meson.BuildArg;

export async function self(...args: tg.Args<Arg>) {
	const arg = await meson.arg(
		{
			source: source(),
			phases: {
				configure: {
					args: [
						"--default-library=both",
						"-Dlibseat-logind=disabled",
						"-Dserver=disabled",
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
	return std.assert.pkg(self, std.assert.defaultSpec(metadata));
}
