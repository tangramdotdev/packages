import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://bun.sh",
	license: "MIT",
	name: "bun",
	repository: "https://github.com/oven-sh/bun",
	run: "bun",
	version: "1.5.0",
	tag: "bun/1.5.0",
	provides: {
		binaries: ["bun"],
	},
};

export type Arg = {
	config?: tg.File.Arg;
	host?: string;
};

/** Download a pre-compiled binary and wrap it. */
export async function self(...args: tg.Args<Arg>) {
	const { config, host: host_ } = await std.packages.applyArgs<Arg>(...args);
	const { name, version } = metadata;
	const tag = `${name}-v${version}`;
	const host = host_ ?? std.triple.host();
	let arch;
	if (std.triple.arch(host) === "aarch64") {
		arch = "aarch64";
	} else if (std.triple.arch(host) === "x86_64") {
		arch = "x64";
	} else {
		throw new Error(`unsupported host ${host}`);
	}
	const file = `bun-${std.triple.os(host)}-${arch}`;
	const checksum = binaryChecksums[std.triple.archAndOs(host)];
	tg.assert(checksum, `unsupported host ${host}`);
	const url = `https://github.com/oven-sh/bun/releases/download/${tag}/${file}.zip`;
	const dload = await std.download
		.extractArchive({ url, checksum })
		.then(tg.Directory.expect);
	const bun = await dload
		.get(`${file}/bun`)
		.then(tg.File.expect)
		.then((f) => tg.file(f, { executable: true }));
	return tg.directory({
		[`bin/${metadata.run}`]: std.wrap(bun, {
			args:
				config === undefined
					? []
					: [
							tg`--config=${tg.directory({ "bunfig.toml": tg.file(config) })}/bunfig.toml`,
						],
		}),
		"bin/bunx": tg.symlink("bun"),
	});
}

export default self;

// Taken from https://github.com/oven-sh/bun/releases/download/bun-v${version}/SHASUMS256.txt.asc
const binaryChecksums: { [key: string]: tg.Checksum } = {
	["aarch64-linux"]:
		"sha256:24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159",
	["x86_64-linux"]:
		"sha256:a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e",
	["aarch64-darwin"]:
		"sha256:f194c2c97c18cf3b1e55b5be86bcc6f31d8fb614e196da266986df44027e6e67",
	["x86_64-darwin"]:
		"sha256:02fc11bf84ae4fc0ff8b63e744f4e25599a277109e144f65b0e2f491bc9e29d5",
};

export async function test() {
	const directory = await self({ config: '[define]\n"ANSWER" = "42"\n' });
	const executable = await directory
		.get(`bin/${metadata.run}`)
		.then(tg.File.expect);
	await tg
		.run({ executable, args: ["-e", "if (ANSWER !== 42) process.exit(1)"] })
		.sandbox();

	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
