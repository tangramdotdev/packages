import * as python from "python" with { source: "../../python" };
import * as uv from "uv" with { source: "../../uv" };
import { type Arg, wrapScripts } from "../common";

export const metadata = {
	name: "autobuild-python",
	version: "0.0.0",
	tag: "autobuild-python/0.0.0",
};

export async function build(arg: tg.Unresolved<Arg>) {
	const resolved = await tg.resolve(arg);
	const requirements = await resolved.source.tryGet("requirements.txt");
	return python.build(
		resolved,
		requirements instanceof tg.File ? { python: { requirements } } : {},
	);
}

export default build;
export const pyproject = build;
export const env = python.env;
export const uvProject = uv.build;
export const uvEnv = uv.env;

export function plain(arg: tg.Unresolved<Arg>) {
	return wrapScripts(arg, ".py", "python3", env);
}
export type { Arg } from "../common";
