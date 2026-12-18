import * as std from "std" with { source: "../std" };
import * as curl from "curl" with { source: "../curl.tg.ts" };
import * as libiconv from "libiconv" with { source: "../libiconv.tg.ts" };
import * as libpsl from "libpsl" with { source: "../libpsl.tg.ts" };
import * as make from "gnumake" with { source: "../gnumake.tg.ts" };
import * as ncurses from "ncurses" with { source: "../ncurses.tg.ts" };
import * as openssl from "openssl" with { source: "../openssl.tg.ts" };
import * as zlib from "zlib-ng" with { source: "../zlib-ng.tg.ts" };
import * as zstd from "zstd" with { source: "../zstd.tg.ts" };

import patches from "./patches" with { type: "directory" };

import * as ninja from "./ninja.tg.ts";
export * as ninja from "./ninja.tg.ts";

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://cmake.org/",
	license: "BSD-3-Clause",
	name: "cmake",
	repository: "https://gitlab.kitware.com/cmake/cmake",
	version: "4.5.1",
	tag: "cmake/4.5.1",
	provides: {
		binaries: ["cmake"],
	},
};

export async function source() {
	const { version } = metadata;
	const checksum =
		"sha256:a79bf33cbe05686fdf79c2bbbcfe5e8e62ad16d3d540fa737cbedfeed41fb69e";
	const owner = "Kitware";
	const repo = "CMake";
	const tag = `v${version}`;
	return std.download
		.fromGithub({
			checksum,
			owner,
			repo,
			source: "release",
			tag,
			version,
		})
		.then((source) => std.patch(source, patches));
}

export function deps() {
	return std.deps({
		curl: curl.build,
		libiconv: {
			build: libiconv.build,
			kind: "runtime",
			when: { hostOs: "darwin" },
		},
		libpsl: libpsl.build,
		ncurses: ncurses.build,
		openssl: openssl.build,
		zlib: zlib.build,
		zstd: zstd.build,
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

/** Build `cmake`. */
export async function self(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{ source: source(), deps, setRuntimeLibraryPath: true },
		...args,
	);
	const { build: build_, host, source: sourceDir } = arg;
	const os = std.triple.os(host);

	// Get individual artifacts for env and libraryPaths wrapping.
	const artifacts = await std.deps.artifacts(deps, {
		build: build_,
		host,
		...std.args.optional("sdk", arg.sdk),
		...std.args.optional("subtreeEnv", arg.subtreeEnv),
		...std.args.optional("subtreeSdk", arg.subtreeSdk),
	});
	const artifactList = Object.values(artifacts).filter(
		(v): v is tg.Directory => v !== undefined,
	);

	const configureArgs = [
		"--parallel=$(nproc)",
		"--system-curl",
		"--",
		`-DCMAKE_LIBRARY_PATH="$(echo $LIBRARY_PATH | tr ':' ';')"`,
		`-DCMAKE_INCLUDE_PATH="$(echo $CPATH | tr ':' ';');$(echo | cc -E -Wp,-v - 2>&1 >/dev/null | sed -n 's|^ /|/|p' | tr '\\n' ';')"`,
	];
	const prepare = {
		command: tg.Mutation.prefix("mkdir work && cd work", "\n"),
	};
	const configure = {
		command: tg`${sourceDir}/bootstrap`,
		args: configureArgs,
	};

	const env = await std.env.arg(...artifactList, arg.env ?? null);

	let result = await std.autotools.build({
		...arg,
		env,
		phases: { prepare, configure },
	});

	if (os === "linux") {
		const libraryPaths = artifactList.map((dir) =>
			dir.get("lib").then(tg.Directory.expect),
		);
		const binDir = await result.get("bin").then(tg.Directory.expect);
		for await (const [name, artifact] of binDir) {
			const file = tg.File.expect(artifact);
			const wrappedFile = await std.wrap(file, { libraryPaths });
			result = await tg.directory(result, { [`bin/${name}`]: wrappedFile });
		}
	}

	return result;
}

export default self;

export type BuildArg = {
	/** The machine performing the compilation. */
	build?: string | null;

	/** Path to use for the build directory. Default: "build". */
	buildDir?: string;

	/** If the build requires network access, provide a checksum or the string "any" to accept any result. */
	checksum?: tg.Checksum | null;

	/** The CPU bounds for the build's sandbox, in hardware threads. A number is a maximum, and `{ min }` reserves that many threads without capping the build. Default: the runner's default. */
	cpu?: number | tg.Sandbox.Cpu;

	/** Debug mode will enable additional log output, allow failures in subprocesses, and include a folder of logs at ${tg.output}/.tangram_logs. Default: false */
	debug?: boolean;

	/** Dependencies configuration. */
	deps?: std.deps.ConfigArg | null;

	/** Any environment to add to the target. */
	env?: std.env.Arg | null;

	/** Should the build environment include `m4`, `bison`, `perl`, and `gettext`? Default: true. */
	extended?: boolean;

	/** Should the flags include FORTIFY_SOURCE? `false` will disable, `true` will default to 3, values less than 0 or greater than 3 will throw an error. Default: 3. */
	fortifySource?: boolean | number | null;

	/** Use full RELRO? Will use partial if disabled. May cause long start-up times in large programs. Default: true. */
	fullRelro?: boolean;

	/** Which generator to use. Default: "Ninja" */
	generator?: "Ninja" | "Unix Makefiles";

	/** Should we add the extra set of hardening CFLAGS? Default: true */
	hardeningCFlags?: boolean;

	/** The computer this build should get compiled on. */
	host?: string | null;

	/** The value to pass to `-march` in the default CFLAGS. Default: undefined. */
	march?: string | null;

	/** The memory bounds for the build's sandbox, in bytes. A number is a maximum, and `{ min }` reserves that much memory without capping the build. Default: the runner's default. */
	memory?: number | tg.Sandbox.Resource;

	/** The value to pass to `-mtune` in the default CFLAGS. Default: "generic". */
	mtune?: string | null;

	/** A name for the build process. */
	processName?: string | null;

	/** Should this build have network access? Must set a checksum to enable. Default: false. */
	network?: boolean;

	/** The optlevel to pass. Defaults to "2" */
	opt?: "1" | "2" | "3" | "s" | "z" | "fast" | null;

	/** Override the default phase order. Default: ["configure", "build", "install"]. */
	order?: Array<string> | null;

	/** Should make jobs run in parallel? Default: false until new branch. */
	parallel?: boolean | number | null;

	/** Override the phases. */
	phases?: std.phases.Arg | std.phases.Arg[] | null;

	/** Compile with `-pipe`? This option allows the compiler to use pipes instead of temporary files internally, speeding up compilation at the cost of increased memory. Disable if compiling in low-memory environments. This has no effect on the output. Default: true. */
	pipe?: boolean;

	/** Should the build environment include pkg-config? Default: true */
	pkgConfig?: boolean;

	/** The filepath to use as the installation prefix. Usually the default is what you want here. */
	prefixPath?: tg.Template.Arg | null;

	/** Arguments to use for the SDK. */
	sdk?: std.sdk.Arg | null;

	/** The source to build. Can be a Directory or a template path that resolves to a directory. */
	source?: tg.Directory | tg.Template | null;

	/** Environment to propagate to all dependencies in the subtree. */
	subtreeEnv?: std.env.Arg;

	/** SDK configuration to propagate to all dependencies in the subtree. */
	subtreeSdk?: std.sdk.Arg | null;

	/** Should executables be stripped? Default is true. */
	stripExecutables?: boolean;

	/** The computer this build produces executables for. */
	target?: string | null;

	/** Export native executables in bin, sbin, and libexec without Tangram wrappers or artifact dependencies. Select static dependencies through the project's CMake options. */
	unwrapped?: boolean | std.sdk.UnwrappedArg;
};

/** The result of arg() - a BuildArg with build, host, and source guaranteed to be resolved. */
export type ResolvedArg = Omit<
	BuildArg,
	"build" | "host" | "source" | "phases"
> & {
	build: string;
	host: string;
	source: tg.Directory | tg.Template;
	/** User phases - either a single Arg or array of Args. Array form preserves mutations until merged with defaults. */
	phases?: std.phases.Arg | Array<std.phases.Arg>;
};

/** Resolve cmake args to a mutable arg object. Returns a BuildArg with build, host, and source guaranteed to be resolved. */
export async function arg(...args: tg.Args<BuildArg>): Promise<ResolvedArg> {
	type MergedArg = Omit<BuildArg, "phases"> & {
		phases: Array<std.phases.Arg>;
	};
	const merged = await tg.Args.apply<BuildArg, MergedArg, MergedArg>({
		args,
		map: async (arg) => {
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
			env: (a, b) => std.env.arg(a ?? null, b ?? null),
			phases: "append",
			sdk: (a, b) => std.sdk.mergeArg(a, b),
			subtreeEnv: (a, b) => std.env.arg(a ?? null, b ?? null),
			subtreeSdk: (a, b) => std.sdk.mergeArg(a, b),
		},
	});

	const {
		build: build_,
		deps,
		env: userEnv,
		host: host_,
		phases: userPhaseArgs = [],
		source: source_,
		...rest
	} = merged;

	tg.assert(
		source_ !== undefined && source_ !== null,
		"source must be defined",
	);
	const source = await tg.resolve(source_);

	// Determine build and host triples.
	const host = host_ ?? std.triple.host();
	const build = build_ ?? host;

	// Build dependencies and create env.
	const depsConfig = await std.deps.resolveConfig(deps);
	const depsEnv = depsConfig
		? await std.deps.env(depsConfig, {
				build,
				host,
				...std.args.optional("sdk", rest.sdk),
				...std.args.optional("env", userEnv),
				...std.args.optional("subtreeEnv", rest.subtreeEnv),
				...std.args.optional("subtreeSdk", rest.subtreeSdk),
			})
		: undefined;

	// Merge phases.
	const mergedPhases = await std.phases.arg(...userPhaseArgs);

	// Merge env: deps env → user env.
	const env = await std.env.arg(depsEnv ?? null, userEnv ?? null);

	return {
		build,
		host,
		source,
		env,
		phases: mergedPhases,
		...rest,
	};
}

/** Construct a cmake package build target. */
export async function build(...args: tg.Args<BuildArg>) {
	const resolved = await arg(...args);
	const {
		build: build_,
		buildDir = "build",
		checksum,
		cpu,
		debug = false,
		env: userEnv,
		extended = true,
		fortifySource: fortifySource_ = 2,
		fullRelro = true,
		generator = "Ninja",
		hardeningCFlags = true,
		host,
		march,
		memory,
		mtune = "generic",
		processName,
		network = false,
		opt = "2",
		order,
		parallel = true,
		phases: userPhaseArgs,
		pkgConfig = true,
		pipe = true,
		prefixPath = tg`${tg.output}`,
		sdk: sdkArg,
		source,
		stripExecutables = true,
		target: target_,
		unwrapped = false,
	} = resolved;

	const target = target_ ?? host;
	const os = std.triple.os(host);

	// Set up env.
	let envs: Array<tg.Unresolved<std.env.Arg>> = [];

	// Add C/C++ compiler environment (flags, SDK, build tools).
	const ccEnv = await std.cc.env({
		host: unwrapped ? target : host,
		build: build_,
		extended,
		fortifySource: fortifySource_ ?? 2,
		fullRelro,
		hardeningCFlags,
		...std.args.optional("march", march),
		mtune: mtune ?? "generic",
		opt: opt ?? "2",
		pipe,
		pkgConfig,
		...std.args.optional("sdk", sdkArg),
		stripExecutables,
		unwrapped,
	});
	envs.push(ccEnv);

	// Add cmake to env.
	const cmakeArtifact = await tg.build(self, { host });
	envs.push(cmakeArtifact);

	// If the generator is ninja, add ninja to env.
	if (generator === "Ninja") {
		envs.push(await tg.build(ninja.build, { host }));
	} else if (generator === "Unix Makefiles") {
		envs.push(await tg.build(make.build, { host }));
	}

	// Include any user-defined env with higher precedence than the SDK and cmake settings.
	const env = await std.env.arg(...envs, userEnv ?? null);

	const ccName = host !== target ? `${target}-cc` : `cc`;

	// Define default phases.
	const configureArgs = [
		`-S`,
		tg.template(source),
		`-G`,
		`"${generator}"`,
		tg`-DCMAKE_INSTALL_PREFIX=${prefixPath}`,
		`-DCMAKE_INSTALL_LIBDIR=lib`,
		`-DCMAKE_LIBRARY_PATH="$(printenv LIBRARY_PATH | tr ':' ';')"`,
		`-DCMAKE_INCLUDE_PATH="$(printenv CPATH | tr ':' ';');$(echo | ${ccName} -E -Wp,-v - 2>&1 >/dev/null | sed -n 's|^ /|/|p' | tr '\\n' ';')"`,
		`-B`,
		buildDir,
	];
	const defaultConfigure = {
		command: `cmake`,
		args: configureArgs,
	};

	const jobs = parallel ? (os === "darwin" ? "8" : "$(nproc)") : "1";
	const jobsArg = `-j${jobs}`;
	const defaultBuild = {
		command: `cmake`,
		args: [`--build`, buildDir, jobsArg],
	};

	const defaultInstall = {
		command: `cmake`,
		args: [`--build`, buildDir, `--target`, `install`],
	};

	const defaultPhases = {
		configure: defaultConfigure,
		build: defaultBuild,
		install: defaultInstall,
		...(debug
			? {
					fixup: {
						command: `mkdir -p $LOGDIR && cp config.log $LOGDIR/config.log`,
					},
				}
			: {}),
	};

	// Normalize user phases to array for merging.
	const userPhasesArray = Array.isArray(userPhaseArgs)
		? userPhaseArgs
		: userPhaseArgs !== undefined
			? [userPhaseArgs]
			: [];

	// Merge default phases with user phases.
	const mergedPhases = await std.phases.arg(defaultPhases, ...userPhasesArray);

	const system = std.triple.archAndOs(host);
	const output = await std.phases
		.run({
			utils: "bootstrap",
			debug,
			phases: mergedPhases,
			env,
			host: system,
			checksum: checksum ?? null,
			network,
			...std.args.optional("cpu", cpu),
			...std.args.optional("memory", memory),
			...(order !== undefined ? { order } : {}),
			...(processName !== undefined ? { processName } : {}),
		})
		.then(tg.Directory.expect);
	return unwrapped
		? std.directory.unwrapped(
				output,
				target,
				typeof unwrapped === "object" ? unwrapped : undefined,
			)
		: output;
}

export async function test() {
	await testCheckTypeSize();
	await testDependencyXattrs();
	await testInstallTargets();
	await testUnwrapped();

	const spec = std.assert.defaultSpec(metadata);
	await std.assert.pkg(self, spec);

	await ninja.test();

	return true;
}

export const testUnwrapped = () => std.sdkModule.cmake.testUnwrapped(build);

/** Check that CMake can read a type size and still run the next compiler probe. */
export async function testCheckTypeSize() {
	const source = await tg.directory({
		"CMakeLists.txt": tg.file(`cmake_minimum_required(VERSION 3.28)
project(type_size C)
include(CheckTypeSize)
check_type_size("int16_t" INT16_SIZE LANGUAGE C)
if(NOT INT16_SIZE EQUAL 2)
  message(FATAL_ERROR "expected a two-byte int16_t")
endif()
include(CheckCSourceRuns)
check_c_source_runs("int main(void) { return 0; }" PROBE_RUNS)
if(NOT PROBE_RUNS)
  message(FATAL_ERROR "the probe after the type size check failed")
endif()
install(FILES CMakeLists.txt DESTINATION .)
`),
	});
	await build({ source });
	return true;
}

/** Check that cmake copies keep a file's dependencies, including when the source is a symlink. */
export async function testDependencyXattrs() {
	await std.sdkModule.cmake.assertCopiesKeepDependencies(self());
	return true;
}

/** Check that installing an executable and a library that link other libraries from the same project keeps their dependencies. */
export async function testInstallTargets() {
	const source = await std.sdkModule.cmake.installTargetsSource();
	const output = await build({ source });
	await std.sdkModule.cmake.assertInstallTargets(output);
	return true;
}
