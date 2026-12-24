import delta from "delta" with { source: "../../../packages/delta.tg.ts" };
import eza from "eza" with { source: "../../../packages/eza.tg.ts" };
import git from "git" with { source: "../../../packages/git.tg.ts" };
import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import just from "just" with { source: "../../../packages/just.tg.ts" };
import ripgrep from "ripgrep" with {
	source: "../../../packages/ripgrep.tg.ts",
};
import starship from "starship" with {
	source: "../../../packages/starship.tg.ts",
};
import * as std from "std" with { source: "../../../packages/std" };
import files from "./home" with { type: "directory" };

export function tools() {
	return std.env.arg(
		helix,
		git,
		delta,
		eza,
		just,
		ripgrep,
		tg.build(starship, { proxy: false }),
		{
			BUILD_MODE: tg.Mutation.setIfUnset("debug"),
			EDITOR: "hx",
			ENV_NAME: "dev",
			VISUAL: "hx",
		},
	);
}

// On the host, select just the settings we want to override.
export async function env() {
	const env = await tg.build(tools);
	const hx = std.env.which({ env, name: "hx" });
	const config = files.get(".config/helix/config.toml").then(tg.File.expect);
	const wrapped = std.wrap(hx, { args: ["--config", config] });
	const gitConfig = tg.file(
		"[include]\n\tpath = ~/.gitconfig\n",
		files.get(".gitconfig").then(tg.File.expect),
	);
	return std.env(env, tg.directory({ "bin/hx": wrapped }), {
		GIT_CONFIG_GLOBAL: gitConfig,
	});
}

// Use the writable copy of the dotfiles in the sandbox selected by the CLI.
export async function self(...args: string[]) {
	const env = await tg.build(tools);

	// Keep edits and deletions when reusing a home.
	const root =
		tg.process.env.KEEP_HOME === "1"
			? tg.process.env.TMPDIR || "/tmp"
			: await tg.host.mkdtemp();
	const home = `${root}/profile`;
	if (!(await tg.host.exists(home))) {
		await tg.checkout({ nodes: [files.id], path: home, lock: null });
	}

	const [executable = "bash", ...rest] = args;
	await tg
		.exec({ executable, args: args.length ? rest : ["-i"], cwd: home, env })
		.env({
			HOME: home,
			PATH: tg.Mutation.prefix(`${home}/.local/bin`, ":"),
			TERM: tg.process.env.TERM || "xterm-256color",
		});
}

export default self;

export { test } from "./test.tg.ts";
