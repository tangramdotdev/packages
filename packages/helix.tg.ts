import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://helix-editor.com/",
	license: "MPL-2.0",
	name: "helix",
	repository: "https://github.com/helix-editor/helix",
	version: "25.07.1",
	tag: "helix/25.07.1",
	provides: { binaries: ["hx"] },
};

export type Arg = {
	config?: tg.File.Arg;
	host?: string;
};

export async function self(...args: tg.Args<Arg>) {
	const arg = await std.packages.applyArgs<Arg>(...args);
	const host = std.triple.archAndOs(arg.host ?? std.triple.host());
	const checksum = checksums[host];
	tg.assert(checksum, `unsupported host ${host}`);
	const { repository, version } = metadata;

	const os = std.triple.os(host) === "darwin" ? "macos" : "linux";
	const name = `helix-${version}-${std.triple.arch(host)}-${os}`;
	const url = `${repository}/releases/download/${version}/${name}.tar.xz`;
	const archive = await std.download
		.extractArchive({ checksum, url })
		.then(tg.Directory.expect);
	const root = await std.directory.unwrap(archive);
	const binary = await root.get("hx").then(tg.File.expect);
	const runtime = await root.get("runtime").then(tg.Directory.expect);

	// Keep the grammars, queries, and themes with the editor.
	const hx = await std.wrap(binary, {
		args: arg.config === undefined ? [] : ["--config", tg.file(arg.config)],
		env: { HELIX_RUNTIME: runtime },
		host,
	});
	return tg.directory({ "bin/hx": hx, "share/helix/runtime": runtime });
}

export default self;

const checksums: Record<string, tg.Checksum> = {
	"aarch64-darwin":
		"sha256:00b1651b4fdbbe0a2ae981c8e76b858bd26a7c33f5b3583f3b6bb9137d54f1ff",
	"aarch64-linux":
		"sha256:ce23fa8d395e633e3e54c052012f11965d91d8d5c2bfa659685f50430b4f8175",
	"x86_64-darwin":
		"sha256:84dc32d617d28d32f4aa21e3aafac47bd715d1154aeb977697d4d60b887b7103",
	"x86_64-linux":
		"sha256:3f08e63ecd388fff657ad39722f88bb03dcf326f1f2da2700d99e1dc40ab2e8b",
};

export async function test() {
	const contents = '[editor]\nline-number = "relative"\n';
	const config = await tg.file(contents);
	const plain = await tg.build(self);
	const configured = await tg.build(self, { config });
	tg.assert(plain.id !== configured.id);
	const runtime = "share/helix/runtime";
	tg.assert(
		(await plain.get(runtime)).id === (await configured.get(runtime)).id,
	);
	tg.assert((await self({ config: contents })).id === configured.id);
	tg.assert((await self({ config: { contents } })).id === configured.id);
	const cleared = await self({ config }, { config: tg.Mutation.unset() });
	tg.assert(cleared.id === plain.id);

	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
