import { env, self } from "./tangram.ts";

export async function test() {
	// Check that the environment names itself and keeps the host's prompt settings.
	const executable = await tg.build(env);
	await tg
		.run({
			executable,
			env: { STARSHIP_CONFIG: "/tmp/host.toml" },
			args: [
				"bash",
				"-ec",
				'test "$ENV_NAME" = dev && test "$STARSHIP_CONFIG" = /tmp/host.toml',
			],
		})
		.sandbox();

	await self(
		"-ec",
		`
		e --version
		j --version
		tree --version
		test "$HISTSIZE" = 10000
		shopt -q histappend
		bind -q previous-history | grep -F '\\ep'
		starship prompt | grep -F '[dev]'
		unset ENV_NAME
		[[ $(starship prompt) != *'[dev]'* ]]
	`,
	);
	return true;
}
