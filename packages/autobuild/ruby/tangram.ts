import * as ruby from "ruby" with { source: "../../ruby" };
import { type Arg, wrapScripts } from "../common";

export const metadata = {
	name: "autobuild-ruby",
	version: "0.0.0",
	tag: "autobuild-ruby/0.0.0",
};

export const env = ruby.env;

export function plain(arg: tg.Unresolved<Arg>) {
	return wrapScripts(arg, ".rb", "ruby", env);
}

export default plain;
export type { Arg } from "../common";
