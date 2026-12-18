import { arg, type Arg, type ShellArg } from "../common";
import * as std from "std" with { source: "../../std" };
import cmake from "cmake" with { source: "../../cmake" };
import openssl from "openssl" with { source: "../../openssl.tg.ts" };
import * as rust from "rust" with { source: "../../rust" };

export const metadata = {
	name: "autobuild-rust",
	version: "0.0.0",
	tag: "autobuild-rust/0.0.0",
};

export async function cargo(...args: tg.Args<Arg>) {
	return rust.build(await withDependencies(...args));
}
export default cargo;

export async function plain(...args: tg.Args<Arg>) {
	return rust.rustc.build(await withDependencies(...args));
}

export async function shell(...args: tg.Args<ShellArg>) {
	const { build, host } = await std.packages.applyArgs<ShellArg>(...args);
	return std.shell(
		std.sdk({ host: build }),
		build === host ? null : std.sdk({ host: build, target: host }),
		rust.self({ host: build, target: host }),
		dependencies({ build, host }),
	);
}

async function withDependencies(...args: tg.Args<Arg>) {
	const resolved = await arg(...args);
	if (resolved.bootstrap) return resolved;
	const { build, host } = resolved;
	return {
		...resolved,
		env: await std.env.compose(
			dependencies({ build, host }),
			resolved.env ?? null,
		),
	};
}

function dependencies({ build, host }: Required<ShellArg>) {
	return std.env.compose(cmake({ host: build }), openssl({ build, host }));
}

export type { Arg } from "../common";
