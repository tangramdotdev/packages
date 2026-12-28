import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import config from "./config.toml" with { type: "file" };

export async function env() {
	const hx = await tg
		.build(helix)
		.then((directory) => directory.get("bin/hx"))
		.then(tg.File.expect);
	const wrapped = std.wrap(hx, { args: ["--config", config] });
	return std.env(tg.directory({ "bin/hx": wrapped }), { EDITOR: "hx" });
}

export default env;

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
	return true;
}
