import * as nasm from "nasm" with { source: "./nasm.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.ffmpeg.org/",
	name: "FFmpeg",
	repository: "https://github.com/FFmpeg/FFmpeg",
	run: "ffmpeg",
	version: "8.1.2",
	tag: "ffmpeg/8.1.2",
	provides: {
		binaries: ["ffmpeg", "ffprobe"],
		libraries: [
			{ name: "avcodec", dylib: false },
			{ name: "avdevice", dylib: false },
			{ name: "avfilter", dylib: false },
			{ name: "avformat", dylib: false },
			{ name: "avutil", dylib: false },
			{ name: "swresample", dylib: false },
			{ name: "swscale", dylib: false },
		],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:9fd092511605bbebafe095ea6d38d9e40f34d12f7386e1258372df8be0576eb7";
	const owner = name;
	const repo = name;
	const tag = `n${version}`;
	return std.download.fromGithub({
		owner,
		repo,
		tag,
		checksum,
		source: "tag",
	});
}

export function deps() {
	return std.deps({
		nasm: { build: nasm.self, kind: "buildtime" },
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export function self(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			source: source(),
			deps,
			phases: {
				configure: { args: ["--disable-stripping"] },
			},
		},
		...args,
	);
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	return await std.assert.pkg(self, {
		// ffmpeg uses -version (single dash), not --version.
		binaries: std.assert.allBinaries(["ffmpeg", "ffprobe"], {
			testArgs: ["-version"],
			snapshot: metadata.version,
		}),
		// Static-only libs need `pkg-config --libs --static` for transitive deps;
		// the test framework uses `--libs` without `--static`, so skip link tests.
	});
}
