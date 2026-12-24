import * as std from "std" with { source: "../../../packages/std" };
import tealdeer from "tealdeer" with {
	source: "../../../packages/tealdeer.tg.ts",
};
import config from "./home/.config/tealdeer/config.toml" with { type: "file" };

export async function env() {
	const tools = await tg.build(tealdeer);
	const tldr = tools.get("bin/tldr").then(tg.File.expect);
	const wrapped = std.wrap(tldr, { args: ["--config-path", config] });
	return std.env(tg.directory({ "bin/tldr": wrapped }));
}

export default env;

export { test } from "./test.tg.ts";
