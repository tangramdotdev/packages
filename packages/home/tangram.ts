import bash from "bash" with { source: "../bash.tg.ts" };
import fish from "fish" with { source: "../fish.tg.ts" };
import * as std from "std" with { source: "../std" };
import zsh from "zsh" with { source: "../zsh.tg.ts" };
import bashHook from "./aliases.bash" with { type: "file" };
import fishHook from "./aliases.fish" with { type: "file" };
import nuHook from "./aliases.nu" with { type: "file" };
import zshHook from "./aliases.zsh" with { type: "file" };

export const metadata = {
	name: "home",
	version: "0.0.0",
	tag: "home/0.0.0",
};

const hooks = {
	bash: bashHook,
	fish: fishHook,
	nu: nuHook,
	zsh: zshHook,
};

/** Declare one variable per alias so an environment can override individual names. */
export function aliases(values: Record<string, string>) {
	return Object.fromEntries(
		Object.entries(values).map(([name, command]) => {
			tg.assert(
				/^(?!(tg|tangram)$)[a-z][a-z0-9_]*$/.test(name),
				`the alias name ${name} is invalid`,
			);
			tg.assert(
				/^\w[\w.+-]*( [\w./+-]+)*$/.test(command),
				`the alias ${name} must be a command with simple arguments`,
			);
			return [`TG_HOME_ALIAS_${name}`, command];
		}),
	);
}

/** Expose only the selected shell's alias hook in the personal environment. */
export function shell(name: keyof typeof hooks) {
	tg.assert(Object.hasOwn(hooks, name), `the shell ${name} is unsupported`);
	return { [`TG_HOME_${name.toUpperCase()}`]: hooks[name] };
}

/** Collect the hooks for shells that need a fixed path at startup. */
export function self() {
	const entries = Object.entries(hooks).map(
		([name, hook]) => [`aliases.${name}`, hook] as const,
	);
	return tg.directory(Object.fromEntries(entries));
}

export default self;

export async function test() {
	// Simulate the environment changes that the prompt sees on activation, reload and deactivation.
	const shells = [
		{ name: "bash", program: bash, unset: "unset" },
		{ name: "fish", program: fish, unset: "set -e" },
		{ name: "zsh", program: zsh, unset: "unset" },
	] as const;
	await Promise.all(
		shells.map(async ({ name, program, unset }) => {
			const script = `
				alias ll='echo original'
				source "$TG_HOME_${name.toUpperCase()}"
				test "$(eval 'll x')" = "personal x" || exit 1
				export TG_HOME_ALIAS_ll='echo project'
				export TANGRAM_ENVIRONMENT_STATE=project
				_tg_home_aliases
				test "$(eval 'll x')" = "project x" || exit 1
				test "$(eval 'lt x')" = "tree x" || exit 1
				export TG_HOME_ALIAS_ll='echo edited'
				export TANGRAM_ENVIRONMENT_STATE=reload
				_tg_home_aliases
				test "$(eval 'll x')" = "edited x" || exit 1
				export TG_HOME_ALIAS_ll='echo personal'
				export TANGRAM_ENVIRONMENT_STATE=personal
				_tg_home_aliases
				test "$(eval 'll x')" = "personal x" || exit 1
				${unset} TG_HOME_ALIAS_ll
				${unset} TG_HOME_ALIAS_lt
				${unset} TANGRAM_ENVIRONMENT_STATE
				_tg_home_aliases
				test "$(eval 'll x')" = "original x" || exit 1
				type lt >/dev/null 2>&1 && exit 1
				exit 0
			`;
			const personal = aliases({ ll: "echo personal", lt: "echo tree" });
			await tg
				.run({ executable: name, args: ["-ic", script] })
				.env(std.env.arg(program, shell(name), personal))
				.sandbox();
		}),
	);
	return true;
}
