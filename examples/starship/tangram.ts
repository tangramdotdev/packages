import jq from "jq" with { source: "../../packages/jq.tg.ts" };
import starship from "starship" with {
	source: "../../packages/starship.tg.ts",
};
import * as std from "std" with { source: "../../packages/std" };
import config from "./starship.toml" with { type: "file" };
import script from "./test.sh" with { type: "file" };

export function env() {
	return std.env(starship({ config }), jq);
}

export default env;

export async function test() {
	const executable = await tg.build(env);
	await tg.run({ executable, args: ["sh", script, config] }).sandbox();
	return true;
}
