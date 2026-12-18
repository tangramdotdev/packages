import * as std from "std" with { source: "./std" };
import * as cmake from "cmake" with { source: "./cmake" };
import * as ogg from "ogg" with { source: "./ogg.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://xiph.org/flac",
	name: "flac",
	run: "flac",
	version: "1.5.0",
	tag: "flac/1.5.0",
	provides: {
		binaries: ["flac", "metaflac"],
		libraries: [
			{ name: "FLAC", pkgConfigName: "flac", dylib: false },
			{ name: "FLAC++", pkgConfigName: "flac++", dylib: false },
		],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:f2c1c76592a82ffff8413ba3c4a1299b6c7ab06c734dee03fd88630485c2b920";
	return std
		.download({
			url: `https://ftp.osuosl.org/pub/xiph/releases/${name}/${name}-${version}.tar.xz`,
			checksum,
			mode: "extract",
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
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

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
