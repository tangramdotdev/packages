import { env } from "./tangram.ts";

export async function test() {
	const executable = await tg.build(env);
	await tg
		.run({
			executable,
			args: ["bash", "-ec", 'test "$EDITOR" = hx && "$EDITOR" --version'],
		})
		.sandbox();
	return true;
}
