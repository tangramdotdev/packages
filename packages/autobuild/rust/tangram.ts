import type { Arg, EnvArg } from "../common";
import * as std from "std" with { source: "../../std" };
import cmake from "cmake" with { source: "../../cmake" };
import openssl from "openssl" with { source: "../../openssl.tg.ts" };
import * as rust from "rust" with { source: "../../rust" };

export const metadata = {
	name: "autobuild-rust",
	version: "0.0.0",
	tag: "autobuild-rust/0.0.0",
};

export async function cargo(arg: tg.Unresolved<Arg>) {
	return rust.cargo.build(await withDependencies(arg));
}
export default cargo;

export async function plain(arg: tg.Unresolved<Arg>) {
	return rust.build.build(await withDependencies(arg));
}

export function env({ build, host }: EnvArg) {
	return std.env(
		rust.toolchain({ host: build, target: host }),
		dependencies({ build, host }),
	);
}

async function withDependencies(arg: tg.Unresolved<Arg>) {
	const resolved = await tg.resolve(arg);
	if (resolved.bootstrap) return resolved;
	const host = resolved.host ?? std.triple.host();
	const build = resolved.build ?? host;
	return {
		...resolved,
		env: await std.env.compose(
			dependencies({ build, host }),
			resolved.env ?? null,
		),
	};
}

function dependencies({ build, host }: EnvArg) {
	return std.env.compose(cmake({ host: build }), openssl({ build, host }));
}

export type { Arg } from "../common";
