import * as home from "home" with { source: "../../../packages/home" };
import { env } from "./tangram.ts";

export async function test() {
	const executable = await tg.build(env);
	const hooks = await tg.build(home.self);
	await tg
		.run({
			executable,
			args: [
				"bash",
				"--rcfile",
				tg`${hooks}/aliases.bash`,
				"-iec",
				`
			test "$EDITOR" = hx
			test "$VISUAL" = hx
			e --version
			j --version
			tree --version
			`,
			],
		})
		.sandbox();
	return true;
}
