import * as go from "go" with { source: "./go.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://github.com/nats-io/nats-server",
	license: "Apache-2.0",
	name: "nats-server",
	repository: "https://github.com/nats-io/nats-server",
	version: "2.14.3",
	tag: "nats-server/2.14.3",
	provides: {
		binaries: ["nats-server"],
	},
};

export function source() {
	const { name, version } = metadata;
	const owner = "nats-io";
	const repo = name;
	const tag = `v${version}`;
	const checksum =
		"sha256:dba5286035ce9017b897ea24a783551dc28b07ad50c78da5471ead2bcfab3e86";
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
		{ source: source(), cgo: false },
		...args,
	);
	const output = await go.build(arg);
	if (config === undefined) return output;

	const natsServer = await output
		.get(`bin/${metadata.name}`)
		.then(tg.File.expect);
	return tg.directory(output, {
		[`bin/${metadata.name}`]: std.wrap(natsServer, {
			args: ["-c", tg.file(config)],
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
