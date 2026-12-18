import * as std from "std" with { source: "./std" };
import systemHeadersPatch from "./std/utils/gzip-system-headers.patch" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.gnu.org/software/gzip",
	license: "GPL-3.0-or-later",
	name: "gzip",
	repository: "https://git.savannah.gnu.org/git/gzip.git",
	run: "gzip",
	version: "1.15",
	tag: "gzip/1.15",
	provides: {
		binaries: ["gzip"],
	},
};

async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:9aa0cc780dec156b8282844833b342ab7cb08c25d2cd9a1869cdd0df31deff48";
	const source = await std.download.fromGnu({
		name,
		version,
		compression: "xz",
		checksum,
	});
	return std.patch(source, systemHeadersPatch);
}

const scriptNames = [
	"gunzip",
	"gzexe",
	"uncompress",
	"zcat",
	"zcmp",
	"zdiff",
	"zegrep",
	"zfgrep",
	"zforce",
	"zgrep",
	"zmore",
	"znew",
];

export type Arg = std.autotools.Arg;

export async function self(...args: tg.Args<Arg>) {
	let output = await std.autotools.build(
		{
			source: source(),
			phases: {
				configure: { args: ["--disable-dependency-tracking"] },
			},
		},
		...args,
	);
	for (const path of scriptNames) {
		const file = tg.File.expect(await output.get(`bin/${path}`));
		const wrappedFile = changeShebang(file);
		output = await tg.directory(output, {
			[`bin/${path}`]: wrappedFile,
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

/** Given a file containing a shell script, change the given shebang to use /usr/bin/env.  The SDK will place bash on the path.  */
export async function changeShebang(scriptFile: tg.File) {
	// Ensure the file has a shebang.
	const metadata = await std.file.executableMetadata(scriptFile);
	tg.assert(metadata.format === "shebang");

	// Replace the first line with a new shebang.
	const fileContents = await scriptFile.text;
	const firstNewlineIndex = fileContents.indexOf("\n");
	if (firstNewlineIndex === -1) {
		return tg.unreachable(
			"Could not find newline in file contents, but we asserted it begins with a shebang.",
		);
	}
	const fileWithoutShebangLine = fileContents.substring(firstNewlineIndex + 1);
	const newFileContents = `#!/usr/bin/env bash\n${fileWithoutShebangLine}`;
	const newFile = tg.file({ contents: newFileContents, executable: true });
	return newFile;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
