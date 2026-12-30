import * as libiconv from "libiconv" with { source: "./libiconv.tg.ts" };
import * as libpsl from "libpsl" with { source: "./libpsl.tg.ts" };
import * as openssl from "openssl" with { source: "./openssl.tg.ts" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };
import * as zstd from "zstd" with { source: "./zstd.tg.ts" };
import * as std from "std" with { source: "./std" };
import { $ } from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://curl.se/",
	license: "MIT",
	name: "curl",
	repository: "https://github.com/curl/curl",
	version: "8.21.0",
	tag: "curl/8.21.0",
	provides: {
		binaries: ["curl"],
		libraries: ["curl"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:d9b327997999045a24cda50f3983e69e51c516bd8be6ef9842fc7f99135e33bb";
	const owner = name;
	const repo = name;
	const tag = `curl-${version.replace(/\./g, "_")}`;
	return std.download.fromGithub({
		owner,
		repo,
		tag,
		checksum,
		source: "release",
		version,
	});
}

export function deps() {
	return std.deps({
		libiconv: {
			build: libiconv.self,
			kind: "runtime",
			when: { hostOs: "darwin" },
		},
		libpsl: libpsl.self,
		openssl: openssl.self,
		zlib: zlib.self,
		zstd: zstd.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const caCertificates = await std.caCertificates();
	const options = await std.autotools.arg(
		{
			deps,
			source: source(),
			phases: {
				configure: {
					args: [
						"--disable-dependency-tracking",
						"--disable-silent-rules",
						"--enable-optimize",
						"--with-openssl",
						tg`--with-ca-bundle=${caCertificates}/ca-bundle.crt`,
					],
				},
			},
			setRuntimeLibraryPath: true,
		},
		...args,
	);
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;
	const output = await std.autotools.build(arg);
	return addCaCertificatesDependency(output, caCertificates, config);
}

/** Libcurl records the path of its CA bundle only as a string, so nothing makes the certificates directory a dependency of the output. Add the directory as a dependency of the shared library, and name the bundle in the curl executable's wrapper so that curl finds it wherever it runs. Binaries that link the static library also embed the path as a string, and this function cannot cover them. */
async function addCaCertificatesDependency(
	output: tg.Directory,
	caCertificates: tg.Directory,
	config: Arg["config"],
): Promise<tg.Directory> {
	await caCertificates.store();
	const dependencies = { [caCertificates.id]: caCertificates };
	const replacements: Record<string, tg.Unresolved<tg.File>> = {};

	// Add the dependency to every regular file that is a shared library. The unversioned names are symlinks to these files.
	const lib = await output.tryGet("lib");
	if (lib instanceof tg.Directory) {
		for await (const [name, artifact] of lib) {
			const isSharedLibrary =
				/^libcurl(\.[0-9]+)*\.(so(\.[0-9]+)*|dylib)$/.test(name);
			if (isSharedLibrary && artifact instanceof tg.File) {
				replacements[`lib/${name}`] = tg.file(artifact, {
					executable: await artifact.executable,
					dependencies,
				});
			}
		}
	}

	// Give the curl executable the bundle through its wrapper, which resolves the certificates in whichever store it runs from, because the path that libcurl records is the path in the build's sandbox.
	const curl = await output.tryGet("bin/curl");
	if (curl instanceof tg.File) {
		replacements["bin/curl"] = std.wrap(curl, {
			args:
				config === undefined ? [] : ["--disable", "--config", tg.file(config)],
			env: {
				CURL_CA_BUNDLE: tg.Mutation.setIfUnset(
					tg`${caCertificates}/ca-bundle.crt`,
				),
			},
		});
	}

	tg.assert(
		Object.keys(replacements).length > 0,
		"Expected the curl output to contain a shared library or the curl executable.",
	);
	return tg.directory(output, replacements);
}

export default self;

/** Build a `bin` directory with the curl executable, which depends only on the files that it loads at run time and the certificates that its wrapper names, so that a bundle or an image of it does not hold the toolchain that built it. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const os = std.triple.os(std.triple.host());
	const runtimeDeps: Array<tg.Unresolved<tg.Directory>> = [
		openssl.self(),
		zlib.self(),
		zstd.self(),
		libpsl.self(),
	];
	if (os === "darwin") {
		runtimeDeps.push(libiconv.self());
	}
	const spec: std.assert.PackageSpec = {
		...std.assert.defaultSpec(metadata),
		libraries: std.assert.allLibraries(["curl"], { runtimeDeps }),
	};
	await std.assert.pkg(self, spec);

	const result = await $`
		set -x
		echo "Checking that we can download a file."
		mkdir -p ${tg.output}
		curl -o ${tg.output}/example http://example.com
		echo "Checking that we can download via HTTPS."
		curl -o ${tg.output}/tangram https://www.tangram.dev
	`
		.env(self())
		.checksum("sha256:any")
		.network(true)
		.then(tg.Directory.expect);

	const exampleContents = await result
		.get("example")
		.then(tg.File.expect)
		.then((f) => f.text);
	tg.assert(exampleContents.length > 0);
	tg.assert(exampleContents.startsWith("<!doctype html>"));

	const tangramContents = await result
		.get("tangram")
		.then(tg.File.expect)
		.then((f) => f.text);
	tg.assert(tangramContents.length > 0);
	tg.assert(tangramContents.startsWith("<!DOCTYPE html>"));

	// Check that the runtime executable downloads via HTTPS with only its own dependencies.
	const runtimeOutput =
		await $`${runtime()}/bin/curl -o ${tg.output} https://www.tangram.dev`
			.checksum("sha256:any")
			.network(true)
			.then(tg.File.expect);
	const runtimeContents = await runtimeOutput.text;
	tg.assert(runtimeContents.startsWith("<!DOCTYPE html>"));

	return true;
}
