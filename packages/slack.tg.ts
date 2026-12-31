import dpkg from "dpkg" with { source: "./dpkg.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	// Publish the recipe without redistributing Slack's proprietary binaries.
	builds: false,
	homepage: "https://slack.com/downloads/linux",
	hostPlatforms: ["x86_64-linux"],
	license: "LicenseRef-Proprietary",
	name: "slack",
	version: "4.53.304",
	tag: "slack/4.53.304",
	provides: { binaries: ["slack"] },
};

export type Arg = {
	host?: string;
};

export function source() {
	const { version } = metadata;
	const url = `https://downloads.slack-edge.com/desktop-releases/linux/x64/${version}/slack-desktop-${version}-amd64.deb`;
	const checksum =
		"sha256:5a454a99a48f062bc54926a1e0316b5984846db43a0bb3c418d4427c5bf6d309";
	return tg.file(tg.download(url, checksum).then(tg.Blob.expect));
}

/** Slack uses the host's desktop libraries and requires unprivileged user namespaces for Chromium's sandbox. */
export async function self(...args: tg.Args<Arg>) {
	const { host } = await std.packages.applyArgs<Arg>(...args);
	std.assert.supportedHost(host, metadata);
	const pkg = await std.build`dpkg-deb --extract ${source()} ${tg.output}`
		.env(dpkg())
		.then(tg.Directory.expect);

	// Keep Electron's libraries beside the executable without adding them to the caller's library path.
	return tg.directory({
		"bin/slack": tg.symlink("../libexec/slack/slack"),
		"libexec/slack": pkg.get("usr/lib/slack"),
	});
}

export default self;

export async function test() {
	const pkg = await tg.build(self);
	const slack = await pkg.get("bin/slack").then(tg.File.expect);
	tg.assert(await slack.executable);
	const info = await std.file.executableMetadata(slack);
	tg.assert(info.format === "elf" && info.arch === "x86_64");

	const bundle = await pkg.get("libexec/slack").then(tg.Directory.expect);
	tg.assert(slack.id === (await bundle.get("slack")).id);
	await bundle.get("resources/app.asar").then(tg.File.expect);
	await bundle.get("libffmpeg.so").then(tg.File.expect);
	return true;
}
