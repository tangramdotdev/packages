import * as std from "std" with { source: "../../std" };
import type { ShellArg } from "../common";
import * as go from "go" with { source: "../../go.tg.ts" };

export const metadata = {
	name: "autobuild-go",
	version: "0.0.0",
	tag: "autobuild-go/0.0.0",
};

export const build = go.build;
export async function shell(...args: tg.Args<ShellArg>) {
	const { build, host } = await std.packages.applyArgs<ShellArg>(...args);
	return std.shell(
		go.self({ host: build }),
		std.sdk({ host: build, target: host }),
		std.cc.crossEnv(build, host),
		{ SSL_CERT_FILE: tg`${std.caCertificates()}/cacert.pem` },
	);
}
export default build;
export type { Arg } from "../common";
