import * as std from "std" with { source: "./std" };
import * as bash from "bash" with { source: "./bash.tg.ts" };
import coreutils from "coreutils" with { source: "./coreutils.tg.ts" };
import * as grep from "gnugrep" with { source: "./gnugrep.tg.ts" };
import * as sed from "gnused" with { source: "./gnused.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.gnu.org/software/libtool",
	license: "GPL-3.0-or-later",
	name: "libtool",
	repository: "https://git.savannah.gnu.org/git/libtool.git",
	run: "libtool",
	version: "2.6.2",
	tag: "libtool/2.6.2",
	provides: {
		binaries: ["libtool", "libtoolize"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:2ef1067c16c97db930fd740cc9bc3d3ba9a583804ae5ac42cc3e8719e49e191e";
	return std.download.fromGnu({
		name,
		version,
		compression: "xz",
		checksum,
	});
}

export type Arg = std.autotools.Arg;

export async function self(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{
			source: source(),
		},
		...args,
	);

	let output = await std.autotools.build(arg);
	const host = arg.host;
	// Add a symlink to the m4 macros.
	output = await tg.directory(output, {
		[`share/libtool/m4`]: tg.symlink("../aclocal"),
	});

	const grepArtifact = await grep.self({ host });
	const sedArtifact = await sed.self({ host });
	const coreutilsArtifact = await coreutils({ host });

	const bashScripts = ["libtool", "libtoolize"];
	for (const scriptName of bashScripts) {
		const rawFile = tg.File.expect(await output.get(`bin/${scriptName}`));

		// The configure step hardcodes absolute paths to build-time tools
		// (e.g. SED="/path/to/sed"). These unconditional assignments
		// override the wrapper's env vars. Patch them to conditional
		// assignments so the wrapper's values take precedence.
		let content = await rawFile.text;
		for (const varName of ["SED", "GREP", "FGREP", "EGREP"]) {
			content = content.replace(
				new RegExp(`^${varName}="([^"]+)"$`, "gm"),
				`${varName}="\${${varName}:-$1}"`,
			);
		}
		const patchedFile = await tg.file({ contents: content, executable: true });

		const scriptEnv = std.env.arg(
			grepArtifact,
			sedArtifact,
			coreutilsArtifact,
			{
				["_lt_pkgdatadir"]: tg.Mutation.setIfUnset(tg`${output}/share/libtool`),
				EGREP: tg.Mutation.setIfUnset(tg`${grepArtifact}/bin/grep -E`),
				FGREP: tg.Mutation.setIfUnset(tg`${grepArtifact}/bin/grep -F`),
				GREP: tg.Mutation.setIfUnset(tg`${grepArtifact}/bin/grep`),
				SED: tg.Mutation.setIfUnset(tg`${sedArtifact}/bin/sed`),
			},
		);
		output = await tg.directory(output, {
			[`bin/${scriptName}`]: bash.wrapScript(patchedFile, host, scriptEnv),
		});
	}

	return output;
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
