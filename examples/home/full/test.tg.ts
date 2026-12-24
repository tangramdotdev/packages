import { env, self } from "./tangram.ts";

export async function test() {
	// Exercise the activated tools with an existing home and a custom prompt.
	const executable = await tg.build(env);
	await tg
		.run({
			executable,
			env: {
				XDG_CONFIG_HOME: "/tmp/host",
				STARSHIP_CONFIG: "/tmp/host.toml",
				BUILD_MODE: "release",
			},
			args: [
				"bash",
				"-ec",
				`
			export HOME="$(mktemp -d)"
			printf '[user]\\nname = Base\\n[alias]\\nst = show\\n' > "$HOME/.gitconfig"
			test "$(git config user.name)" = Base
			test "$(git config alias.st)" = "status --short"
			test "$(git config core.pager)" = delta
			test "$EDITOR" = hx
			test "$VISUAL" = hx
			type delta eza just rg starship
			test "$BUILD_MODE" = release
			test "$ENV_NAME" = dev
			test "$STARSHIP_CONFIG" = /tmp/host.toml
			test "$XDG_CONFIG_HOME" = /tmp/host
			config=$(hx --health | sed -n 's/^Config file: //p')
			grep -q 'line-number = "relative"' "$config"
			`,
			],
		})
		.sandbox();

	// Keep both launches in the same disposable sandbox.
	await tg.run(testHome).env({ KEEP_HOME: "1" }).sandbox();
	return true;
}

export async function testHome() {
	await tg.run(
		self,
		"bash",
		"-iec",
		`
		test "$PWD" = "$HOME"
		test "$(git config alias.st)" = "status --short"
		git config --global alias.st show
		test "$(git config alias.st)" = show
		echo >> .config/helix/config.toml
		e --health | grep -F "Config file: $HOME/.config/helix/config.toml"
		tree .config | grep -F config.toml
		test "$HISTSIZE" = 10000
		bind -q previous-history | grep -F '\\ep'
		starship prompt | grep -F '[dev]'
		tg --version
		dev-check
		cd code/hello
		j hello | grep -Fx 'Hello from dev (debug)'
		mv hello.sh renamed.sh
	`,
	);
	await tg.run(
		self,
		"bash",
		"-ec",
		`
		test "$(git config alias.st)" = show
		test -f code/hello/renamed.sh
		test ! -e code/hello/hello.sh
	`,
	);
}
