import { env } from "./tangram.ts";

export async function test() {
	// Stand in for rustup so the test fails if either command still uses it.
	const proxy = tg.file("#!/bin/sh\nexit 1\n", { executable: true });
	const bin = tg.directory({ cargo: proxy, rustc: proxy });
	const executable = await tg.build(env);
	await tg
		.run({
			executable,
			env: { PATH: tg.Mutation.prefix(bin, ":") },
			args: [
				"bash",
				"-ec",
				`
				rustc --version
				cd "$(mktemp -d)"
				cargo new --vcs none hello
				cd hello
				cargo run --offline
				`,
			],
		})
		.sandbox();
	return true;
}
