import * as gettext from "gettext" with { source: "./gettext" };
import { cargo } from "rust" with { source: "./rust" };
import * as sphinx from "sphinx" with { source: "./sphinx" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://fishshell.com",
	license: "GPL-2.0-only AND LGPL-2.0-or-later AND MIT AND PSF-2.0",
	name: "fish",
	repository: "https://github.com/fish-shell/fish-shell",
	version: "4.10.0",
	tag: "fish/4.10.0",
	provides: {
		binaries: ["fish", "fish_indent", "fish_key_reader"],
	},
};

export function source() {
	const { version } = metadata;
	const checksum =
		"sha256:e124cba7d19b1cbe83d62a4f35c0aaea5a7e719fb44b12744874016ac67df76f";
	return std.download.fromGithub({
		checksum,
		owner: "fish-shell",
		repo: "fish-shell",
		source: "tag",
		tag: version,
	});
}

export function deps() {
	return std.deps({
		gettext: { build: gettext.self, kind: "buildtime" },
		sphinx: { build: sphinx.self, kind: "buildtime" },
	});
}

export type Arg = cargo.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const { config, ...arg }: cargo.ResolvedArg & Arg = await cargo.arg(
		{
			deps,
			// Fail the build if the manual pages for `--help` cannot be embedded.
			env: { FISH_BUILD_DOCS: "1" },
			// The workspace crates read the manual and translation sources at the workspace root.
			passthrough: true,
			source: source(),
			// The lockfile pins dependencies from Git repositories.
			useCargoVendor: true,
		},
		...args,
	);
	const output = await cargo.build(arg);
	if (config === undefined) return output;

	const fish = await output.get("bin/fish").then(tg.File.expect);
	return tg.directory(output, {
		"bin/fish": std.wrap(fish, {
			args: ["--init-command", tg`source "${tg.file(config)}"`],
			host: arg.target ?? arg.host,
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
	await std.assert.pkg(self, spec);

	// Check the completions, manual pages and translations embedded in the executable.
	for (const directory of [self(), runtime()]) {
		const script = std.sh`
			export HOME="$PWD"
			fish -c 'complete -C "fish --vers"' | grep -F -- --version
			fish -c 'status list-files man/man1/abbr.1' | grep abbr
			LC_ALL=de_DE.UTF-8 fish -c 'cd /missing; or true' 2>&1 | grep 'existiert nicht'
			touch ${tg.output}
		`;
		await std.build(script).env(directory);
	}
	return true;
}
