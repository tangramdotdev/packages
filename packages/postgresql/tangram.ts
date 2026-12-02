import * as flex from "flex" with { source: "../flex.tg.ts" };
import * as icu from "icu" with { source: "../icu.tg.ts" };
import * as lz4 from "lz4" with { source: "../lz4.tg.ts" };
import * as ncurses from "ncurses" with { source: "../ncurses.tg.ts" };
import * as openssl from "openssl" with { source: "../openssl.tg.ts" };
import * as readline from "readline" with { source: "../readline.tg.ts" };
import * as std from "std" with { source: "../std" };
import * as tzdb from "tzdb" with { source: "../tzdb.tg.ts" };
import * as zlib from "zlib-ng" with { source: "../zlib-ng.tg.ts" };
import * as zstd from "zstd" with { source: "../zstd.tg.ts" };

import patches from "./patches" with { type: "directory" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.postgresql.org",
	license: "https://www.postgresql.org/about/licence/",
	name: "postgresql",
	repository: "https://git.postgresql.org/gitweb/?p=postgresql.git;a=summary",
	version: "18.4",
	tag: "postgresql/18.4",
	provides: {
		binaries: [
			"clusterdb",
			"createdb",
			"createuser",
			"dropdb",
			"dropuser",
			"ecpg",
			"initdb",
			"pg_amcheck",
			"pg_archivecleanup",
			"pg_basebackup",
			"pg_checksums",
			"pg_combinebackup",
			"pg_config",
			"pg_controldata",
			"pg_createsubscriber",
			"pg_ctl",
			"pg_dump",
			"pg_dumpall",
			"pg_isready",
			"pg_receivewal",
			"pg_recvlogical",
			"pg_resetwal",
			"pg_restore",
			"pg_rewind",
			"pg_test_fsync",
			"pg_test_timing",
			"pg_upgrade",
			"pg_verifybackup",
			"pg_waldump",
			"pg_walsummary",
			"pgbench",
			"postgres",
			"psql",
			"reindexdb",
			"vacuumdb",
		],
		libraries: ["ecpg", "ecpg_compat", "pgtypes", "pq"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:81a81ec695fb0c7901407defaa1d2f7973617154cf27ba74e3a7ab8e64436094";
	const extension = ".tar.bz2";
	const base = `https://ftp.postgresql.org/pub/source/v${version}`;
	const output = await std.download
		.extractArchive({ checksum, base, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
	// return output;
	return await std.patch(output, patches);
}

export function deps() {
	return std.deps({
		flex: { build: flex.build, kind: "buildtime" },
		icu: icu.build,
		lz4: lz4.build,
		ncurses: ncurses.build,
		openssl: openssl.build,
		readline: readline.build,
		zlib: zlib.build,
		zstd: zstd.build,
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function build(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{
			source: source(),
			deps,
		},
		...args,
	);

	const os = std.triple.os(arg.host);

	// Get individual artifacts for cross-compilation library paths.
	const artifacts = await std.deps.artifacts(deps, {
		build: arg.build,
		host: arg.host,
		...std.args.optional("sdk", arg.sdk),
		...std.args.optional("dependencies", arg.dependencies),
		...std.args.optional("env", arg.env),
		...std.args.optional("subtreeEnv", arg.subtreeEnv),
		...std.args.optional("subtreeSdk", arg.subtreeSdk),
	});
	const runtimeArtifacts = [
		artifacts.icu,
		artifacts.lz4,
		artifacts.ncurses,
		artifacts.openssl,
		artifacts.readline,
		artifacts.zlib,
		artifacts.zstd,
	].filter((v): v is tg.Directory => v !== undefined);

	const additionalEnv: tg.Unresolved<Array<std.env.Arg>> = [];

	const configureArgs: tg.Unresolved<Array<tg.Template.Arg>> = [
		"--disable-rpath",
		"--with-lz4",
		"--with-zstd",
	];

	if (os === "darwin") {
		configureArgs.push(
			"DYLD_FALLBACK_LIBRARY_PATH=$DYLD_FALLBACK_LIBRARY_PATH",
		);
		additionalEnv.push({
			LDFLAGS_SL: tg.Mutation.suffix("-Wl,-undefined,dynamic_lookup", " "),
		});
	}

	const configure = {
		args: configureArgs,
	};
	const phases = { configure };

	if (arg.build !== arg.host) {
		// For cross, the library directories must be explicitly enumerated.
		const libraryLibDirs = runtimeArtifacts.map((dir) =>
			dir.get("lib").then(tg.Directory.expect),
		);
		const libraryIncludeDirs = runtimeArtifacts.map((dir) =>
			dir.get("include").then(tg.Directory.expect),
		);
		const libDirTemplate = libraryLibDirs.reduce(
			(acc, el) => tg.Template.join(":", acc, el),
			tg``,
		);
		const includeDirTemplate = libraryIncludeDirs.reduce(
			(acc, el) => tg.Template.join(":", acc, el),
			tg``,
		);
		configureArgs.push(
			tg`--with-libraries=${libDirTemplate}`,
			tg`--with-includes=${includeDirTemplate}`,
			"--without-icu",
		);
		// For cross builds, we must provide `zic` for the build machine.
		const tzdbArtifact = tzdb.build({
			build: arg.build,
			host: arg.build,
		});
		additionalEnv.push(tzdbArtifact);
	}

	const parallel = os !== "darwin";

	return await std.autotools.build({
		...arg,
		env: std.env.arg(arg.env ?? null, ...additionalEnv),
		parallel,
		phases,
		setRuntimeLibraryPath: true,
	});
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(build, spec);
}
