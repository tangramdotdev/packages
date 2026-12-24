import { env } from "./tangram.ts";
import justfile from "./justfile" with { type: "file" };

export async function test() {
	const executable = await tg.build(env);
	for (const mode of ["debug", "release"]) {
		await tg
			.run({
				executable,
				env: {
					EDITOR: "hx",
					ENV_NAME: "base",
					...(mode === "release" && { BUILD_MODE: mode }),
				},
				args: [
					"bash",
					"-ec",
					`test "$EDITOR" = hx
				just --justfile "$1" info | grep -Fx "Building project in ${mode} mode"`,
					"bash",
					justfile,
				],
			})
			.sandbox();
	}
	return true;
}
