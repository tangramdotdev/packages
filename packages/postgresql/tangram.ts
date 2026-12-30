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
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.postgresql.org",
	license: "https://www.postgresql.org/about/licence/",
	name: "postgresql",
	repository: "https://git.postgresql.org/gitweb/?p=postgresql.git;a=summary",
	version: "19.0",
	tag: "postgresql/19.0",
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
		"sha256:a89fd70efbad6a08c7dbed8d4872e3af30170d9e5ca9dc7906523be95b4e692d";
	const extension = ".tar.bz2";
	const base = `https://ftp.postgresql.org/pub/source/v${version}`;
	const output = await std.download
		.extractArchive({ checksum, base, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
	return await std.patch(output, patches);
}

export function deps() {
	return std.deps({
		icu: icu.self,
		lz4: lz4.self,
		ncurses: ncurses.self,
		openssl: openssl.self,
		readline: readline.self,
		tzdb: {
			build: tzdb.runtime,
			kind: "buildtime",
			when: { cross: true },
		},
		zlib: zlib.self,
		zstd: zstd.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg({ deps, source: source() }, ...args);
	const {
		config,
		deps: dependencies,
		...arg
	}: typeof options & Pick<Arg, "config"> = options;
	const depsEnv = await std.deps.env(dependencies ?? undefined, arg, {
		utils: false,
	});
	const os = std.triple.os(arg.host);
	const configureArgs: tg.Unresolved<Array<tg.Template.Arg>> = [
		"--disable-rpath",
		"--with-lz4",
		"--with-zstd",
	];
	const env: tg.Unresolved<std.env.ArgObject> = {};

	if (os === "darwin") {
		configureArgs.push(
			"DYLD_FALLBACK_LIBRARY_PATH=$DYLD_FALLBACK_LIBRARY_PATH",
		);
		env.LDFLAGS_SL = tg.Mutation.suffix("-Wl,-undefined,dynamic_lookup", " ");
	}

	// Get the target library paths before the SDK adds the build machine's libraries.
	const libraryPath = await std.env.tryGetKey({
		env: depsEnv,
		key: "LIBRARY_PATH",
	});
	if (arg.build !== arg.host && libraryPath) {
		configureArgs.push(tg`--with-libraries=${libraryPath}`);

		// Let the Linux linker find libicudata through libicuuc without adding a runtime search path.
		if (os === "linux") {
			env.LDFLAGS = tg.Mutation.suffix(tg`-Wl,-rpath-link,${libraryPath}`, " ");
		}
	}

	const output = await std.autotools.build({
		...arg,
		env: std.env.compose(depsEnv, env),
		phases: { configure: { args: configureArgs } },
		setRuntimeLibraryPath: os === "darwin" || arg.build === arg.host,
	});
	if (config === undefined) return output;

	const postgres = await output.get("bin/postgres").then(tg.File.expect);
	return tg.directory(output, {
		"bin/postgres": std.wrap(postgres, {
			args: ["-c", tg`config_file=${tg.file(config)}`],
			host: arg.host,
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

export async function testCross() {
	const build = std.sdk.canonicalTriple(std.triple.host());
	const arch = std.triple.arch(build) === "x86_64" ? "aarch64" : "x86_64";
	const host = std.triple.create(build, { arch });
	const directory = await self({ build, host });
	const postgres = await directory.get("bin/postgres").then(tg.File.expect);
	const triples = await std.file.executableTriples(postgres);
	tg.assert(
		triples?.includes(std.triple.archAndOs(host)),
		`expected a PostgreSQL server for ${host}`,
	);
	const config = await directory
		.get("include/pg_config.h")
		.then(tg.File.expect);
	tg.assert(
		(await config.text).includes("#define USE_ICU 1"),
		"the cross-compiled PostgreSQL server lacks ICU support",
	);

	return true;
}
