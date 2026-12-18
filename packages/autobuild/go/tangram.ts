import * as go from "go" with { source: "../../go.tg.ts" };

export const metadata = {
	name: "autobuild-go",
	version: "0.0.0",
	tag: "autobuild-go/0.0.0",
};

export const build = go.build;
export const env = go.env;
export default build;
export type { Arg } from "../common";
