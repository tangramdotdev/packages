import * as std from "std" with { source: "../../../packages/std" };

export async function withKey(
	selector: string,
	command: string,
	...args: string[]
) {
	tg.assert(selector && command, "expected a secret name and a command");
	await tg
		.run({ executable: command, args, env: std.env.arg() })
		.env({ DEMO_TOKEN: tg.secret(selector) })
		.sandbox()
		.network();
}
