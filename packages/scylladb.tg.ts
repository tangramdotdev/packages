import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "self", "runtime"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://www.scylladb.com/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "AGPL-3.0",
	name: "scylladb",
	repository: "https://github.com/scylladb/scylladb",
	version: "2026.2.1",
	tag: "scylladb/2026.2.1",
	provides: {
		binaries: ["scylla", "iotune", "nodetool"],
	},
};

export type Arg = {
	config?: tg.File.Arg;
	host?: string;
};

export async function self(...args: tg.Args<Arg>) {
	const { config, host: host_ } = await std.packages.applyArgs<Arg>(...args);
	const host = host_ ?? std.triple.host();
	std.assert.supportedHost(host, metadata);
	const arch = std.triple.arch(host);

	const { version } = metadata;
	const buildId = "0.20260706.41da0874c850";
	const checksum = linuxChecksums[arch];
	tg.assert(checksum !== undefined, `no checksum available for ${arch}`);

	const baseUrl = `https://downloads.scylladb.com/downloads/scylla/relocatable/scylladb-2026.2`;
	const fileName = `scylla-${version}-${buildId}.${arch}.tar.gz`;
	const url = `${baseUrl}/${fileName}`;

	// Download and extract the tarball. It repeats three `scylla/node_exporter` entries, so it must be extracted with tar.
	const extracted = await std.download
		.extractArchive({ url, checksum, tar: true })
		.then(tg.Directory.expect);

	// Wrap the binaries with the bundled libraries.
	const scyllaDir = await extracted.get("scylla").then(tg.Directory.expect);
	const libDir = await scyllaDir.get("libreloc").then(tg.Directory.expect);
	const scyllaBinary = await scyllaDir
		.get("libexec/scylla")
		.then(tg.File.expect);
	const iotuneBinary = await scyllaDir
		.get("libexec/iotune")
		.then(tg.File.expect);

	// Load the binaries with the bundled ld.so, because the bundled libc does not work with another version's loader.
	const ldso = await libDir.get("ld.so").then(tg.File.expect);
	const interpreter = { kind: "ld-linux" as const, executable: ldso };
	const scylla = await std.wrap(scyllaBinary, {
		args: config === undefined ? [] : ["--options-file", tg.file(config)],
		interpreter,
		libraryPaths: [libDir],
	});
	const iotune = await std.wrap(iotuneBinary, {
		interpreter,
		libraryPaths: [libDir],
	});
	const nodetool = await std.wrap(scyllaBinary, {
		args: ["nodetool"],
		interpreter,
		libraryPaths: [libDir],
	});
	const libexec = tg.directory({
		scylla,
		iotune,
	});

	// Return combined directory.
	return tg.directory(scyllaDir, {
		// Replace libexec with wrapped binaries.
		libexec,
		// Provide bin/ with symlinks to libexec/.
		bin: {
			scylla: tg.symlink("../libexec/scylla"),
			iotune: tg.symlink("../libexec/iotune"),
			nodetool,
		},
	});
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

const linuxChecksums: { [key: string]: tg.Checksum } = {
	x86_64:
		"sha256:1105159edbdc64a956a286319141723bf564e9e042a9c0f1b15d47168d36250d",
	aarch64:
		"sha256:191a65aef8f181698c406df96767716ddb75bf6fded12301bbfcc11a38f32d26",
};

export async function test() {
	const host = std.triple.host();
	const os = std.triple.os(host);

	if (os !== "linux") {
		console.log("Skipping test: scylladb is only available on Linux");
		return;
	}

	const spec = {
		...std.assert.defaultSpec(metadata),
		binaries: std.assert.binaries(metadata.provides.binaries, {
			scylla: { testArgs: ["--version"] },
			iotune: { testArgs: ["--help"] },
			nodetool: { testArgs: ["help"] },
		}),
	};
	await std.assert.pkg(runtime, { binaries: spec.binaries });
	return await std.assert.pkg(self, spec);
}
