import * as ncurses from "ncurses" with { source: "./ncurses.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.vim.org/",
	name: "vim",
	license:
		"https://github.com/vim/vim/blob/c8b47f26d8ae0db2d65a1cd34d7e34a2c7a6b462/LICENSE",
	repository: "https://github.com/vim/vim",
	version: "9.2.0",
	tag: "vim/9.2.0",
	provides: {
		binaries: ["vim"],
	},
};

export function source() {
	const { name, version } = metadata;
	const owner = name;
	const repo = name;
	const tag = `v${version}`;
	const checksum =
		"sha256:9c60fc4488d78bbca9069e74e9cfafd006bdfcece5bb0971eac6268531f1b51f";
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "tag",
		tag,
	});
}

export function deps() {
	return std.deps({
		ncurses: ncurses.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg(
		{
			source: source(),
			deps,
			buildInTree: true,
			fortifySource: false,
			phases: {
				configure: { args: ["--with-tlib=ncursesw"] },
			},
		},
		...args,
	);
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;
	const output = await std.autotools.build(arg);
	if (config === undefined) return output;

	const vim = await output.get("bin/vim").then(tg.File.expect);
	return tg.directory(output, {
		"bin/vim": std.wrap(vim, {
			args: ["-u", tg.file(config)],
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
	const majorMinor = metadata.version.split(".").slice(0, 2).join(".");
	const spec = {
		...std.assert.defaultSpec(metadata),
		binaries: std.assert.allBinaries(metadata.provides.binaries, {
			snapshot: majorMinor,
		}),
	};
	return await std.assert.pkg(self, spec);
}
