import * as std from "./tangram.ts";
import { interpreterName, interpreterPath } from "./sdk/libc.tg.ts";

export type Arg = std.args.Execution & {
	/** The machine performing the compilation. */
	build?: string | null;

	/** Dependencies configuration. When provided, deps are resolved to env automatically. */
	deps?: std.deps.ConfigArg | null;

	/** Dependency argument overrides. Keys must match deps config keys. */
	dependencies?: std.args.DependencyArgs | null;

	/** By default, autotools builds compile "out-of-tree", creating build artifacts in a mutable working directory but referring to an immutable source. Enabling `buildInTree` will instead first copy the source directory into the working build directory. Default: false. */
	buildInTree?: boolean;

	/** Granular control over the individual build tools. A `preset` given here replaces the preset implied by `pkgConfig`, `extended`, and `developmentTools`, and the individual tool flags then override that preset. */
	buildTools?: std.dependencies.BuildToolsOverrides | null;

	/** If the build requires network access, provide a checksum or the string "any" to accept any result. */
	checksum?: tg.Checksum | null;

	/** The CPU bounds for the build's sandbox, in hardware threads. A number is a maximum, and `{ min }` reserves that many threads without capping the build. Default: the runner's default. */
	cpu?: number | tg.Sandbox.Cpu | null;

	/** Debug mode will enable additional log output, allow failures in subprocesses, and include a folder of logs at ${tg.output}/.tangram_logs. Default: false */
	debug?: boolean;

	/** Should we automatically add configure flags to support cross compilation when build !== host? If false, you must provide the necessary configuration manually. Default: true. */
	defaultCrossArgs?: boolean;

	/** Should we automatically set `CC`, `CXX`, and `AR` to the cross toolchain when build !== host? These are defaults - anything given in `env` takes precedence. If false, you must provide the necessary environment manually. Default: true. */
	defaultCrossEnv?: boolean;

	/** Should the development environment include `texinfo`, `help2man`, `autoconf` and `automake`? Default: false. */
	developmentTools?: boolean;

	/** Should we run the check phase? Default: false */
	doCheck?: boolean;

	/** Any environment to add to the build. */
	env?: std.env.Arg | null;

	/** Should the build environment include `m4`, `bison`, `perl`, and `gettext`? Default: true. */
	extended?: boolean;

	/** Should the flags include FORTIFY_SOURCE? `false` will disable, `true` will default to 3, values less than 0 or greater than 3 will throw an error. Default: 3.  */
	fortifySource?: boolean | number | null;

	/** Use full RELRO? Will use partial if disabled. May cause long start-up times in large programs. Default: true. */
	fullRelro?: boolean;

	/** Should we add the extra set of hardening CFLAGS? Default: true. */
	hardeningCFlags?: boolean;

	/** The machine the build output will run on. */
	host?: string | null;

	/** The value to pass to `-march` in the default CFLAGS. Default: undefined. */
	march?: string | null;

	/** The value to pass to `-mtune` in the default CFLAGS. Default: "generic". */
	mtune?: string | null;

	/** The memory bounds for the build's sandbox, in bytes. A number is a maximum, and `{ min }` reserves that much memory without capping the build. Default: the runner's default. */
	memory?: number | tg.Sandbox.Resource | null;

	/** A name for the build process. */
	processName?: string | null;

	/** Should this build have network access? Must set a checksum to enable. Default: false. */
	network?: boolean;

	/** Should we normalize the prefix written to pkg-config files? Default: true. */
	normalizePkgConfigPrefix?: boolean;

	/** The optlevel to pass. Defaults to "2" */
	opt?: "1" | "2" | "3" | "s" | "z" | "fast" | null;

	/** Override the default phase order. Default: ["prepare", "configure", "build", "check", "install", "fixup"]. */
	order?: Array<string> | null;

	/** Should make jobs run in parallel? Default: false until new branch. */
	parallel?: boolean | number | null;

	/** Override the phases. Can be a single Arg or array of Args. */
	phases?: std.phases.Arg | Array<std.phases.Arg> | null;

	/** Compile with `-pipe`? This option allows the compiler to use pipes instead of temporary files internally, speeding up compilation at the cost of increased memory. Disable if compiling in low-memory environments. This has no effect on the output. Default: true. */
	pipe?: boolean;

	/** Should the build environment include pkg-config? Default: true */
	pkgConfig?: boolean;

	/** The argument configuring the installation prefix. Default value is `--prefix=${prefixPath}` Set to `"none"` to omit an installation destination argument.*/
	prefixArg?: tg.Template.Arg | "none" | null;

	/** The filepath to use as the installation prefix. Usually the default is what you want here. */
	prefixPath?: tg.Template.Arg | null;

	/** Should we remove all Libtool archives from the output directory? The presence of these files can cause downstream builds to depend on absolute paths which may no longer be valid, and can interfere with cross-compilation. Tangram uses other methods for library resolution, rendering these files unnecessary, and in some cases detrimental. Default: true. */
	removeLibtoolArchives?: boolean;
	run?: string;

	/** Arguments for the SDK. Pass `"none"` to add no toolchain, build tools, or standard utilities, in which case `env` must provide everything the build needs. A null clears any arguments merged from earlier args and falls back to the default SDK. */
	sdk?: std.sdk.Arg | null;

	/** Should we mirror the contents `LIBRARY_PATH` in `LD_LIBRARY_PATH`/`DYLD_LIBRARY_PATH`? Default: false */
	setRuntimeLibraryPath?: boolean;

	/** Environment to propagate to all dependencies in the subtree. */
	subtreeEnv?: std.env.Arg | null;

	/** SDK configuration to propagate to all dependencies in the subtree. */
	subtreeSdk?: std.sdk.Arg | null;

	/** The source to build, which must be an autotools binary distribution bundle. This means there must be a configure script in the root of the source code. If necessary, autoreconf must be run before calling this function. */
	source?: tg.Directory | null;

	/** Should executables be stripped? Default is true. */
	stripExecutables?: boolean;

	/** Export native executables in bin, sbin, and libexec without Tangram wrappers or artifact dependencies. Select static dependencies through the package's configure arguments. */
	unwrapped?: boolean | std.sdk.UnwrappedArg;
};

export async function build(...args: tg.Args<Arg>): Promise<tg.Directory> {
	const resolved = await arg(...args);

	const depsEnv = await std.deps.env(resolved.deps ?? undefined, resolved, {
		utils: false,
	});

	const {
		build,
		buildInTree = false,
		checksum,
		cpu,
		debug = false,
		defaultCrossArgs = true,
		defaultCrossEnv = true,
		doCheck = false,
		host,
		memory,
		processName,
		network = false,
		normalizePkgConfigPrefix = true,
		order,
		parallel = true,
		prefixArg = `--prefix=`,
		prefixPath = tg`${tg.output}`,
		removeLibtoolArchives = true,
		setRuntimeLibraryPath = false,
		source,
		unwrapped = false,
	} = resolved;
	const isCross = build !== host;
	const hostOs = std.triple.os(host);

	const env = await std.env.compose(
		std.cc.env({ ...resolved, env: null }),
		!resolved.bootstrap && defaultCrossEnv
			? std.cc.crossEnv(build, host)
			: null,
		depsEnv,
	);

	// Define default phases.
	const configureArgs =
		prefixArg !== "none" ? [tg`${prefixArg}${prefixPath}`] : [];

	if (defaultCrossArgs) {
		if (isCross) {
			configureArgs.push(tg`--build=${build}`);
			configureArgs.push(tg`--host=${host}`);
		}
	}

	// Inspect the script at execution time because a hook may generate it. Keep the flag on the default command so that replacements do not inherit it.
	const configure = tg`${buildInTree ? "." : source}/configure`;
	const defaultConfigure = {
		command: tg`${configure} $(grep -q -e '^[[:space:]]*-C, --config-cache' "${configure}" && echo --config-cache)`,
		args: configureArgs,
	};

	const jobs = parallel ? (hostOs === "darwin" ? "8" : "$(nproc)") : "1";
	const jobsArg = `-j${jobs}`;
	const defaultBuild = {
		command: `make`,
		args: [jobsArg],
	};

	const defaultInstall = {
		command: `make`,
		args: [`install`],
	};

	// Build prepare phase command if needed.
	let defaultPrepareCommand = tg.template();
	if (buildInTree) {
		defaultPrepareCommand = tg`${defaultPrepareCommand}\ncp -R ${source}/. . && chmod -R u+w .`;
	}
	if (setRuntimeLibraryPath) {
		const os = std.triple.os(host);
		const runtimeLibEnvVar =
			os === "darwin" ? "DYLD_FALLBACK_LIBRARY_PATH" : "LD_LIBRARY_PATH";
		defaultPrepareCommand = tg`
			${defaultPrepareCommand}
			export ${runtimeLibEnvVar}=$LIBRARY_PATH
		`;
	}
	const needsPrepare = buildInTree || setRuntimeLibraryPath;

	// Build fixup phase command if needed.
	let defaultFixupCommand = tg.template();
	if (removeLibtoolArchives) {
		defaultFixupCommand = tg`${defaultFixupCommand}\nfind ${tg.output} -name '*.la' -delete`;
	}
	if (debug) {
		defaultFixupCommand = tg`${defaultFixupCommand}\nmkdir -p "$LOGDIR" && cp config.log "$LOGDIR/config.log"`;
	}
	if (normalizePkgConfigPrefix) {
		const pkgconfigFixup = await std.pkgconfig.shellNormalizeCommand();
		defaultFixupCommand = tg`${defaultFixupCommand}\n${pkgconfigFixup}`;
	}
	const needsFixup = debug || removeLibtoolArchives || normalizePkgConfigPrefix;

	// Assemble default phases.
	const defaultPhases = {
		configure: defaultConfigure,
		build: defaultBuild,
		install: defaultInstall,
		...(needsPrepare ? { prepare: { command: defaultPrepareCommand } } : {}),
		...(needsFixup ? { fixup: { command: defaultFixupCommand } } : {}),
		...(doCheck
			? { check: { command: `make`, args: [`check`, jobsArg] } }
			: {}),
	};

	// The build runs on the `build` machine.
	const system = std.triple.archAndOs(build);

	const result = std.phases.run({
		...std.args.optional("bootstrap", resolved.bootstrap),
		...std.args.optional("sandbox", resolved.sandbox),
		...(!resolved.bootstrap && (resolved.sdk ?? resolved.subtreeSdk) === "none"
			? { utils: "bootstrap" as const }
			: {}),
		debug,
		phases: std.phases.arg(defaultPhases, resolved.phases ?? null),
		env,
		host: system,
		checksum: checksum ?? null,
		cpu: cpu ?? null,
		memory: memory ?? null,
		network,
		order: order ?? null,
		processName: processName ?? null,
	});
	const output = await result.then(tg.Directory.expect);
	const directory = unwrapped
		? await std.directory.unwrapped(
				output,
				host,
				typeof unwrapped === "object" ? unwrapped : undefined,
			)
		: output;
	return std.directory.withRun(directory, resolved.run);
}

export async function testConfigCache() {
	const options = {
		env: std.bootstrap.sdk(),
		order: ["configure"],
		sdk: "none" as const,
		source: std.bootstrap.make.source(),
	};

	// Check that GNU Make's configure script saves the results unless the caller disables caching.
	for (const cache of [true, false]) {
		const args = ["--no-create"];
		if (!cache) args.push("--cache-file=/dev/null");
		await build(options, {
			phases: {
				configure: {
					body: { args },
					post: tg`test ${cache ? "-s" : "! -f"} config.cache && mkdir -p ${tg.output}`,
				},
			},
		});
	}

	// A custom script and a replacement command must receive only the requested arguments.
	const script = await tg.file({
		contents: `#!/bin/sh
set -eu
test "$#" = 1
mkdir -p "\${1#--prefix=}"
`,
		executable: true,
	});
	await build(options, { source: tg.directory({ configure: script }) });
	await build(options, { phases: { configure: { command: script } } });

	return true;
}

function deploymentProgram(glibcVersion?: string) {
	const [major, minor] = glibcVersion?.split(".") ?? [];
	const headers = glibcVersion
		? `
		#include <gnu/libc-version.h>
		_Static_assert(__GLIBC__ == ${major} && __GLIBC_MINOR__ == ${minor}, "expected glibc ${glibcVersion} headers");
		`
		: "";
	return tg.file(`
		#include <stdio.h>
		#include <stdlib.h>
		${headers}
		int main(int argc, char **argv) {
			if (argc > 1) {
				${glibcVersion ? "puts(gnu_get_libc_version());" : ""}
				return (int)strtol(argv[1], NULL, 10);
			}
			puts("unwrapped autotools");
			return 0;
		}
	`);
}

async function checkExport(file: tg.File) {
	tg.assert(
		(await std.wrap.Manifest.read(file)) === undefined,
		"unexpected wrapper",
	);
	tg.assert(
		Object.keys(await file.dependencies).length === 0,
		"unexpected store dependencies",
	);
}

/** Inspect the exported file, including when the build machine cannot execute it. */
async function checkGlibc(file: tg.File, target: string, version: string) {
	const metadata = await std.file.elfExecutableMetadata(file);
	tg.assert(metadata.interpreter === interpreterPath(target));
	tg.assert(metadata.needed?.includes("libc.so.6"));
	const result = await std.build`
		readelf --wide --version-info ${file} > versions
		highest=$(sed -nE 's/.*Name: (GLIBC_[0-9.]+) .*/\\1/p' versions | sort -V | tail -1)
		test -n "$highest"
		if ! printf '%s\\n' "$highest" GLIBC_${version} | sort -V -C; then
			echo "The executable requires $highest, which exceeds GLIBC_${version}." >&2
			exit 1
		fi
		echo "$highest" > ${tg.output}
	`
		.env(std.sdk())
		.then(tg.File.expect);
	console.log(
		`Inspected ${target} for glibc ${version}, highest requirement ${(await result.text).trim()}`,
	);
}

export async function testUnwrapped() {
	const host = std.sdk.canonicalTriple(std.triple.host());
	const version = std.triple.environment(host) === "gnu" ? "2.39" : undefined;
	const source = await tg.directory({
		configure: tg.file({
			contents: `#!/bin/sh
set -eu
prefix=
for arg in "$@"; do
  case "$arg" in --prefix=*) prefix="\${arg#--prefix=}" ;; esac
done
$CC $CPPFLAGS $CFLAGS "$(dirname "$0")/main.c" $LDFLAGS -o program
./program
printf 'prefix = %s\\nall:\\n\\t./program\\ninstall:\\n\\tmkdir -p $(prefix)/bin $(prefix)/share\\n\\tcp program $(prefix)/share/program\\n\\tln -s ../share/program $(prefix)/bin/program\\n' "$prefix" > Makefile
`,
			executable: true,
		}),
		"main.c": deploymentProgram(version),
	});
	const output = await build(
		{
			source,
			extended: false,
			pkgConfig: false,
			unwrapped: version ? { glibcVersion: version } : true,
		},
		{ run: "program" },
	);
	const executable = await output.get("bin/run").then(tg.File.expect);
	await checkExport(executable);
	if (version) {
		await checkGlibc(executable, host, version);
		// Run with the deployment loader and libc, independently of the build SDK.
		const {
			libraryPaths: [lib],
		} = await std.sdk.unwrapped({ glibcVersion: version });
		tg.assert(lib);
		const result = await std
			.run(std.shBootstrap`
				${lib}/${interpreterName(host)} --inhibit-cache --library-path ${lib} ${executable} 0 > ${tg.output}
			`)
			.then(tg.File.expect);
		tg.assert(
			(await result.text).trim() === version,
			`expected glibc ${version} at runtime`,
		);
		console.log(`Executed ${host} with glibc ${version}`);
	}
	const wrapped = await std.wrap(executable);
	if (version) await std.assert.assertFileReferences(wrapped, "ld-linux");
	const roundTrip = await std.unwrap(wrapped);
	await roundTrip.store();
	tg.assert(roundTrip.id === executable.id);
	const stdout = await std.$`${wrapped} > ${tg.output}`.then(tg.File.expect);
	tg.assert((await stdout.text) === "unwrapped autotools\n");

	return output;
}

/** Compile without running the program, so this also works for a foreign host. */
const deploymentSource = (program: tg.Unresolved<tg.File>) =>
	tg.directory({
		configure: tg.file({
			contents: `#!/bin/sh
set -eu
prefix=
for arg in "$@"; do
  case "$arg" in --prefix=*) prefix="\${arg#--prefix=}" ;; esac
done
\${CC:-cc} $CPPFLAGS $CFLAGS "$(dirname "$0")/main.c" $LDFLAGS -o program
printf 'prefix = %s\\nall:\\ninstall:\\n\\tmkdir -p $(prefix)/bin\\n\\tcp program $(prefix)/bin/program\\n' "$prefix" > Makefile
`,
			executable: true,
		}),
		"main.c": program,
	});

export async function testUnwrappedSharedLibrary() {
	const host = std.sdk.canonicalTriple(std.triple.host());
	if (std.triple.environment(host) !== "gnu") {
		console.log(
			"skipped autotools.tg.ts#testUnwrappedSharedLibrary: requires GNU/Linux",
		);
		return null;
	}
	const sdk = await std.sdk();
	const name = "libdeployment.so";
	const library = await std.build`
		mkdir ${tg.output}
		echo 'int answer(void) { return 42; }' | cc -shared -fPIC -x c - -Wl,-soname,${name} -o ${tg.output}/${name}
	`
		.env(sdk)
		.then(tg.Directory.expect);
	const source = await deploymentSource(tg.file`
		#include <stdio.h>
		extern int answer(void);
		int main(void) { printf("%d\\n", answer()); }
	`);
	const options = {
		source,
		extended: false,
		pkgConfig: false,
		env: { LDFLAGS: tg.Mutation.suffix(tg`-L${library} -ldeployment`, " ") },
	};
	const wrapped = await build(options)
		.then((dir) => dir.get("bin/program"))
		.then(tg.File.expect);
	await std.assert.assertFileReferences(wrapped, "ld-linux");
	const manifest = await std.wrap.Manifest.read(wrapped);
	tg.assert(manifest?.interpreter?.kind === "ld-linux");
	tg.assert(
		manifest.interpreter.libraryPaths?.some(
			(path) => path.components[0]?.value === library.id,
		),
		`wrapper did not retain ${name}`,
	);
	const output = await std
		.run(std.shBootstrap`${wrapped} > ${tg.output}`)
		.then(tg.File.expect);
	tg.assert((await output.text) === "42\n");

	const exported = await build(options, { unwrapped: { libraries: [name] } });
	const program = await exported.get("bin/program").then(tg.File.expect);
	await checkExport(program);
	const metadata = await std.file.elfExecutableMetadata(program);
	tg.assert(metadata.needed?.includes(name));
	tg.assert(metadata.interpreter === interpreterPath(host));
	// The exported program must require the caller to supply the library.
	const result = await std
		.run(std.shBootstrap`
			loader=${sdk}/lib/${interpreterName(host)}
			if "$loader" --inhibit-cache --library-path ${sdk}/lib ${program} 2>err; then exit 1; fi
			grep -qF ${name} err
			"$loader" --inhibit-cache --library-path ${library}:${sdk}/lib ${program} > ${tg.output}
		`)
		.then(tg.File.expect);
	tg.assert((await result.text) === "42\n");
	return true;
}

export async function testUnwrappedCross() {
	const build_ = std.sdk.canonicalTriple(std.triple.host());
	const os = std.triple.os(build_);
	const arch = std.triple.arch(build_) === "x86_64" ? "aarch64" : "x86_64";
	const host =
		os === "linux" ? `${arch}-unknown-linux-gnu` : `${arch}-apple-darwin`;
	const version = os === "linux" ? "2.35" : undefined;
	const source = await deploymentSource(deploymentProgram(version));
	const output = await build({
		build: build_,
		host,
		source,
		extended: false,
		pkgConfig: false,
		unwrapped: version ? { glibcVersion: version } : true,
	});
	const executable = await output.get("bin/program").then(tg.File.expect);
	await checkExport(executable);
	if (version) await checkGlibc(executable, host, version);
	const metadata = await std.file.executableMetadata(executable);
	tg.assert(
		os === "linux"
			? metadata.format === "elf" && metadata.arch === arch
			: metadata.format === "mach-o" && metadata.arches.includes(arch),
	);

	return output;
}

/** Build unwrapped macOS executables for both architectures on a Linux build machine. */
export async function testUnwrappedLinuxToDarwin() {
	const build_ = std.sdk.canonicalTriple(std.triple.host());
	if (std.triple.os(build_) !== "linux") {
		console.log(
			"skipped autotools.tg.ts#testUnwrappedLinuxToDarwin: requires Linux",
		);
		return null;
	}
	const source = await deploymentSource(deploymentProgram());
	const results = await Promise.all(
		["aarch64", "x86_64"].map(async (arch) => {
			const host = `${arch}-apple-darwin`;
			const output = await build({
				build: build_,
				host,
				source,
				unwrapped: true,
			});
			const executable = await output.get("bin/program").then(tg.File.expect);
			const metadata = await std.file.executableMetadata(executable);
			tg.assert(
				metadata.format === "mach-o",
				`Expected the ${host} program to be a Mach-O file, but it is ${metadata.format}.`,
			);
			tg.assert(
				metadata.arches.length === 1 && metadata.arches[0] === arch,
				`Expected the ${host} program to be ${arch}, but it is ${metadata.arches.join(", ")}.`,
			);
			return [host, output] as const;
		}),
	);
	return tg.directory(Object.fromEntries(results));
}

/** The result of arg() - an Arg with build, host, and source guaranteed to be resolved. */
export type ResolvedArg = Omit<Arg, "build" | "host" | "phases" | "source"> & {
	build: string;
	host: string;
	/** User phases - either a single Arg or array of Args. Array form preserves mutations until merged with defaults. */
	phases?: std.phases.Arg | Array<std.phases.Arg>;
	source: tg.Directory;
};

/** Resolve autotools args to a mutable arg object. Returns an arg with build, host, and source guaranteed to be resolved. */
export async function arg(...args: tg.Args<Arg>): Promise<ResolvedArg> {
	type MergedArg = Omit<Arg, "phases"> & {
		phases: Array<std.phases.Arg>;
	};
	const merged = await tg.Args.apply<Arg, MergedArg, MergedArg>({
		args,
		map: async (arg) => {
			// Normalize phases to array, flattening if already an array.
			const phases = Array.isArray(arg.phases)
				? arg.phases
				: arg.phases !== undefined && arg.phases !== null
					? [arg.phases]
					: [];
			return {
				...arg,
				phases,
			} as MergedArg;
		},
		reduce: {
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			phases: "append",
			sdk: (a, b) => std.sdk.mergeArg(a, b),
			subtreeEnv: (a, b) => std.env.compose(a ?? null, b ?? null),
			subtreeSdk: (a, b) => std.sdk.mergeArg(a, b),
		},
	});

	const {
		build: build_,
		host: host_,
		phases: phaseArgs = [],
		source,
		...rest
	} = merged;

	tg.assert(source !== undefined && source !== null, `source must be defined`);

	const host = host_ ?? std.triple.host();
	const build = build_ ?? host;

	// Don't pre-merge phases here. Return them as an array so mutations are
	// preserved until merged with defaults in build().
	const phases = phaseArgs.filter((p): p is std.phases.Arg => p !== undefined);

	return {
		build,
		host,
		phases,
		source,
		...rest,
	};
}
