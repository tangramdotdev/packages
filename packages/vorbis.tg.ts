import * as std from "std" with { source: "./std" };
import * as cmake from "cmake" with { source: "./cmake" };
import * as ogg from "ogg" with { source: "./ogg.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://xiph.org/vorbis",
	name: "vorbis",
	version: "1.3.7",
	tag: "vorbis/1.3.7",
	provides: {
		libraries: [
			{ name: "vorbis", dylib: false },
			{ name: "vorbisenc", dylib: false },
			{ name: "vorbisfile", dylib: false },
		],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:b33cc4934322bcbf6efcbacf49e3ca01aadbea4114ec9589d1b1e9d20f72954b";
	return std
		.download({
			url: `https://ftp.osuosl.org/pub/xiph/releases/${name}/lib${name}-${version}.tar.xz`,
			checksum,
			mode: "extract",
		})
		.then(tg.Directory.expect)
		.then((directory) => directory.get(`lib${name}-${version}`))
		.then(tg.Directory.expect);
}

export function deps() {
	return std.deps({
		ogg: ogg.self,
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
