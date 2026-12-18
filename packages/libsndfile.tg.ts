import * as cmake from "cmake" with { source: "./cmake" };
import * as flac from "flac" with { source: "./flac.tg.ts" };
import * as ogg from "ogg" with { source: "./ogg.tg.ts" };
import * as opus from "opus" with { source: "./opus.tg.ts" };
import * as vorbis from "vorbis" with { source: "./vorbis.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	license: "LGPL-2.1",
	name: "libsndfile",
	repository: "https://github.com/libsndfile/libsndfile",
	version: "1.2.2",
	tag: "libsndfile/1.2.2",
	provides: {
		libraries: [{ name: "sndfile", dylib: false }],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:3799ca9924d3125038880367bf1468e53a1b7e3686a934f098b7e1d286cdb80e";
	const owner = "libsndfile";
	const repo = name;
	const tag = version;

	return std.download.fromGithub({
		checksum,
		compression: "xz",
		owner,
		repo,
		source: "release",
		tag,
		version,
	});
}

export function deps() {
	return std.deps({
		flac: flac.self,
		ogg: ogg.self,
		opus: opus.self,
		vorbis: vorbis.self,
	});
}

export type Arg = cmake.BuildArg & std.deps.Arg<typeof deps>;

export function self(...args: tg.Args<Arg>) {
	return cmake.build(
		{
			source: source(),
			deps,
			phases: {
				configure: {
					args: ["-DCMAKE_POLICY_VERSION_MINIMUM=3.5"],
				},
			},
		},
		...args,
	);
}

export function pkgConfig(...args: tg.Args<Arg>) {
	return std.env.arg({
		PKG_CONFIG_PATH: tg.Mutation.suffix(tg`${self(...args)}/lib/pkgconfig`, ":"),
	});
}

export default self;

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
