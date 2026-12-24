import * as std from "std" with { source: "../std" };
import bashHook from "./aliases.bash" with { type: "file" };
import fishHook from "./aliases.fish" with { type: "file" };
import nuHook from "./aliases.nu" with { type: "file" };
import zshHook from "./aliases.zsh" with { type: "file" };

export const metadata = {
	name: "home",
	version: "0.0.0",
	tag: "home/0.0.0",
};

/** Let each alias follow the environment stack independently. */
export function aliases(values: Record<string, string>) {
	const env: Record<string, string> = {};
	for (const [name, command] of Object.entries(values)) {
		if (
			!/^[a-z][a-z0-9_]*$/.test(name) ||
			name === "tg" ||
			name === "tangram"
		) {
			throw new Error(`Invalid alias name: ${name}`);
		}
		if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*( [a-zA-Z0-9_./+-]+)*$/.test(command)) {
			throw new Error(`Expected a command and simple arguments for ${name}`);
		}
		env[`TG_HOME_ALIAS_${name}`] = command;
	}
	return env;
}

/** Check out the hooks for use in an existing shell. */
export function self() {
	return tg.directory({
		"aliases.bash": bashHook,
		"aliases.fish": fishHook,
		"aliases.nu": nuHook,
		"aliases.zsh": zshHook,
	});
}

export default self;

export function bash(executable: tg.File, rc: tg.File) {
	return std.wrap(executable, {
		args: ["--rcfile", tg.file(rc, "\n", bashHook)],
	});
}

export function fish(executable: tg.File, rc: tg.File) {
	const init = tg.file(rc, "\n", fishHook);
	return std.wrap(executable, {
		args: ["--init-command", tg`source "${init}"`],
	});
}

export function nu(executable: tg.File, rc: tg.File) {
	return std.wrap(executable, {
		args: ["--config", tg.file(rc, "\n", nuHook)],
	});
}

export function zsh(executable: tg.File, rc: tg.File) {
	const zshrc = tg.file("unset ZDOTDIR\n", rc, "\n", zshHook);
	return std.wrap(executable, {
		env: { ZDOTDIR: tg.directory({ ".zshrc": zshrc }) },
	});
}

export { test } from "./test.tg.ts";
