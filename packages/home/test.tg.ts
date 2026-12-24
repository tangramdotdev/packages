import bash from "bash" with { source: "../bash.tg.ts" };
import * as home from "./tangram.ts";

export async function test() {
	const pkg = await tg.build(bash);
	const executable = tg.File.expect(await pkg.get("bin/bash"));
	const shell = home.bash(executable, await tg.file("alias e='echo original'"));
	await tg
		.run({
			executable: shell,
			env: home.aliases({ e: "echo active" }),
			args: ["-iec", 'test "$(e hello)" = "active hello"'],
		})
		.sandbox();
	return true;
}
