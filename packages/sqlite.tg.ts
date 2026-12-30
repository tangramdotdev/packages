import * as ncurses from "ncurses" with { source: "./ncurses.tg.ts" };
import * as readline from "readline" with { source: "./readline.tg.ts" };
import * as std from "std" with { source: "./std" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.sqlite.org/",
	name: "sqlite",
	license: "https://sqlite.org/src/file?name=LICENSE.md&ci=trunk",
	repository: "https://www.sqlite.org/src/",
	version: "3.54.0",
	tag: "sqlite/3.54.0",
	provides: {
		binaries: ["sqlite3"],
		headers: ["sqlite3.h"],
		libraries: ["sqlite3"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:134ec0802dda5795816e25d25872d20b312cb3973438c49b30bc40b7705ea9ed";
	const extension = ".tar.gz";

	function produceVersion(version: string) {
		const [major, minor, patch] = version.split(".");
		tg.assert(major);
		tg.assert(minor);
		tg.assert(patch);
		return `${major}${minor.padEnd(3, "0")}${patch.padEnd(3, "0")}`;
	}

	const packageName = `${name}-autoconf-${produceVersion(version)}`;
	const base = `https://www.sqlite.org/2026`;
	return std.download
		.extractArchive({ checksum, base, packageName, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		ncurses: ncurses.self,
		readline: readline.self,
		zlib: zlib.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg({ source: source(), deps }, ...args);
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;
	const output = await std.autotools.build(arg);
	if (config === undefined) return output;

	const sqlite3 = await output.get("bin/sqlite3").then(tg.File.expect);
	return tg.directory(output, {
		"bin/sqlite3": std.wrap(sqlite3, {
			args: ["-init", tg.file(config)],
			host: arg.host,
		}),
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
