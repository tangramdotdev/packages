import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import config from "./home/.config/helix/config.toml" with { type: "file" };

export async function env() {
	const editor = await tg.build(helix);
	const hx = editor.get("bin/hx").then(tg.File.expect);
	const wrapped = std.wrap(hx, { args: ["--config", config] });
	return std.env(tg.directory({ "bin/hx": wrapped }), { EDITOR: "hx" });
}

export default env;

export { test } from "./test.tg.ts";
