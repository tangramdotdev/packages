import * as cmake from "cmake" with { source: "../../cmake" };

export const metadata = {
	name: "autobuild-cmake",
	version: "0.0.0",
	tag: "autobuild-cmake/0.0.0",
};

export const build = cmake.build;
export const shell = cmake.shell;
export default build;
export type { Arg } from "../common";
