import freetype from "freetype" with { source: "./freetype.tg.ts" };
import libpng from "libpng" with { source: "./libpng.tg.ts" };
import pixman from "pixman" with { source: "./pixman.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://www.firefox.com/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MPL-2.0",
	name: "firefox",
	repository: "https://github.com/mozilla-firefox/firefox",
	version: "162.0.2",
	tag: "firefox/162.0.2",
	provides: { binaries: ["firefox"] },
};

export type Arg = {
	host?: string;
};

export function source(host = std.triple.host()) {
	std.assert.supportedHost(host, metadata);
	const arch = std.triple.arch(host);
	const checksum = checksums[arch];
	tg.assert(checksum, `unsupported host ${host}`);
	const { version } = metadata;
	const url = `https://archive.mozilla.org/pub/firefox/releases/${version}/linux-${arch}/en-US/firefox-${version}.tar.xz`;
	return std.download
		.extractArchive({ url, checksum })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export async function self(...args: tg.Args<Arg>) {
	const { host } = await std.packages.applyArgs<Arg>(...args);
	const [firefox, freetypeDir, libpngDir, pixmanDir] = await Promise.all([
		source(host),
		tg.build(freetype, { host }),
		tg.build(libpng, { host }),
		tg.build(pixman, { host }),
	]);

	// Keep the launcher beside Mozilla's resources and expose only the shared libraries Firefox needs.
	const executable = tg.symlink({ artifact: firefox, path: "firefox" });
	const libraries = tg.directory({
		"libfreetype.so.6": freetypeDir.get("lib/libfreetype.so.6"),
		"libpixman-1.so.0": pixmanDir.get("lib/libpixman-1.so.0"),
		"libpng16.so.16": libpngDir.get("lib/libpng16.so.16"),
	});
	const launcher = std.wrap(executable, {
		host,
		interpreter: null,
		env: { LD_LIBRARY_PATH: tg.Mutation.prefix(libraries, ":") },
	});

	return tg.directory({ "bin/firefox": launcher });
}

export default self;

const checksums: Record<string, tg.Checksum> = {
	aarch64:
		"sha256:de62283e2f965c2e25a55d51e65842b96da354445abaa22417a1eceee81d5dac",
	x86_64:
		"sha256:3d49013a713e8b3d17782bfc691fc1990f8a29b95c6548b6916b9c7a15106a31",
};

export async function test() {
	const firefox = await source();
	const binary = await firefox.get("firefox").then(tg.File.expect);
	const info = await std.file.executableMetadata(binary);
	tg.assert(
		info.format === "elf" && info.arch === std.triple.arch(std.triple.host()),
	);
	const ini = await firefox.get("application.ini").then(tg.File.expect);
	tg.assert(
		(await ini.text).split("\n").includes(`Version=${metadata.version}`),
	);
	await firefox.get("browser/omni.ja").then(tg.File.expect);

	// Check the launcher's libraries without requiring a desktop on the build host.
	const pkg = await tg.build(self);
	const launcher = await pkg.get("bin/firefox").then(tg.File.expect);
	const env = await std.env.compose(launcher);
	const libraries = await std.env
		.getArtifactByKey({ env, key: "LD_LIBRARY_PATH" })
		.then(tg.Directory.expect);
	for (const name of [
		"libfreetype.so.6",
		"libpixman-1.so.0",
		"libpng16.so.16",
	]) {
		await libraries.get(name).then(tg.File.expect);
	}

	return true;
}
