import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };
import tests from "./tests" with { type: "directory" };
import {
	rustTriple,
	tools as rustTools,
	type ToolchainArg,
} from "./tools.tg.ts";

export type Arg = { build?: string } & ToolchainArg &
	std.args.Execution & {
		/** The name of the crate. If not provided ,the ID of the source directory will be used. */
		crateName?: string;

		/** The type of crate to build */
		crateType?:
			| "bin"
			| "lib"
			| "rlib"
			| "dylib"
			| "cdylib"
			| "staticlib"
			| "proc-macro";

		/** Which rust edition to use */
		edition?: "2015" | "2018" | "2021" | "2024";

		/** Environment variables to set during the build */
		env?: std.env.Arg;

		/** Arbitrary cfg ooptions to set */
		cfgOptions?: Array<string>;

		/** Optimization level */
		optimizationLevel?: RustOptimizationLevel;

		/** Whether to enable Link Time Optimization */
		lto?: boolean | "thin" | "fat";
		run?: string;

		/** Additional flags to pass to rustc */
		rustcFlags?: Array<string>;

		/** Dependencies to include in the build */
		rustDependencies?: Array<RustDependency>;

		/** Should we mirror the contents `LIBRARY_PATH` in `LD_LIBRARY_PATH`/`DYLD_LIBRARY_PATH`? Default: false */
		setRuntimeLibraryPath?: boolean;

		/** If a directory, locate either main.rs or lib.rs, and infer the crate type. If a file, must specify the crate type. */
		source: tg.Directory;

		/** Should we use verbose settings? Default: false */
		verbose?: boolean;
	};

export type RustOptimizationLevel = "0" | "1" | "2" | "3" | "s" | "z";

export type RustDependency = {
	name: string;
	version?: string;
	cfgOptions?: Array<string>;
	/** If no path or git args are provided, source from crates.io */
	artifact?: tg.Directory;
	git?: string;
	branch?: string;
	rev?: string;
	tag?: string;
	checksum?: tg.Checksum;
};

export async function build(...args: tg.Args<Arg>) {
	const {
		crateName: crateName_,
		crateType: crateType_,
		edition = "2024",
		cfgOptions,
		lto,
		optimizationLevel,
		rustcFlags,
		run,
		rustDependencies,
		setRuntimeLibraryPath = false,
		source,
		verbose = false,
		...options
	} = await std.packages.applyArgs<Arg>(...args);
	const { bootstrap, env, sandbox } = options;
	const target = options.target ?? options.host;
	const rustTarget = rustTriple(target);

	// The SDK names its cross tools after canonical triples. Bootstrap keeps the caller's tool names.
	const host = bootstrap ? options.build : rustTriple(options.build);
	const linkerTarget = bootstrap ? target : rustTarget;
	// Let the managed Linux rustc wrapper bind an explicitly selected SDK driver.
	const managedLinker =
		!bootstrap &&
		std.sdk.argObject(options.sdk)?.toolchain != null &&
		std.triple.os(host) === "linux" &&
		std.triple.os(target) === "linux";
	const linker = host === linkerTarget ? "cc" : `${linkerTarget}-cc`;

	// Determine crate name.
	const crateName = crateName_ ?? "main";

	// Find the main.rs or lib.rs file.
	let entrypoint = undefined;
	let inferredCrateType = undefined;
	for await (const [name, _artifact] of source) {
		if (name === "main.rs") {
			entrypoint = name;
			inferredCrateType = "bin";
			break;
		} else if (name === "lib.rs") {
			entrypoint = name;
			inferredCrateType = "lib";
			break;
		}
	}
	if (!entrypoint) {
		throw new Error("Could not find an entrypoint for the crate.");
	}
	const crateType = crateType_ ?? inferredCrateType;
	const outputLocation = crateType === "bin" ? "bin" : "lib";

	// Link an x86_64 GNU/Linux target with the SDK's linker rather than the Rust toolchain's self-contained lld. Stable rustc selects that lld, and accepts the flag that turns it off, only for that target.
	const disablesSelfContainedLld =
		std.triple.arch(target) === "x86_64" &&
		std.triple.os(target) === "linux" &&
		std.triple.environment(target) !== "musl";

	// Set the common rustc flags.
	let flags: tg.Unresolved<Array<tg.Template.Arg>> = [
		tg`--out-dir=${tg.output}/${outputLocation}`,
		`--edition=${edition}`,
		...(managedLinker ? [] : [`-C linker=${linker}`]),
		...(disablesSelfContainedLld ? [`-C linker-features=-lld`] : []),
		`--crate-name=${crateName}`,
		`--crate-type=${crateType}`,
		`--target=${rustTarget}`,
		tg`${source}/${entrypoint}`,
	];

	// Add flags for the dependencies.
	flags = flags.concat(
		await Promise.all(
			(rustDependencies ?? []).map((dep) => flagForDependency(dep, options)),
		),
	);

	// Add any additional rustc flags per the user options.
	if (verbose) {
		flags.push("--verbose");
	}
	if (lto) {
		flags.push(`-C lto=${lto}`);
	}
	if (optimizationLevel) {
		flags.push(`-C opt-level=${optimizationLevel}`);
	}
	if (cfgOptions) {
		flags = flags.concat(cfgOptions.map((c) => `--cfg=${c}`));
	}
	if (rustcFlags) {
		flags = flags.concat(rustcFlags.map((f) => `-C ${f}`));
	}
	const rustcCommand = tg`rustc ${tg.Template.join(" ", ...flags)}`;
	let pre = "";
	if (setRuntimeLibraryPath) {
		const os = std.triple.os(options.build);
		const runtimeLibEnvVar =
			os === "darwin" ? "DYLD_FALLBACK_LIBRARY_PATH" : "LD_LIBRARY_PATH";
		pre = `${pre}\nexport ${runtimeLibEnvVar}=$LIBRARY_PATH`;
	}

	const rust = bootstrap
		? null
		: std.env.arg(rustTools({ ...options, host, target: rustTarget }));
	const result = await std.phases
		.run({
			...std.args.optional("bootstrap", bootstrap),
			...std.args.optional("sandbox", sandbox),
			env: std.env.compose(rust, env ?? null),
			phases: { build: tg`${pre}\n${rustcCommand}` },
		})
		.then(tg.Directory.expect);

	return std.directory.withRun(result, run);
}

/** Produce a --extern flag for the given dependency */
export async function flagForDependency(
	dep: RustDependency,
	options: ToolchainArg &
		std.args.Execution & { env?: std.env.Arg; build?: string } = {},
): Promise<tg.Template.Arg> {
	// Obtain the source for the dependency.
	let source = undefined;
	if (dep.artifact) {
		source = dep.artifact;
	} else if (dep.version) {
		// Obtain from crates.io.
		const checksum = dep.checksum;
		if (!checksum) {
			throw new Error("Dependency must specify a checksum.");
		}
		const url = `https://static.crates.io/crates/${dep.name}/${dep.name}-${dep.version}.crate`;
		// The URL will download a `.crate` file, which is a `tar.gz` archive.
		source = await std.download
			.extractArchive({
				checksum,
				url,
			})
			.then(tg.Directory.expect)
			.then(std.directory.unwrap)
			.then((d) => d.get("src"))
			.then(tg.Directory.expect);
	} else if (dep.git) {
		return tg.unimplemented();
	} else {
		throw new Error(
			"Dependency must specify either artifact, version, or git.",
		);
	}
	tg.assert(source !== undefined);

	// Build the dependency with the same toolchain and execution settings.
	const builtDependency = await build({
		...options,
		crateName: dep.name,
		source,
	});

	// Construct the --extern flag.
	return tg`--extern ${dep.name}=${builtDependency}/lib/lib${dep.name}.rlib`;
}

export async function test() {
	const tests = [];

	tests.push(testBasicExe());
	tests.push(testCrossLinker());
	tests.push(testBasicLib());
	tests.push(testBasicExeModules());
	tests.push(testBasicExeWithLib());
	tests.push(testExeWithCratesIoDependency());
	tests.push(testConditionalCompilation());
	tests.push(testLinkReadline());

	const results = await Promise.all(tests);
	tg.assert(results.every((r) => r === true));

	return true;
}

export async function testBasicExe() {
	const crateName = "native_basic_exe";
	const basicExe = await build({
		crateName,
		source: tests.get(crateName).then(tg.Directory.expect),
	});
	const basicExeOutput = await $`${crateName} | tee ${tg.output}`
		.env(basicExe)
		.then(tg.File.expect);
	const basicExeText = await basicExeOutput.text;
	tg.assert(basicExeText.trim() === "Hello, native world!");

	return true;
}

/** Build for a shorthand target with the SDK and with a caller-supplied cross linker. */
export async function testCrossLinker() {
	const host = std.triple.host();
	const arch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const target = `${arch}-${std.triple.os(host)}`;
	const source = await tests.get("native_basic_exe").then(tg.Directory.expect);
	const output = await build({ proxy: false, source, target });
	const executable = await output.get("bin/main").then(tg.File.expect);
	tg.assert((await std.file.executableTriples(executable))?.includes(target));

	const linker = tg.file(
		`#!/bin/sh
set -e
${rustTriple(target)}-cc "$@"
echo linked > "$TANGRAM_OUTPUT/linked"
`,
		{ executable: true },
	);
	const supplied = await build({
		bootstrap: true,
		env: std.env.arg(
			rustTools({ proxy: false, target }),
			tg.directory({ [`bin/${target}-cc`]: linker }),
		),
		source,
		target,
	});
	await supplied.get("linked").then(tg.File.expect);

	return true;
}

export async function testBasicLib() {
	const crateName = "native_basic_lib";
	const basicLib = await build({
		crateName,
		source: tests.get(crateName).then(tg.Directory.expect),
	});
	const rlib = await basicLib.tryGet(`lib/lib${crateName}.rlib`);
	tg.assert(rlib !== null);

	return true;
}

export async function testBasicExeModules() {
	const crateName = "native_basic_exe_modules";
	const basicExeModules = await build({
		crateName,
		source: tests.get(crateName).then(tg.Directory.expect),
	});
	const basicExeModulesOutput = await $`${crateName} | tee ${tg.output}`
		.env(basicExeModules)
		.then(tg.File.expect);
	const basicExeModulesText = await basicExeModulesOutput.text;
	tg.assert(basicExeModulesText.trim() === "Hello from a module!");

	return true;
}

export async function testBasicExeWithLib() {
	const crateName = "native_basic_exe_with_lib";
	const depName = "native_basic_lib";
	const basicExeWithLib = await build({
		crateName,
		source: tests.get(crateName).then(tg.Directory.expect),
		rustDependencies: [
			{
				name: depName,
				artifact: tests.get(depName).then(tg.Directory.expect),
			},
		],
	});
	const basicExeWithLibOutput = await $`${crateName} | tee ${tg.output}`
		.env(basicExeWithLib)
		.then(tg.File.expect);
	const basicExeWithLibText = await basicExeWithLibOutput.text;
	tg.assert(basicExeWithLibText.trim() === "Hello from a library!");

	return true;
}

export async function testExeWithCratesIoDependency() {
	const crateName = "native_deps_exe";
	const depsExe = await build({
		crateName,
		source: tests.get(crateName).then(tg.Directory.expect),
		rustDependencies: [
			{
				name: "bytes",
				version: "1.7.1",
				checksum:
					"sha256:8318a53db07bb3f8dca91a600466bdb3f2eaadeedfdbcf02e1accbad9271ba50",
			},
		],
	});
	const depsExeOutput = await $`${crateName} | tee ${tg.output}`
		.env(depsExe)
		.then(tg.File.expect);
	const depsExeText = await depsExeOutput.text;
	tg.assert(depsExeText.trim() === 'b"Hello using the bytes crate!"');
	return true;
}

export async function testConditionalCompilation() {
	const crateName = "native_cfg_exe";
	// Test without the optional feature.
	const cfgDisabled = await build({
		crateName: crateName,
		source: tests.get(crateName).then(tg.Directory.expect),
	});
	const cfgDisabledOutput = await $`${crateName} | tee ${tg.output}`
		.env(cfgDisabled)
		.then(tg.File.expect);
	const cfgDisabledText = await cfgDisabledOutput.text;
	tg.assert(cfgDisabledText.trim() === "optional feature disabled");

	// Test with the optional feature.
	const cfgEnabled = await build({
		crateName,
		cfgOptions: ["optional"],
		source: tests.get(crateName).then(tg.Directory.expect),
		verbose: true,
	});
	const cfgEnabledOutput = await $`${crateName} | tee ${tg.output}`
		.env(cfgEnabled)
		.then(tg.File.expect);
	const cfgEnabledText = await cfgEnabledOutput.text;
	tg.assert(cfgEnabledText.trim() === "optional feature enabled");

	return true;
}

import * as ncurses from "ncurses" with { source: "../ncurses.tg.ts" };
import * as readline from "readline" with { source: "../readline.tg.ts" };
export async function testLinkReadline() {
	const crateName = "native_exe_readline";

	// Obtain dependencies. Readline transitively requires ncurses.
	const readlineArtifact = readline.self();
	const ncursesArtifact = ncurses.self();
	const deps = [readlineArtifact, ncursesArtifact];

	// Build the test.
	const exe = await build({
		crateName,
		env: std.env.arg(...deps),
		setRuntimeLibraryPath: true,
		source: tests.get(crateName).then(tg.Directory.expect),
	});
	console.log("exe", exe.id);

	// Readline transitively requires ncurses at runtime.
	const host = std.triple.host();
	const os = std.triple.os(host);
	const runtimeLibVar =
		os === "darwin" ? "DYLD_FALLBACK_LIBRARY_PATH" : "LD_LIBRARY_PATH";
	const exeOutput =
		await $`export ${runtimeLibVar}=$LIBRARY_PATH\n${crateName} | tee ${tg.output}`
			.env(std.env.arg(exe, ...deps))
			.then(tg.File.expect);
	const exeText = await exeOutput.text;
	tg.assert(exeText.trim().includes(readline.metadata.version));

	return true;
}
