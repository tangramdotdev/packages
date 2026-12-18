import * as bootstrap from "../bootstrap.tg.ts";
import * as std from "../tangram.ts";
import preserveUserXattrs from "./cmake_preserve_user_xattrs.patch" with { type: "file" };
import ninja from "./ninja.tg.ts";

export const metadata = {
	homepage: "https://cmake.org/",
	license: "BSD-3-Clause",
	name: "cmake",
	repository: "https://gitlab.kitware.com/cmake/cmake",
	version: "4.5.1",
	tag: "cmake/4.5.1",
};

export function source() {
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
		.then((source) => bootstrap.patchGnu(source, preserveUserXattrs));
}

export type Arg = {
	build?: string | null;
	env?: std.env.Arg | null;
	host?: string | null;
	source?: tg.Directory | null;
};

/** Build `cmake`. It only builds the LLVM flavor of the SDK, so it supports only Linux hosts. */
export async function cmake(...args: tg.Args<Arg>) {
	const {
		build: build_,
		env: env_,
		host: host_,
		source: source_,
	} = await tg.Args.apply<Arg, tg.ValueOrMaybeMutationMap<Arg>, Arg>({
		args,
		map: async (a) => a,
		reduce: {},
	});
	const host = host_ ?? std.triple.host();
	const build = build_ ?? host;
	const os = std.triple.os(host);
	if (os !== "linux") {
		throw new Error(`std's cmake is only supported on Linux, detected ${os}.`);
	}

	const sourceDir = source_ ?? source();

	const prepare = { command: tg.Mutation.prefix("mkdir work && cd work") };
	const configure = {
		command: `./bootstrap`,
		args: [
			`--parallel=$(nproc)`,
			`--`,
			`-DCMAKE_USE_OPENSSL=OFF`,
			`-DBUILD_SHARED_LIBS=OFF`,
		],
	};
	const phases = { prepare, configure };

	const bootstrapSdk = await std.sdk(bootstrap.sdk.arg(host));
	const envs: tg.Args<std.env.Arg> = [
		bootstrapSdk,
		bootstrap.make.build({ host }),
		{
			TANGRAM_LINKER_PASSTHROUGH: true,
		},
		{
			CC: "cc -static",
			CXX: "c++ -static",
		},
	];
	const env = std.env.compose(...envs, env_ ?? null);

	const result = std.autotools.build({
		build,
		host,
		sdk: "none",
		buildInTree: true,
		env,
		phases,
		source: sourceDir,
	});

	return result;
}

export default cmake;

export type BuildArg = std.args.Execution & {
	/** Link bin/run to this executable in the bin directory. */
	run?: string;

	/** Path to use for the build directory. Default: "build". */
	buildDir?: string;

	/** Granular control over the individual build tools. A `preset` given here replaces the preset implied by `pkgConfig`, `extended`, and `developmentTools`, and the individual tool flags then override that preset. */
	buildTools?: std.dependencies.BuildToolsOverrides;

	/** The CPU bounds for the build's sandbox, in hardware threads. A number is a maximum, and `{ min }` reserves that many threads without capping the build. Default: the runner's default. */
	cpu?: number | tg.Sandbox.Cpu;

	/** Debug mode will enable additional log output, allow failiures in subprocesses, and include a folder of logs at ${tg.output}/.tangram_logs. Default: false */
	debug?: boolean;

	/** Should the development environment include `texinfo`, `help2man`, `autoconf` and `automake`? Default: false. */
	developmentTools?: boolean;

	/** Any environment to add to the target. */
	env?: std.env.Arg;

	/** Should the build environment include `m4`, `bison`, `perl`, and `gettext`? Default: true. */
	extended?: boolean;

	/** Should the flags include FORTIFY_SORUCE? `false` will disable, `true` will default to 3, values less than 0 or greater than 3 will throw an error. Default: 3.  */
	fortifySource?: boolean | number;

	/** Use full RELRO? Will use partial if disabled.  May cause long start-up times in large programs. Default: true. */
	fullRelro?: boolean;

	/** Which generator to use. Default: "Ninja" */
	generator?: "Ninja" | "Unix Makefiles";

	/** Should we add the extra set of harderning CFLAGS? Default: true*/
	hardeningCFlags?: boolean;

	/** The computer this build should get compiled on. */
	host?: string;

	/** The memory bounds for the build's sandbox, in bytes. A number is a maximum, and `{ min }` reserves that much memory without capping the build. Default: the runner's default. */
	memory?: number | tg.Sandbox.Resource;

	/** The value to pass to `-march` in the default CFLAGS. Default: undefined. */
	march?: string;

	/** The value to pass to `-mtune` in the default CFLAGS. Default: "generic". */
	mtune?: string;

	/** The optlevel to pass. Defaults to "2" */
	opt?: "1" | "2" | "3" | "s" | "z" | "fast";

	/** Override the default phase order. Default: ["configure", "build", "install"]. */
	order?: Array<string>;

	/** Should make jobs run in parallel? Default: false until new branch. */
	parallel?: boolean | number;

	/** Override the phases. */
	phases?: std.phases.Arg;

	/** Should we normalize the prefix written to pkg-config files? Default: true. */
	normalizePkgConfigPrefix?: boolean;

	/** Should the build environment include pkg-config? Default: true */
	pkgConfig?: boolean;

	/** Compile with `-pipe`? This option allows the compiler to use pipes instead of tempory files internally, speeding up compilation at the cost of increased memory. Disable if compiling in low-memory environments. This has no effect on the output. Default: true. */
	pipe?: boolean;

	/** The filepath to use as the installation prefix. Usually the default is what you want here. */
	prefixPath?: tg.Template.Arg;

	/** Arguments to use for the SDK. */
	sdk?: std.sdk.Arg;

	/** The source to build, which must be an autotools binary distribution bundle. This means there must be a configure script in the root of the source code. If necessary, autoreconf must be run before calling this function. */
	source?: tg.Template.Arg;

	/** Should executables be stripped? Default is true. */
	stripExecutables?: boolean;

	/** The computer this build produces executables for. */
	target?: string;

	/** Export native executables in bin, sbin, and libexec without Tangram wrappers or artifact dependencies. Select static dependencies through the project's CMake options. */
	unwrapped?: boolean | std.sdk.UnwrappedArg;
};

/** Construct a cmake package build target. */
export async function build(...args: tg.Args<BuildArg>) {
	type MergedArg = Omit<BuildArg, "phases"> & {
		phases: Array<std.phases.Arg>;
	};
	const {
		bootstrap: callerTools,
		sandbox,
		buildDir = "build",
		buildTools,
		cpu,
		debug = false,
		developmentTools = false,
		env: userEnv,
		extended = true,
		fortifySource: fortifySource_ = 2,
		fullRelro = true,
		generator = "Ninja",
		hardeningCFlags = true,
		host: host_,
		march,
		memory,
		mtune = "generic",
		normalizePkgConfigPrefix = true,
		opt = "2",
		order,
		parallel = true,
		phases: userPhaseArgs = [],
		pkgConfig = true,
		pipe = true,
		prefixPath = tg`${tg.output}`,
		run,
		sdk: sdkArg,
		source,
		stripExecutables = true,
		target: target_,
		unwrapped = false,
	} = await tg.Args.apply<BuildArg, MergedArg, MergedArg>({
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
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			phases: "append",
			sdk: (a, b) => std.sdk.mergeArg(a, b),
		},
	});

	// Make sure the the arguments provided a source.
	tg.assert(source !== undefined, `source must be defined`);

	// Detect the host system from the environment.
	const host = host_ ?? std.triple.host();
	const target = target_ ?? host;
	const os = std.triple.os(host);

	// Set up env.
	let envs: tg.Args<std.env.Arg> = [];

	// Add C/C++ compiler environment (flags, SDK, build tools).
	const ccEnv = await std.cc.env({
		...std.args.optional("bootstrap", callerTools),
		build: host,
		host: unwrapped ? target : host,
		...(buildTools !== undefined ? { buildTools } : {}),
		developmentTools,
		extended,
		fortifySource: fortifySource_,
		fullRelro,
		hardeningCFlags,
		...(march !== undefined ? { march } : {}),
		mtune,
		opt,
		pipe,
		pkgConfig,
		...(sdkArg !== undefined ? { sdk: sdkArg } : {}),
		stripExecutables,
		unwrapped,
	});
	envs.push(ccEnv);

	// Add cmake to env.
	if (!callerTools) envs.push(await tg.build(cmake, { host }).named("cmake"));

	// If the generator is ninja, add ninja to env.
	if (!callerTools && generator === "Ninja") {
		envs.push(await tg.build(ninja, { host }).named("ninja"));
	}

	if (!callerTools) envs.push(std.cc.crossEnv(host, target));

	// Include any user-defined env with higher precedence than the SDK and cmake settings. A build that brings its own toolchain also brings its own utilities, so only a build with an SDK gets the standard set.
	const env =
		callerTools || sdkArg === "none"
			? await std.env.compose(...envs, userEnv ?? null)
			: await std.env.arg(...envs, userEnv ?? null);

	const searchPathArgs = [
		`-DCMAKE_LIBRARY_PATH="$(printenv LIBRARY_PATH | tr ':' ';')"`,
		`-DCMAKE_INCLUDE_PATH="$(printenv CPATH | tr ':' ';');$(echo | \${CC:-cc} -E -Wp,-v - 2>&1 >/dev/null | sed -n 's|^ /|/|p' | tr '\\n' ';')"`,
	];

	// Define default phases.
	const configureArgs = [
		`-S`,
		tg.template(source),
		`-G`,
		`"${generator}"`,
		tg`-DCMAKE_INSTALL_PREFIX=${prefixPath}`,
		...searchPathArgs,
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

	// Build fixup phase command if needed.
	let defaultFixupCommand = tg.template();
	if (debug) {
		defaultFixupCommand = tg`${defaultFixupCommand}\nmkdir -p "$LOGDIR" && cp config.log "$LOGDIR/config.log"`;
	}
	if (normalizePkgConfigPrefix) {
		const pkgconfigFixup = await std.pkgconfig.shellNormalizeCommand();
		defaultFixupCommand = tg`${defaultFixupCommand}\n${pkgconfigFixup}`;
	}
	const needsFixup = debug || normalizePkgConfigPrefix;

	const defaultPhases = {
		configure: defaultConfigure,
		build: defaultBuild,
		install: defaultInstall,
		...(needsFixup ? { fixup: { command: defaultFixupCommand } } : {}),
	};

	// Merge default phases with user phases.
	const mergedPhases = await std.phases.arg(defaultPhases, ...userPhaseArgs);

	const system = std.triple.archAndOs(host);
	const output = await std.phases
		.run({
			...std.args.optional("bootstrap", callerTools),
			...std.args.optional("sandbox", sandbox),
			...(!callerTools ? { utils: "bootstrap" as const } : {}),
			debug,
			phases: mergedPhases,
			env,
			host: system,
			...std.args.optional("cpu", cpu),
			...std.args.optional("memory", memory),
			...(order !== undefined ? { order } : {}),
		})
		.then(tg.Directory.expect);
	const directory = unwrapped
		? await std.directory.unwrapped(
				output,
				target,
				typeof unwrapped === "object" ? unwrapped : undefined,
			)
		: output;
	return std.directory.withRun(directory, run);
}

export async function testUnwrapped(
	builder: (arg: {
		source: tg.Directory;
		unwrapped: std.sdk.UnwrappedArg;
	}) => Promise<tg.Directory> = build,
) {
	if (builder === build && std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk/cmake.tg.ts#testUnwrapped: requires Linux");
		return null;
	}
	const source = await tg.directory({
		"CMakeLists.txt": tg.file(`cmake_minimum_required(VERSION 3.28)
project(unwrapped C)
include(CheckCSourceRuns)
check_c_source_runs("int main(void) { return 0; }" PROBE_RUNS)
if(NOT PROBE_RUNS)
  message(FATAL_ERROR "the configure probe must run in the sandbox")
endif()
add_executable(program main.c)
install(TARGETS program)
`),
		"main.c": tg.file(
			'#include <stdio.h>\nint main(void) { puts("unwrapped cmake"); return 0; }\n',
		),
	});
	const output = await builder({
		source,
		unwrapped: { glibcVersion: "2.39" },
	});
	const executable = await output.get("bin/program").then(tg.File.expect);
	tg.assert((await std.wrap.Manifest.read(executable)) === undefined);
	tg.assert(Object.keys(await executable.dependencies).length === 0);
	const stdout = await std.$`${std.wrap(executable)} > ${tg.output}`.then(
		tg.File.expect,
	);
	tg.assert((await stdout.text) === "unwrapped cmake\n");

	return output;
}

export async function test() {
	// This cmake only supports Linux hosts.
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk/cmake.tg.ts#test: requires Linux");
		return null;
	}
	return std.assert.pkg(cmake, {
		binaries: [std.assert.displaysVersion("cmake", metadata.version)],
	});
}

/** Check that cmake copies keep a file's dependencies, including when the source is a symlink. */
export async function testDependencyXattrs() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk/cmake.tg.ts#testDependencyXattrs: requires Linux");
		return null;
	}
	const cmakeArtifact = await tg
		.build(cmake)
		.named("cmake")
		.then(tg.Directory.expect);
	await assertCopiesKeepDependencies(cmakeArtifact);
	return true;
}

/** Check that installing an executable and a library that link other libraries from the same project keeps their dependencies. */
export async function testInstallTargets() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk/cmake.tg.ts#testInstallTargets: requires Linux");
		return null;
	}
	const output = await build({ source: await installTargetsSource() });
	await assertInstallTargets(output);
	return true;
}

/** Assert that copies made by the given cmake keep a file's dependencies and contents. */
export async function assertCopiesKeepDependencies(
	cmakeArtifact: tg.Unresolved<tg.Directory>,
) {
	const dependency = await tg.file("dependency");
	const source = await tg.directory({
		installed: tg.file({
			contents: "executable",
			dependencies: { [dependency.id]: { node: dependency } },
			executable: true,
		}),
		link: tg.symlink("installed"),
	});
	const script = await tg.file(
		[
			'file(INSTALL DESTINATION "${DESTINATION}" TYPE EXECUTABLE FILES "${SOURCE}/installed")',
			'configure_file("${SOURCE}/link" "${DESTINATION}/configured" COPYONLY)',
			"",
		].join("\n"),
	);
	const output = await std
		.build(std.shBootstrap`
			cmake -E make_directory ${tg.output}
			cmake -E copy ${source}/installed ${tg.output}/copied
			cmake -E copy ${source}/link ${tg.output}/copied-link
			cmake -DSOURCE=${source} -DDESTINATION=${tg.output} -P ${script}
		`)
		.env(await tg.resolve(cmakeArtifact))
		.then(tg.Directory.expect);
	for (const name of ["configured", "copied", "copied-link", "installed"]) {
		const file = await output.get(name).then(tg.File.expect);
		const ids = (await file.dependencyObjects).map((object) => object.id);
		tg.assert(
			ids.length === 1 && ids[0] === dependency.id,
			`expected the ${name} file to retain its dependency`,
		);
		tg.assert(
			(await file.text) === "executable",
			`expected the ${name} file to retain its contents`,
		);
	}
}

/** A project whose install step edits the RPATHs of an executable and a library. Any failed edit fails the install. */
export async function installTargetsSource() {
	return await tg.directory({
		"CMakeLists.txt": tg.file(`cmake_minimum_required(VERSION 3.28)
project(install_targets C)
add_library(greeting SHARED greeting.c)
add_library(message SHARED message.c)
target_link_libraries(message PRIVATE greeting)
add_executable(program main.c)
target_link_libraries(program PRIVATE message)
if(APPLE)
  set_target_properties(program PROPERTIES INSTALL_RPATH "@loader_path/../lib")
endif()
install(CODE "set(CMAKE_EXECUTE_PROCESS_COMMAND_ERROR_IS_FATAL ANY)")
install(TARGETS greeting message program)
`),
		"greeting.c": tg.file(`const char *greeting(void) { return "hello"; }\n`),
		"main.c": tg.file(
			`void message(void);\nint main(void) { message(); return 0; }\n`,
		),
		"message.c": tg.file(
			`#include <stdio.h>\nconst char *greeting(void);\nvoid message(void) { printf("%s from a library\\n", greeting()); }\n`,
		),
	});
}

/** Assert that the installed executable and library from `installTargetsSource` kept their dependencies, and that the executable runs. */
export async function assertInstallTargets(output: tg.Directory) {
	const extension =
		std.triple.os(std.triple.host()) === "darwin" ? "dylib" : "so";
	for (const name of ["bin/program", `lib/libmessage.${extension}`]) {
		const file = await output.get(name).then(tg.File.expect);
		tg.assert(
			(await file.dependencyObjects).length > 0,
			`expected ${name} to retain its dependencies`,
		);
	}
	const program = await output.get("bin/program").then(tg.File.expect);
	await std.assert.stdoutIncludes(program, "hello from a library");
}
