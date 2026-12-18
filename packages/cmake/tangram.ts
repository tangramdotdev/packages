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
	run: "cmake",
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
		curl: curl.self,
		libiconv: {
			build: libiconv.self,
			kind: "runtime",
			when: { hostOs: "darwin" },
		},
		libpsl: libpsl.self,
		ncurses: ncurses.self,
		openssl: openssl.self,
		zlib: zlib.self,
		zstd: zstd.self,
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

/** Build `cmake`. */
export async function self(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{ source: source(), deps, setRuntimeLibraryPath: true },
		...args,
	);
	const { host, source: sourceDir } = arg;
	const os = std.triple.os(host);

	// Get individual artifacts for env and libraryPaths wrapping.
	const artifacts = await std.deps.artifacts(deps, arg);
	const artifactList = Object.values(artifacts).filter(
		(v): v is tg.Directory => v !== undefined,
	);

	const configureArgs = [
		os === "darwin" ? "--parallel=8" : "--parallel=$(nproc)",
		"--system-curl",
		"--",
		`-DCMAKE_LIBRARY_PATH="$(echo \${LIBRARY_PATH:-} | tr ':' ';')"`,
		`-DCMAKE_INCLUDE_PATH="$(echo \${CPATH:-} | tr ':' ';');$(echo | cc -E -Wp,-v - 2>&1 >/dev/null | sed -n 's|^ /|/|p' | tr '\\n' ';')"`,
	];
	const prepare = {
		command: tg.Mutation.prefix("mkdir work && cd work", "\n"),
	};
	const configure = {
		command: tg`${sourceDir}/bootstrap`,
		args: configureArgs,
	};

	const env = await std.env.compose(...artifactList, arg.env ?? null);

	let result = await std.autotools.build({
		...arg,
		deps: null,
		setRuntimeLibraryPath: !arg.bootstrap && arg.setRuntimeLibraryPath === true,
		env,
		phases: [
			{ prepare, configure },
			...(Array.isArray(arg.phases) ? arg.phases : [arg.phases ?? {}]),
		],
	});

	if (!arg.bootstrap && os === "linux") {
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

type Options = {
	cpu?: number | tg.Sandbox.Cpu;
	generator?: "Ninja" | "Unix Makefiles";
	memory?: number | tg.Sandbox.Resource;
	parallel?: boolean | number | null;
	target?: string | null;
	/** Export native executables that use system libraries. */
	unwrapped?: boolean | std.sdk.UnwrappedArg;
};

export type BuildArg = std.cc.BuildArg & Options;
export type ResolvedArg = std.cc.ResolvedBuildArg & Options;

export function arg(...args: tg.Args<BuildArg>): Promise<ResolvedArg> {
	return std.cc.buildArg(...args);
}

/** Compose CMake and its generator with the compiler for the selected target. */
function buildTools(
	arg: std.cc.EnvArg & Pick<Options, "generator">,
) {
	const host = arg.build ?? arg.host;
	const generator =
		arg.generator === "Unix Makefiles"
			? tg.build(make.self, { host })
			: tg.build(ninja.self, { host });
	return std.env.compose(
		arg.sdk === "none" ? null : std.cc.crossEnv(host, arg.host),
		std.cc.env(arg),
		tg.build(self, { host }),
		generator,
	);
}

export type ShellArg = Omit<Parameters<typeof buildTools>[0], "host"> & {
	host?: string;
};

export async function shell(...args: tg.Args<ShellArg>) {
	const arg = await std.packages.applyArgs<ShellArg>(...args);
	return std.shell(buildTools(arg));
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
		generator = "Ninja",
		host,
		memory,
		processName,
		network = false,
		order,
		parallel = true,
		phases: userPhaseArgs,
		prefixPath = tg`${tg.output}`,
		source,
		target: target_,
		unwrapped = false,
	} = resolved;

	const target = target_ ?? host;
	const os = std.triple.os(build_);

	const env = await std.env.compose(
		resolved.bootstrap
			? null
			: buildTools({ ...resolved, host: target, env: null }),
		userEnv ?? null,
	);

	const cross =
		std.sdk.canonicalTriple(build_) !== std.sdk.canonicalTriple(target);

	// Define default phases.
	const configureArgs = [
		`-S`,
		tg.template(source),
		`-G`,
		`"${generator}"`,
		tg`-DCMAKE_INSTALL_PREFIX=${prefixPath}`,
		`-DCMAKE_INSTALL_LIBDIR=lib`,
		...(cross
			? [
					`-DCMAKE_SYSTEM_NAME=${std.triple.os(target) === "darwin" ? "Darwin" : "Linux"}`,
					`-DCMAKE_SYSTEM_PROCESSOR=${std.triple.arch(target)}`,
				]
			: []),
		`-DCMAKE_LIBRARY_PATH="$(printenv LIBRARY_PATH | tr ':' ';')"`,
		`-DCMAKE_INCLUDE_PATH="$(printenv CPATH | tr ':' ';');$(echo | \${CC:-cc} -E -Wp,-v - 2>&1 >/dev/null | sed -n 's|^ /|/|p' | tr '\\n' ';')"`,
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

	const mergedPhases = await std.phases.arg(defaultPhases, userPhaseArgs);
	const system = std.triple.archAndOs(build_);
	const output = await std.phases
		.run({
			...std.args.optional("bootstrap", resolved.bootstrap),
			...std.args.optional("sandbox", resolved.sandbox),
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
	const directory = unwrapped
		? await std.directory.unwrapped(
				output,
				target,
				typeof unwrapped === "object" ? unwrapped : undefined,
			)
		: output;
	return std.directory.withRun(directory, resolved.run);
}

/** A supplied environment must be sufficient even with bootstrap enabled. */
export async function testSuppliedTools() {
	const source = await tg.directory({
		"CMakeLists.txt": tg.file(
			"cmake_minimum_required(VERSION 3.20)\nproject(hello C)\nadd_executable(hello main.c)\ninstall(TARGETS hello DESTINATION bin)\n",
		),
		"main.c": tg.file("int main(void) { return 0; }\n"),
	});
	const output = await build({
		bootstrap: true,
		source,
		env: shell({ host: std.triple.host() }),
		phases: { install: { post: 'test -x "$TANGRAM_OUTPUT/bin/hello"' } },
	});
	await std.build`${output}/bin/hello`;
}

export async function test() {
	await testSuppliedTools();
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
