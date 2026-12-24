import { self } from "./tangram.ts";

export async function test() {
	await tg
		.run(
			self,
			"bash",
			"-iec",
			`
			test "$PWD" = "$HOME"
			alias ll
			test "$(greet)" = "Hello from $HOME"
			tg --version
			echo '# local edit' >> .bashrc
			`,
		)
		.sandbox();
	await tg.run(self, "bash", "-ec", `! grep -q 'local edit' .bashrc`).sandbox();
	return true;
}
