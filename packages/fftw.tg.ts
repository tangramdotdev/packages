import * as std from "std" with { source: "./std" };
import coreutils from "coreutils" with { source: "./coreutils.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.fftw.org/",
	license: "GPL-2.0-or-later",
	name: "fftw",
	repository: "https://github.com/FFTW/fftw3",
	version: "3.3.11",
	tag: "fftw/3.3.11",
	provides: {
		binaries: ["fftw-wisdom", "fftw-wisdom-to-conf"],
		libraries: ["fftw3"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:5630c24cdeb33b131612f7eb4b1a9934234754f9f388ff8617458d0be6f239a1";
	const extension = ".tar.gz";
	const base = `https://fftw.org/pub/${name}`;
	return await std.download
		.extractArchive({ checksum, base, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = std.autotools.Arg;

export async function build(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg({ source: source() }, ...args);

	// Configure args based on OS.
	const os = std.triple.os(arg.host);
	const configureArgs = [
		"--disable-dependency-tracking",
		"--enable-shared",
		"--enable-static",
		"--enable-threads",
	];
	if (os === "linux") {
		configureArgs.push("--enable-openmp");
	}

	const output = await std.autotools.build({
		...arg,
		phases: { configure: { args: configureArgs } },
	});

	// fftw-wisdom-to-conf expects coreutils like `cat` available in the env.
	const coreutilsArtifact = coreutils({ host: arg.host });
	const unwrapped = await output
		.get("bin/fftw-wisdom-to-conf")
		.then(tg.File.expect);
	const wrapped = await std.wrap(unwrapped, {
		env: std.env.arg(coreutilsArtifact),
	});
	return tg.directory(output, { ["bin/fftw-wisdom-to-conf"]: wrapped });
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
