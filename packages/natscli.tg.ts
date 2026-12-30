import * as go from "go" with { source: "./go.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://github.com/nats-io/natscli",
	license: "Apache-2.0",
	name: "nats-cli",
	repository: "https://github.com/nats-io/natscli",
	version: "0.4.0",
	tag: "natscli/0.4.0",
	provides: {
		binaries: ["nats"],
	},
};

export function source() {
	const { version } = metadata;
	const owner = "nats-io";
	const repo = "natscli";
	const tag = `v${version}`;
	const checksum =
		"sha256:6dc9056aa439f90de2a705983005363ae05f1f9985b81881cbfffa867a344ef6";
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		tag,
		source: "tag",
	});
}

export type Arg = go.Arg & {
	config?: tg.File.Arg;
};

export async function self(...args: tg.Args<Arg>) {
	const { config, ...arg }: go.ResolvedArg & Arg = await go.arg(
		{
			source: source(),
			cgo: false,
			generate: false,
			install: {
				command: tg`go install -v -ldflags "-X main.version=${metadata.version}" ./nats`,
			},
		},
		...args,
	);
	const output = await go.build(arg);
	if (config === undefined) return output;

	const nats = await output.get("bin/nats").then(tg.File.expect);
	return tg.directory(output, {
		"bin/nats": std.wrap(nats, {
			env: {
				NATS_CONTEXT: tg.Mutation.setIfUnset(
					tg`${tg.directory({ "context.json": tg.file(config) })}/context.json`,
				),
			},
			host: arg.target ?? arg.host,
		}),
	});
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
