import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.gnu.org/software/bison/",
	license: "GPLv3",
	name: "bison",
	repository: "https://savannah.gnu.org/projects/bison/",
	version: "3.8.2",
	tag: "bison/3.8.2",
	provides: {
		// FIXME - yacc requires sed
		binaries: ["bison"],
		libraries: [
			{ name: "y", pkgConfigName: false, dylib: false, staticlib: true },
		],
	},
};

function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:9bba0214ccf7f1079c5d59210045227bcf619519840ebfa80cd3849cff5a5bf2";
	return std.download.fromGnu({
		compression: "xz",
		name,
		version,
		checksum,
	});
}

export type Arg = std.autotools.Arg;

export async function build(...args: tg.Args<Arg>) {
	let output = await std.autotools.build(
		{
			source: source(),
			phases: {
				configure: {
					args: [
						"--disable-dependency-tracking",
						"--disable-rpath",
						"--enable-relocatable",
					],
				},
			},
		},
		...args,
	);
	// Wrap with BISON_PKGDATADIR to locate m4 support files.
	const bins = ["bison", "yacc"];
	const datadir = await output.get("share/bison").then(tg.Directory.expect);
	for (const bin of bins) {
		const unwrappedBin = await output.get(`bin/${bin}`).then(tg.File.expect);
		output = await tg.directory(output, {
			[`bin/${bin}`]: std.wrap(unwrappedBin, {
				env: { BISON_PKGDATADIR: datadir },
			}),
		});
	}
	return output;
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
