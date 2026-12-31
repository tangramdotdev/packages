import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import projectConfig from "./.helix" with { type: "directory" };
import config from "./config.toml" with { type: "file" };

export function env() {
	return std.env(helix({ config }), { EDITOR: "hx" });
}

export default env;

export async function tangram() {
	const editor = await tg.build(helix, { config });
	const runtime = await editor
		.get("share/helix/runtime")
		.then(tg.Directory.expect);
	const env = {
		HELIX_RUNTIME: tg.directory(runtime, {
			"queries/tangram-typescript": runtime.get("queries/typescript"),
		}),
	};
	const hx = await editor.get("bin/hx").then(tg.File.expect);
	return std.env(tg.directory({ "bin/hx": std.wrap(hx, { env }) }), {
		EDITOR: "hx",
	});
}

export async function test() {
	const executable = await tg.build(env);
	const args = [
		"bash",
		"-ec",
		'hx --health | grep -F "Config file: $1"',
		"-",
		config,
	];
	await tg.run({ executable, args }).sandbox();

	// Helix should still find the caller's language file outside the project.
	const user = tg.directory({ "helix/languages.toml": tg.file("") });
	const project = tg.directory({ ".helix": projectConfig });
	const script = `
		hx --health > report
		grep -Fx "Config file: $1" report
		grep -Fx "Language file: $2/helix/languages.toml" report
		hx --health tangram-typescript | grep -F "Language 'tangram-typescript' not found"
		cd "$3"
		health=$(hx --health tangram-typescript)
		echo "$health" | grep '✓.* tangram:'
		echo "$health" | grep 'Tree-sitter parser: .*✓'
		echo "$health" | grep 'Highlight queries: .*✓'
	`;
	await tg
		.run({
			executable: tg.build(tangram),
			args: ["bash", "-ec", script, "-", config, user, project],
			env: { XDG_CONFIG_HOME: user },
		})
		.sandbox();
	return true;
}
