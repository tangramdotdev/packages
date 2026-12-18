import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.nasm.us/",
	name: "nasm",
	repository: "https://github.com/netwide-assembler/nasm",
	run: "nasm",
	version: "3.02",
	tag: "nasm/3.02",
	provides: {
		binaries: ["nasm", "ndisasm"],
	},
};

export async function source() {
	std.download;
	const { name, version } = metadata;
	const checksum =
		"sha256:f504227b2f529e658d41629075f0503b38d67d790af345f34eba4af60c6a5998";
	return std
		.download({
			url: `https://www.nasm.us/pub/${name}/releasebuilds/${version}/nasm-${version}.tar.gz`,
			checksum,
			mode: "extract",
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = std.autotools.Arg;

export function self(...args: tg.Args<Arg>) {
	return std.autotools.build({ source: source() }, ...args);
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	// nasm and ndisasm use -v for version, not --version.
	return await std.assert.pkg(self, {
		binaries: [
			{ name: "nasm", testArgs: ["-v"], snapshot: metadata.version },
			{ name: "ndisasm", testArgs: ["-v"], snapshot: metadata.version },
		],
	});
}
