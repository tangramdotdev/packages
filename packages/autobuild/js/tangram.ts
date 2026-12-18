import * as nodejs from "nodejs" with { source: "../../nodejs.tg.ts" };
import { type Arg, wrapScripts } from "../common";

export const metadata = {
	name: "autobuild-js",
	version: "0.0.0",
	tag: "autobuild-js/0.0.0",
};

export const node = nodejs.build;
export const env = nodejs.env;
export default node;

export function plain(arg: tg.Unresolved<Arg>) {
	return wrapScripts(arg, ".js", "node", env);
}
export type { Arg } from "../common";
