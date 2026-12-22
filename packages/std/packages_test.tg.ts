import * as std from "./tangram.ts";
import * as python from "./packages_test.tg.py";

function assertPhase(
	phase: std.phases.Phase | undefined,
	name: string,
): std.phases.Phase {
	tg.assert(phase !== undefined, `${name} phase should exist`);
	return phase;
}

async function readFileText(dir: tg.Directory, path: string): Promise<string> {
	return dir
		.get(path)
		.then(tg.File.expect)
		.then((f) => f.text);
}

function templateText(template: tg.Template): string {
	return template.components
		.map((c) => (typeof c === "string" ? c : ""))
		.join("");
}

// Simulated builder arg type (like go.Arg or autotools.Arg).
export type MockBuilderArg = {
	flags?: Array<string>;
	prefix?: string;
};

// Shared builder (like go.build or autotools.build).
function mockBuilderBuild(arg: MockBuilderArg = {}) {
	const libFiles: Record<string, tg.Unresolved<tg.File>> = {};
	if (arg.flags) libFiles.flags = tg.file(arg.flags.join(","));
	if (arg.prefix) libFiles.prefix = tg.file(arg.prefix);
	return tg.directory({ lib: tg.directory(libFiles) });
}

// PkgA: distinct package that uses the shared builder.
export type PkgAArg = std.args.BasePackageArg & {
	mockBuilder?: MockBuilderArg;
	pkgAOption?: string;
};

export async function pkgABuild(...args: tg.Args<PkgAArg>) {
	const { mockBuilder = {}, pkgAOption } =
		await std.packages.applyArgs<PkgAArg>(...args);
	const base = await mockBuilderBuild(mockBuilder);
	if (pkgAOption) {
		return tg.directory(base, {
			lib: tg.directory({ pkgAOption: tg.file(pkgAOption) }),
		});
	}
	return base;
}

// PkgB: another distinct package that uses the same builder.
export type PkgBArg = std.args.BasePackageArg & {
	mockBuilder?: MockBuilderArg;
	pkgBOption?: string;
};

export async function pkgBBuild(...args: tg.Args<PkgBArg>) {
	const { mockBuilder = {}, pkgBOption } =
		await std.packages.applyArgs<PkgBArg>(...args);
	const base = await mockBuilderBuild(mockBuilder);
	if (pkgBOption) {
		return tg.directory(base, {
			lib: tg.directory({ pkgBOption: tg.file(pkgBOption) }),
		});
	}
	return base;
}

// FullDep: outputs bin/lib/include for kind filtering tests.
export async function fullDepBuild(...args: tg.Args<std.args.BasePackageArg>) {
	const resolved = await std.packages.applyArgs<std.args.BasePackageArg>(
		...args,
	);
	return tg.directory({
		bin: tg.directory({
			tool: tg.file(`host=${resolved.host}\nbuild=${resolved.build}`),
		}),
		lib: tg.directory({ "lib.a": tg.file("library") }),
		include: tg.directory({ "header.h": tg.file("header") }),
	});
}

// Deps: distinct packages with shared builder pattern, plus kind testing.
export function mockDeps() {
	return std.deps({
		pkgA: pkgABuild,
		pkgB: { build: pkgBBuild },
		runtimeDep: fullDepBuild,
		buildtimeDep: { build: fullDepBuild, kind: "buildtime" },
		fullDep: { build: fullDepBuild, kind: "full" },
	});
}

type MockDepsArg = std.args.BasePackageArg & std.deps.Arg<typeof mockDeps>;

// Check that each dependency retains its own argument type.
type AcceptMockDeps<T extends std.deps.Arg<typeof mockDeps>> = T;
// @ts-expect-error The option belongs to pkgB, not pkgA.
type WrongPackageOption = AcceptMockDeps<{
	dependencies: { pkgA: { pkgBOption: string } };
}>;
// @ts-expect-error The package option requires a string.
type WrongOptionType = AcceptMockDeps<{
	dependencies: { pkgB: { pkgBOption: number } };
}>;

// Check that a dependency's command is an opaque handle with no additional fields.
type AssertNever<T extends never> = T;
type OpaqueBuild = AssertNever<
	Exclude<
		keyof Awaited<ReturnType<typeof mockDeps>>["pkgA"]["build"],
		keyof tg.Command
	>
>;

// Check that a resolved build function retains its package-specific argument type. The function is not exported, because the inferred type of a resolved command cannot be serialized.
async function commandDeps() {
	const pkgA = await tg.resolve(pkgABuild);
	return std.deps({
		command: pkgA,
		commandWithMetadata: { build: pkgA, kind: "full" },
	});
}

type CommandDepsArg = std.args.BasePackageArg &
	std.deps.Arg<typeof commandDeps>;
type AcceptCommandDeps<T extends std.deps.Arg<typeof commandDeps>> = T;
type CommandOption = AcceptCommandDeps<{
	dependencies: {
		command: { pkgAOption: string };
		commandWithMetadata: { pkgAOption: string };
	};
}>;
// @ts-expect-error The option belongs to pkgB, not pkgA.
type WrongCommandOption = AcceptCommandDeps<{
	dependencies: { command: { pkgBOption: string } };
}>;
// @ts-expect-error The package option requires a string.
type WrongCommandOptionType = AcceptCommandDeps<{
	dependencies: { commandWithMetadata: { pkgAOption: number } };
}>;

// Check that a dependency retains an argument type that does not satisfy the base argument, which is true of the autotools argument.
async function autotoolsDeps() {
	return std.deps({
		fromCommand: await tg.resolve(std.autotools.build),
		fromFunction: std.autotools.build,
	});
}

type AcceptAutotoolsDeps<T extends std.deps.Arg<typeof autotoolsDeps>> = T;
type AutotoolsOption = AcceptAutotoolsDeps<{
	dependencies: {
		fromCommand: { buildInTree: boolean };
		fromFunction: { buildInTree: boolean };
	};
}>;
// @ts-expect-error The option requires a boolean.
type WrongAutotoolsCommandOption = AcceptAutotoolsDeps<{
	dependencies: { fromCommand: { buildInTree: string } };
}>;
// @ts-expect-error The option requires a boolean.
type WrongAutotoolsFunctionOption = AcceptAutotoolsDeps<{
	dependencies: { fromFunction: { buildInTree: string } };
}>;

async function testCommandInputArguments() {
	const resolved = await std.packages.applyArgs<CommandDepsArg>({
		dependencies: {
			command: { pkgAOption: "from a command" },
			commandWithMetadata: { pkgAOption: "from a spec" },
		},
		host: linux,
	});
	const artifacts = await std.deps.artifacts(commandDeps(), resolved);
	tg.assert(
		artifacts.command !== undefined &&
			artifacts.commandWithMetadata !== undefined,
	);
	tg.assert(
		(await readFileText(artifacts.command, "lib/pkgAOption")) ===
			"from a command",
	);
	tg.assert(
		(await readFileText(artifacts.commandWithMetadata, "lib/pkgAOption")) ===
			"from a spec",
	);
}

export async function unbuiltDependency(): Promise<tg.Directory> {
	throw new Error("the dependency executed while constructing a config");
}

async function testConfigConstruction() {
	const command = await tg.command(unbuiltDependency);
	const when = { cross: false };
	const config = await std.deps({
		fromCommand: command,
		fromFunction: unbuiltDependency,
		withMetadata: { build: command, flag: "with", kind: "full", when },
	});
	tg.assert(tg.Value.is(config), "a config should be a value");
	tg.assert(config.fromFunction.build instanceof tg.Command);
	tg.assert(config.fromFunction.kind === "runtime");
	tg.assert(
		!("flag" in config.fromFunction) && !("when" in config.fromFunction),
		"the unset optional fields should be omitted",
	);
	tg.assert(config.fromCommand.build === command);
	tg.assert(config.withMetadata.build === command);
	tg.assert(config.withMetadata.kind === "full");
	tg.assert(config.withMetadata.flag === "with");
	tg.assert(config.withMetadata.when === when);
}

async function testConfigRoundTrip() {
	const config = await std.deps.resolveConfig(mockDeps);
	tg.assert(config !== undefined);
	tg.assert(config.pkgA?.build instanceof tg.Command);
	const artifacts = await std.deps.artifacts(config, {
		build: linux,
		dependencies: { pkgA: { pkgAOption: "after serialization" }, pkgB: false },
		host: linux,
		subtreeSdk: "none",
	});
	tg.assert(artifacts.pkgA !== undefined && artifacts.pkgB === undefined);
	tg.assert(
		(await readFileText(artifacts.pkgA, "lib/pkgAOption")) ===
			"after serialization",
	);
}

async function testPythonConfig() {
	const config = await python.deps.build();
	const artifacts = await std.deps.artifacts(config, {
		build: linux,
		dependencies: { python: { message: "from Python" } },
		host: linux,
		subtreeSdk: "none",
	});
	tg.assert(artifacts.python !== undefined);
	tg.assert(
		(await readFileText(artifacts.python, "message")) === "from Python",
	);
}

// Deps carrying conditions, for testing which dependencies are included by default.
export function conditionalDeps() {
	return std.deps({
		always: fullDepBuild,
		linuxOnly: { build: fullDepBuild, when: { hostOs: "linux" } },
		nativeOnly: { build: fullDepBuild, when: { not: { cross: true } } },
	});
}

type ConditionalDepsArg = std.args.BasePackageArg &
	std.deps.Arg<typeof conditionalDeps>;

// Deps carrying configure flags, exercising every supported flag shape.
export function flaggedDeps() {
	return std.deps({
		lz4: { build: fullDepBuild, flag: "with" },
		nls: { build: fullDepBuild, flag: "enable" },
		renamed: { build: fullDepBuild, flag: { with: "other-name" } },
		positiveOnly: { build: fullDepBuild, flag: { with: "icu", disabled: [] } },
		literal: {
			build: fullDepBuild,
			flag: { enabled: ["--with-a", "--with-b"], disabled: ["--without-a"] },
		},
		unflagged: fullDepBuild,
		linuxFlag: {
			build: fullDepBuild,
			flag: "with",
			when: { hostOs: "linux" },
		},
	});
}

type FlaggedDepsArg = std.args.BasePackageArg &
	std.deps.Arg<typeof flaggedDeps>;

const darwin = "aarch64-apple-darwin";
const linux = "x86_64-unknown-linux-gnu";

// Parent/leaf for transitive dependency testing.
export function leafDeps() {
	return std.deps({ leaf: pkgABuild });
}

export type ParentArg = std.args.BasePackageArg &
	std.deps.Arg<typeof leafDeps> & { parentOption?: string };

export async function parentBuild(
	...args: tg.Args<ParentArg>
): Promise<tg.Directory> {
	const resolved = await std.packages.applyArgs<ParentArg>(...args);
	const libFiles: Record<string, tg.Unresolved<tg.File>> = {};
	if (resolved.parentOption)
		libFiles.parentOption = tg.file(resolved.parentOption);
	const artifacts = await std.deps.artifacts(leafDeps, resolved);
	const leafDir = artifacts.leaf;
	if (resolved.bootstrap) tg.assert(!leafDir);
	if (leafDir) {
		// Read pkgAOption from leaf (which uses pkgABuild).
		const optionFile = await leafDir.tryGet("lib/pkgAOption");
		if (optionFile) {
			libFiles.leafOption = tg.file(await tg.File.expect(optionFile).text);
		}
	}
	return tg.directory({ lib: tg.directory(libFiles) });
}

export function transitiveDeps() {
	return std.deps({ parent: parentBuild });
}

type TransitiveArg = std.args.BasePackageArg &
	std.deps.Arg<typeof transitiveDeps>;

// Tests

async function testOptionsPassToArtifacts() {
	const resolved = await std.packages.applyArgs<MockDepsArg>(
		{ host: "aarch64-apple-darwin" },
		{
			dependencies: {
				// PkgA: package-specific option + builder options.
				pkgA: {
					pkgAOption: "value-for-A",
					mockBuilder: { flags: ["--enable-a"], prefix: "/opt/a" },
				},
			},
		},
		{
			dependencies: {
				// PkgB: different package, same builder key, different values.
				pkgB: {
					pkgBOption: "value-for-B",
					mockBuilder: { flags: ["--enable-b"], prefix: "/opt/b" },
				},
			},
		},
	);
	const artifacts = await std.deps.artifacts(mockDeps, resolved);

	// PkgA receives its package-specific option and builder options.
	const pkgA = artifacts.pkgA;
	tg.assert(pkgA !== undefined);
	const optionA = await readFileText(pkgA, "lib/pkgAOption");
	tg.assert(optionA === "value-for-A", `pkgA option: ${optionA}`);
	const flagsA = await readFileText(pkgA, "lib/flags");
	tg.assert(flagsA === "--enable-a", `pkgA flags: ${flagsA}`);

	// PkgB receives its own options (same builder key, different values).
	const pkgB = artifacts.pkgB;
	tg.assert(pkgB !== undefined);
	const optionB = await readFileText(pkgB, "lib/pkgBOption");
	tg.assert(optionB === "value-for-B", `pkgB option: ${optionB}`);
	const flagsB = await readFileText(pkgB, "lib/flags");
	tg.assert(flagsB === "--enable-b", `pkgB flags: ${flagsB}`);
	const prefixB = await readFileText(pkgB, "lib/prefix");
	tg.assert(prefixB === "/opt/b", `pkgB prefix: ${prefixB}`);
}

async function testBaseFieldsPreserved() {
	// Verify sdk, env, and source fields on dep args are preserved through applyArgs.
	const overrideSource = await tg.directory({
		"test.txt": tg.file("override"),
	});
	const resolved = await std.packages.applyArgs<MockDepsArg>(
		{ host: "aarch64-apple-darwin" },
		{
			dependencies: {
				pkgA: {
					sdk: { toolchain: "llvm" },
					env: { PKG_VAR: "value" },
					source: overrideSource,
				},
			},
		},
	);

	const pkgAArg = resolved.dependencies?.pkgA;
	tg.assert(
		pkgAArg !== undefined &&
			typeof pkgAArg === "object" &&
			!(pkgAArg instanceof tg.Directory),
	);
	tg.assert(pkgAArg.sdk !== undefined, "sdk preserved");
	tg.assert(pkgAArg.env !== undefined, "env preserved");
	tg.assert(pkgAArg.source !== undefined, "source preserved");
}

/** Record the SDK options that reach the dependency across the command boundary. */
export async function sdkOptions(arg: std.args.BasePackageArg) {
	return tg.directory({ "lib/options": tg.file(JSON.stringify(arg.sdk)) });
}

export async function sdkParent(...args: tg.Args<std.args.BasePackageArg>) {
	const ctx = await std.packages.applyArgs<std.args.BasePackageArg>(...args);
	const { leaf } = await std.deps.artifacts(
		std.deps({ leaf: sdkOptions }),
		ctx,
	);
	tg.assert(leaf);
	return leaf;
}

export async function testSdkInheritance() {
	const config = await std.deps({ lib: sdkOptions });
	const inherited = { proxyStrip: false, toolchain: "llvm" } as const;
	const options = async (...args: tg.Args<std.args.BasePackageArg>) => {
		const ctx = await std.packages.applyArgs<std.args.BasePackageArg>(
			{ subtreeSdk: inherited },
			...args,
		);
		const { lib } = await std.deps.artifacts(config, ctx);
		tg.assert(lib);
		return JSON.parse(
			await readFileText(lib, "lib/options"),
		) as std.sdk.Arg | null;
	};

	for (const arg of [
		{},
		{ dependencies: { lib: true } },
		{ dependencies: { lib: {} } },
	]) {
		const sdk = std.sdk.argObject(await options(arg));
		tg.assert(sdk?.toolchain === "llvm" && sdk.proxyStrip === false);
		tg.assert(
			sdk.host === undefined &&
				sdk.target === undefined &&
				sdk.proxyLinker === undefined,
		);
	}

	// Merge several layers without letting a platform default overwrite an inherited choice.
	const partial = std.sdk.argObject(
		await options(
			{
				subtreeSdk: { proxyInstallNameTool: false },
				dependencies: { lib: { sdk: { proxyLinker: false } } },
			},
			{ dependencies: { lib: { sdk: { embedWrapper: false } } } },
		),
	);
	tg.assert(partial?.toolchain === "llvm" && partial.proxyStrip === false);
	tg.assert(
		partial.proxyInstallNameTool === false && partial.proxyLinker === false,
	);
	tg.assert(
		partial.embedWrapper === false &&
			partial.host === undefined &&
			partial.target === undefined,
	);

	// Inherit the subtree options at each level and merge repeated arguments for the leaf.
	const ctx = await std.packages.applyArgs<std.args.BasePackageArg>(
		{ subtreeSdk: inherited },
		{
			dependencies: {
				parent: {
					sdk: { toolchain: "gnu" },
					subtreeSdk: { embedWrapper: false },
					dependencies: { leaf: { sdk: { proxyLinker: false } } },
				},
			},
		},
		{
			dependencies: {
				parent: { dependencies: { leaf: { sdk: { proxyStrip: true } } } },
			},
		},
	);
	const { parent } = await std.deps.artifacts(
		std.deps({ parent: sdkParent }),
		ctx,
	);
	tg.assert(parent);
	const leaf = JSON.parse(
		await readFileText(parent, "lib/options"),
	) as std.sdk.ArgObject;
	tg.assert(leaf.toolchain === "llvm" && leaf.embedWrapper === false);
	tg.assert(leaf.proxyLinker === false && leaf.proxyStrip === true);

	// Preserve the distinction between clearing an override and disabling the SDK.
	tg.assert((await options({ dependencies: { lib: { sdk: null } } })) === null);
	tg.assert(
		(await options({ dependencies: { lib: { sdk: "none" } } })) === "none",
	);
	tg.assert(
		(await options({ subtreeSdk: "none", dependencies: { lib: true } })) ===
			"none",
	);
	const enabled = await options({
		subtreeSdk: "none",
		dependencies: { lib: { sdk: {} } },
	});
	tg.assert(
		typeof enabled === "object" &&
			enabled !== null &&
			Object.keys(enabled).length === 0,
	);

	return true;
}

async function testTransitiveDependencyArgs() {
	const resolved = await std.packages.applyArgs<TransitiveArg>(
		{ host: "aarch64-apple-darwin" },
		{
			dependencies: {
				parent: {
					parentOption: "parent-value",
					dependencies: { leaf: { pkgAOption: "transitive-leaf-value" } },
				},
			},
		},
	);
	const artifacts = await std.deps.artifacts(transitiveDeps, resolved);
	const parentDir = artifacts.parent;
	tg.assert(parentDir !== undefined);

	const parentOption = await readFileText(parentDir, "lib/parentOption");
	tg.assert(parentOption === "parent-value", `parentOption: ${parentOption}`);

	const leafOption = await readFileText(parentDir, "lib/leafOption");
	tg.assert(
		leafOption === "transitive-leaf-value",
		`leafOption: ${leafOption}`,
	);
}

/** Exercise discovery without building either of the toolchains. */
export async function testToolchainQueries() {
	const native = std.bootstrap.toolchainTriple();
	const host = std.sdk.canonicalTriple(native);
	const arch = std.triple.arch(host) === "aarch64" ? "x86_64" : "aarch64";
	const short = `${arch}-linux`;
	const target = std.sdk.canonicalTriple(short);
	const driver = await tg.file(`#!/bin/sh\necho ${native}\n`, {
		executable: true,
	});
	const tools = (prefix: string, names: Array<string>) =>
		Object.fromEntries(names.map((name) => [prefix + name, driver]));
	const utils = ["ar", "nm", "ranlib", "strip"];
	const clang = await tg.directory({
		bin: tools("", ["cc", "clang", "clang++", "ld", "ld.lld", ...utils]),
	});
	const loader = std.sdkModule.gnu.gcc.interpreterName(target);
	const sysroot = await tg.directory({ [`lib/${loader}`]: driver });
	const targetDir =
		std.triple.os(host) === "darwin"
			? await tg.directory({ sysroot })
			: sysroot;
	const gcc = await tg.directory({
		bin: {
			...tools(`${target}-`, ["cc", "gcc", "g++", "ld", ...utils]),
			[`${short}-cc`]: driver,
			"unrelated-cc": driver,
		},
		[target]: tg.symlink(
			tg`${tg.directory({ [target]: targetDir })}/${target}`,
		),
	});

	const nativeEnv = await std.env.compose(clang);
	const nativeTargets = await std.sdk.supportedTargets(nativeEnv);
	tg.assert(nativeTargets.length === 1 && nativeTargets[0] === host);
	tg.assert(!(await std.sdk.supportsTarget({ env: nativeEnv, host, target })));

	// A cross SDK can retain unprefixed Clang binaries for its own drivers.
	const crossOnly = await std.env.compose(
		tg.directory(gcc, {
			bin: tools("", ["clang", "clang++", "ld", "ld.lld", ...utils]),
		}),
	);
	tg.assert(!(await std.sdk.providesToolchain({ env: crossOnly, host })));
	tg.assert(!(await std.sdk.supportsTarget({ env: crossOnly, host })));

	for (const env of [
		await std.env.compose(clang, gcc),
		await std.env.compose(gcc, clang),
	]) {
		const targets = await std.sdk.supportedTargets(env);
		tg.assert(
			targets.length === 2 &&
				targets.includes(host) &&
				targets.includes(target),
		);
		tg.assert(await std.sdk.providesToolchain({ env, host }));
		for (const spelling of [short, target]) {
			const query = { env, host, target: spelling };
			tg.assert(await std.sdk.providesToolchain(query));
			tg.assert(await std.sdk.supportsTarget(query));
			const result = await std.sdk.toolchainComponents(query);
			tg.assert(result.flavor === "gnu" && result.target === target);
			tg.assert(result.ldso?.id === driver.id);
		}
	}

	return true;
}

async function testKindSubdirectoryFiltering() {
	const resolved = await std.packages.applyArgs<MockDepsArg>({
		build: "x86_64-unknown-linux-gnu",
		host: "aarch64-unknown-linux-gnu",
	});
	const artifacts = await std.deps.artifacts(mockDeps, resolved);

	// Runtime keeps lib and include, not bin.
	const runtime = artifacts.runtimeDep;
	tg.assert(runtime !== undefined);
	tg.assert((await runtime.tryGet("lib")) !== null, "runtime has lib");
	tg.assert((await runtime.tryGet("include")) !== null, "runtime has include");
	tg.assert((await runtime.tryGet("bin")) === null, "runtime no bin");

	// Buildtime keeps only bin.
	const buildtime = artifacts.buildtimeDep;
	tg.assert(buildtime !== undefined);
	tg.assert((await buildtime.tryGet("bin")) !== null, "buildtime has bin");
	tg.assert((await buildtime.tryGet("lib")) === null, "buildtime no lib");
	tg.assert(
		(await buildtime.tryGet("include")) === null,
		"buildtime no include",
	);

	// Full keeps everything.
	const full = artifacts.fullDep;
	tg.assert(full !== undefined);
	tg.assert((await full.tryGet("bin")) !== null, "full has bin");
	tg.assert((await full.tryGet("lib")) !== null, "full has lib");
	tg.assert((await full.tryGet("include")) !== null, "full has include");
}

async function testBuildtimeKindSetsBuildAsHost() {
	const resolved = await std.packages.applyArgs<MockDepsArg>({
		build: "x86_64-unknown-linux-gnu",
		host: "aarch64-unknown-linux-gnu",
	});
	const artifacts = await std.deps.artifacts(mockDeps, resolved);

	const buildtime = artifacts.buildtimeDep;
	tg.assert(buildtime !== undefined);
	const toolContent = await readFileText(buildtime, "bin/tool");
	tg.assert(
		toolContent.includes("host=x86_64-unknown-linux-gnu"),
		`buildtime should have host=build: ${toolContent}`,
	);

	const full = artifacts.fullDep;
	tg.assert(full !== undefined);
	const fullContent = await readFileText(full, "bin/tool");
	tg.assert(
		fullContent.includes("host=aarch64-unknown-linux-gnu"),
		`full keeps original host: ${fullContent}`,
	);
}

export async function testDepsEnv() {
	const resolved = await std.packages.applyArgs<MockDepsArg>({
		host: "x86_64-unknown-linux-gnu",
		dependencies: { pkgA: { pkgAOption: "test-env" } },
	});
	const env = await std.deps.env(mockDeps, resolved);
	tg.assert(await std.env.providesUtils(env));
	const deps = await std.deps.env(mockDeps, resolved, { utils: false });
	tg.assert(!(await std.env.providesUtils(deps)));
	tg.assert(await std.env.tryWhich({ env: deps, name: "tool" }));
}

async function testBooleanFlags() {
	// false disables dependency.
	const resolved1 = await std.packages.applyArgs<MockDepsArg>({
		host: "x86_64-unknown-linux-gnu",
		dependencies: { runtimeDep: false },
	});
	const artifacts1 = await std.deps.artifacts(mockDeps, resolved1);
	tg.assert(artifacts1.runtimeDep === undefined, "false disables dep");
	tg.assert(artifacts1.buildtimeDep !== undefined, "other deps still build");

	// true uses defaults.
	const resolved2 = await std.packages.applyArgs<MockDepsArg>({
		host: "x86_64-unknown-linux-gnu",
		dependencies: { runtimeDep: true },
	});
	const artifacts2 = await std.deps.artifacts(mockDeps, resolved2);
	tg.assert(artifacts2.runtimeDep !== undefined, "true builds with defaults");

	// true then false: later false overrides earlier true.
	const resolved3 = await std.packages.applyArgs<MockDepsArg>(
		{ host: "x86_64-unknown-linux-gnu", dependencies: { runtimeDep: true } },
		{ dependencies: { runtimeDep: false } },
	);
	tg.assert(
		resolved3.dependencies?.runtimeDep === false,
		"later false overrides true",
	);
}

async function testConditionEvaluation() {
	const native = { build: linux, host: linux };
	const cross = { build: linux, host: darwin };

	// Operating system and architecture, in both the single and the set form.
	tg.assert(std.deps.evaluateCondition({ hostOs: "linux" }, native), "hostOs");
	tg.assert(
		!std.deps.evaluateCondition({ hostOs: "darwin" }, native),
		"hostOs negative",
	);
	tg.assert(
		std.deps.evaluateCondition({ hostOs: ["darwin", "linux"] }, native),
		"hostOs set",
	);
	tg.assert(
		std.deps.evaluateCondition({ hostArch: "aarch64" }, cross),
		"hostArch",
	);
	tg.assert(
		std.deps.evaluateCondition({ buildOs: "linux" }, cross),
		"buildOs reads build, not host",
	);
	tg.assert(
		std.deps.evaluateCondition({ buildArch: "x86_64" }, cross),
		"buildArch",
	);

	// Cross compilation.
	tg.assert(std.deps.evaluateCondition({ cross: true }, cross), "cross true");
	tg.assert(
		std.deps.evaluateCondition({ cross: false }, native),
		"cross false when build matches host",
	);

	// Combinators.
	tg.assert(
		std.deps.evaluateCondition({ not: { hostOs: "darwin" } }, native),
		"not",
	);
	tg.assert(
		std.deps.evaluateCondition(
			{ all: [{ hostOs: "linux" }, { cross: false }] },
			native,
		),
		"all",
	);
	tg.assert(
		!std.deps.evaluateCondition(
			{ all: [{ hostOs: "linux" }, { cross: true }] },
			native,
		),
		"all requires every condition",
	);
	tg.assert(
		std.deps.evaluateCondition(
			{ any: [{ hostOs: "darwin" }, { hostOs: "linux" }] },
			native,
		),
		"any",
	);
}

async function testWhenExcludesDependency() {
	// The condition excludes the dependency on a host it does not name.
	const onDarwin = await std.packages.applyArgs<ConditionalDepsArg>({
		host: darwin,
	});
	const darwinArtifacts = await std.deps.artifacts(conditionalDeps, onDarwin);
	tg.assert(
		darwinArtifacts.linuxOnly === undefined,
		"a linux only dependency should not build for a darwin host",
	);
	tg.assert(
		darwinArtifacts.always !== undefined,
		"a dependency without a condition should still build",
	);

	// The condition includes the dependency on a host it does name.
	const onLinux = await std.packages.applyArgs<ConditionalDepsArg>({
		host: linux,
	});
	const linuxArtifacts = await std.deps.artifacts(conditionalDeps, onLinux);
	tg.assert(
		linuxArtifacts.linuxOnly !== undefined,
		"a linux only dependency should build for a linux host",
	);
}

async function testCrossCondition() {
	const native = await std.packages.applyArgs<ConditionalDepsArg>({
		build: linux,
		host: linux,
	});
	const nativeArtifacts = await std.deps.artifacts(conditionalDeps, native);
	tg.assert(
		nativeArtifacts.nativeOnly !== undefined,
		"a native only dependency should build when the build matches the host",
	);

	const cross = await std.packages.applyArgs<ConditionalDepsArg>({
		build: linux,
		host: darwin,
	});
	const crossArtifacts = await std.deps.artifacts(conditionalDeps, cross);
	tg.assert(
		crossArtifacts.nativeOnly === undefined,
		"a native only dependency should not build for a cross build",
	);
}

async function testExplicitArgOverridesWhen() {
	// An explicit `true` includes a dependency its condition would exclude.
	const forced = await std.packages.applyArgs<ConditionalDepsArg>({
		host: darwin,
		dependencies: { linuxOnly: true },
	});
	const forcedArtifacts = await std.deps.artifacts(conditionalDeps, forced);
	tg.assert(
		forcedArtifacts.linuxOnly !== undefined,
		"an explicit true should override the condition",
	);

	// An argument object also counts as an explicit request.
	const withOptions = await std.packages.applyArgs<ConditionalDepsArg>({
		host: darwin,
		dependencies: { linuxOnly: {} },
	});
	const withOptionsArtifacts = await std.deps.artifacts(
		conditionalDeps,
		withOptions,
	);
	tg.assert(
		withOptionsArtifacts.linuxOnly !== undefined,
		"an explicit argument object should override the condition",
	);

	// An explicit `false` excludes a dependency its condition would include.
	const disabled = await std.packages.applyArgs<ConditionalDepsArg>({
		host: linux,
		dependencies: { linuxOnly: false },
	});
	const disabledArtifacts = await std.deps.artifacts(conditionalDeps, disabled);
	tg.assert(
		disabledArtifacts.linuxOnly === undefined,
		"an explicit false should override the condition",
	);
}

async function testEnabledPredicate() {
	const onDarwin = await std.packages.applyArgs<ConditionalDepsArg>({
		host: darwin,
	});
	tg.assert(
		!(await std.deps.enabled(conditionalDeps, onDarwin, "linuxOnly")),
		"the condition should exclude the dependency",
	);
	tg.assert(
		await std.deps.enabled(conditionalDeps, onDarwin, "always"),
		"a dependency without a condition should be enabled",
	);

	const forced = await std.packages.applyArgs<ConditionalDepsArg>({
		host: darwin,
		dependencies: { linuxOnly: true },
	});
	tg.assert(
		await std.deps.enabled(conditionalDeps, forced, "linuxOnly"),
		"an explicit true should enable the dependency",
	);
}

async function testConfigureArgsShorthands() {
	const enabled = await std.packages.applyArgs<FlaggedDepsArg>({
		host: linux,
	});
	const args = await std.deps.configureArgs(flaggedDeps, enabled);
	tg.assert(args.includes("--with-lz4"), `expected --with-lz4 in ${args}`);
	tg.assert(args.includes("--enable-nls"), `expected --enable-nls in ${args}`);

	const disabled = await std.packages.applyArgs<FlaggedDepsArg>({
		host: linux,
		dependencies: { lz4: false, nls: false },
	});
	const disabledArgs = await std.deps.configureArgs(flaggedDeps, disabled);
	tg.assert(
		disabledArgs.includes("--without-lz4"),
		`expected --without-lz4 in ${disabledArgs}`,
	);
	tg.assert(
		disabledArgs.includes("--disable-nls"),
		`expected --disable-nls in ${disabledArgs}`,
	);
}

async function testConfigureArgsExplicitForms() {
	const enabled = await std.packages.applyArgs<FlaggedDepsArg>({
		host: linux,
	});
	const args = await std.deps.configureArgs(flaggedDeps, enabled);

	// An explicit name replaces the dependency key.
	tg.assert(
		args.includes("--with-other-name") && !args.includes("--with-renamed"),
		`expected the explicit name in ${args}`,
	);

	// A literal list is emitted verbatim.
	tg.assert(
		args.includes("--with-a") && args.includes("--with-b"),
		`expected the literal enabled list in ${args}`,
	);

	// A dependency without a flag contributes nothing.
	tg.assert(
		!args.some((a) => a.includes("unflagged")),
		`an unflagged dependency should contribute nothing, got ${args}`,
	);

	const disabled = await std.packages.applyArgs<FlaggedDepsArg>({
		host: linux,
		dependencies: { positiveOnly: false, literal: false },
	});
	const disabledArgs = await std.deps.configureArgs(flaggedDeps, disabled);

	// An empty disabled list suppresses the negative form.
	tg.assert(
		!disabledArgs.includes("--without-icu"),
		`an empty disabled list should suppress the negative form, got ${disabledArgs}`,
	);
	tg.assert(
		disabledArgs.includes("--without-a"),
		`expected the literal disabled list in ${disabledArgs}`,
	);
}

async function testConfigureArgsRespectWhen() {
	// A dependency excluded by its condition emits its negative form.
	const onDarwin = await std.packages.applyArgs<FlaggedDepsArg>({
		host: darwin,
	});
	const args = await std.deps.configureArgs(flaggedDeps, onDarwin);
	tg.assert(
		args.includes("--without-linuxFlag"),
		`a condition should drive the flag, got ${args}`,
	);

	// An explicit request flips it back.
	const forced = await std.packages.applyArgs<FlaggedDepsArg>({
		host: darwin,
		dependencies: { linuxFlag: true },
	});
	const forcedArgs = await std.deps.configureArgs(flaggedDeps, forced);
	tg.assert(
		forcedArgs.includes("--with-linuxFlag"),
		`an explicit request should flip the flag, got ${forcedArgs}`,
	);
}

async function testConfigureArgsIgnoreUndeclaredFlags() {
	// This is the blast radius guarantee for the packages that have not opted in.
	const resolved = await std.packages.applyArgs<MockDepsArg>({ host: linux });
	const args = await std.deps.configureArgs(mockDeps, resolved);
	tg.assert(
		args.length === 0,
		`a config without flags should contribute no arguments, got ${args}`,
	);
}

async function testDepsContextNormalizesNulls() {
	const ctx = std.deps.context({
		build: linux,
		dependencies: null,
		env: null,
		host: linux,
		sdk: null,
		subtreeEnv: null,
		subtreeSdk: null,
	});
	tg.assert(
		ctx.build === linux && ctx.host === linux,
		"build and host are set",
	);
	tg.assert(!("sdk" in ctx), "a null sdk is dropped");
	tg.assert(!("env" in ctx), "a null env is dropped");
	tg.assert(!("dependencies" in ctx), "null dependencies are dropped");
	tg.assert(!("subtreeEnv" in ctx), "a null subtreeEnv is dropped");
	tg.assert(!("subtreeSdk" in ctx), "a null subtreeSdk is dropped");

	// A resolved builder argument may be passed directly.
	const artifacts = await std.deps.artifacts(mockDeps, {
		build: linux,
		dependencies: null,
		env: null,
		host: linux,
		sdk: null,
		subtreeEnv: null,
		subtreeSdk: null,
	});
	tg.assert(
		artifacts.pkgA !== undefined,
		"a resolved argument should be accepted as a context",
	);
}

async function testDependencySourceOverride() {
	// A caller may supply their own source for a dependency.
	const source = await tg.directory({
		"marker.txt": tg.file("caller supplied"),
	});
	const resolved = await std.packages.applyArgs<MockDepsArg>({
		host: linux,
		dependencies: { pkgA: { source } },
	});
	const pkgAArg = resolved.dependencies?.pkgA;
	tg.assert(
		pkgAArg !== undefined &&
			typeof pkgAArg === "object" &&
			!(pkgAArg instanceof tg.Directory),
	);
	const resolvedSource = pkgAArg.source;
	tg.assert(
		resolvedSource instanceof tg.Directory,
		"the source should survive as a directory",
	);
	const marker = await resolvedSource.tryGet("marker.txt");
	tg.assert(marker !== null, "the caller's source should be the one carried");
}

async function testDependencyArtifactOverride() {
	// A caller may substitute a prebuilt artifact for a dependency's build.
	const prebuilt = await tg.directory({
		bin: tg.directory({ tool: tg.file("prebuilt") }),
		lib: tg.directory({ "lib.a": tg.file("prebuilt") }),
	});
	const resolved = await std.packages.applyArgs<MockDepsArg>({
		host: linux,
		dependencies: { fullDep: prebuilt },
	});
	const artifacts = await std.deps.artifacts(mockDeps, resolved);
	const fullDep = artifacts.fullDep;
	tg.assert(fullDep !== undefined, "the injected artifact should be used");
	const tool = await fullDep
		.get("bin/tool")
		.then(tg.File.expect)
		.then((f) => f.text);
	tg.assert(
		tool === "prebuilt",
		`the injected artifact should not be rebuilt, got ${tool}`,
	);
}

async function testDependencyArtifactOverrideFiltersByKind() {
	// The kind still selects the subdirectories, so an injected artifact contributes the same shape as a built one.
	const prebuilt = await tg.directory({
		bin: tg.directory({ tool: tg.file("prebuilt") }),
		lib: tg.directory({ "lib.a": tg.file("prebuilt") }),
	});
	const resolved = await std.packages.applyArgs<MockDepsArg>({
		host: linux,
		dependencies: { buildtimeDep: prebuilt },
	});
	const artifacts = await std.deps.artifacts(mockDeps, resolved);
	const buildtimeDep = artifacts.buildtimeDep;
	tg.assert(buildtimeDep !== undefined, "the injected artifact should be used");
	tg.assert(
		(await buildtimeDep.tryGet("bin")) !== null,
		"a buildtime dependency keeps bin",
	);
	tg.assert(
		(await buildtimeDep.tryGet("lib")) === null,
		"a buildtime dependency drops lib",
	);
}

async function testMergeOrder() {
	const resolved = await std.packages.applyArgs<MockDepsArg>(
		{ dependencies: { pkgA: { pkgAOption: "first" } } },
		{ dependencies: { pkgA: { pkgAOption: "second" } } },
	);
	const pkgAArg = resolved.dependencies?.pkgA;
	tg.assert(pkgAArg !== undefined && typeof pkgAArg === "object");
	tg.assert(
		(pkgAArg as PkgAArg).pkgAOption === "second",
		"later overrides earlier",
	);

	// Multiple different deps across variadic args merge together.
	const resolved2 = await std.packages.applyArgs<MockDepsArg>(
		{
			host: "x86_64-unknown-linux-gnu",
			dependencies: { pkgA: { pkgAOption: "A" } },
		},
		{ dependencies: { pkgB: { pkgBOption: "B" } } },
	);
	const pkgA2 = resolved2.dependencies?.pkgA;
	const pkgB2 = resolved2.dependencies?.pkgB;
	tg.assert(pkgA2 !== undefined && typeof pkgA2 !== "boolean", "pkgA present");
	tg.assert(pkgB2 !== undefined && typeof pkgB2 !== "boolean", "pkgB present");
	tg.assert((pkgA2 as PkgAArg).pkgAOption === "A", "pkgA option preserved");
	tg.assert((pkgB2 as PkgBArg).pkgBOption === "B", "pkgB option preserved");

	// Arg without dependencies field is handled correctly.
	const resolved3 = await std.packages.applyArgs<MockDepsArg>(
		{ host: "x86_64-unknown-linux-gnu" },
		{ dependencies: { pkgA: { pkgAOption: "after-missing" } } },
	);
	const pkgA3 = resolved3.dependencies?.pkgA;
	tg.assert(pkgA3 !== undefined && typeof pkgA3 !== "boolean");
	tg.assert(
		(pkgA3 as PkgAArg).pkgAOption === "after-missing",
		"missing dependencies handled, later arg applied",
	);
}

async function testBuildDefaultsToHost() {
	const resolved = await std.packages.applyArgs<std.args.BasePackageArg>({
		host: "aarch64-apple-darwin",
	});
	tg.assert(
		resolved.build === "aarch64-apple-darwin",
		"build defaults to host",
	);

	const resolved2 = await std.packages.applyArgs<std.args.BasePackageArg>({});
	tg.assert(resolved2.build === resolved2.host, "both match when unspecified");
}

// Phase tests

async function testTopLevelPhases() {
	const resolved = await std.packages.applyArgs<std.args.BasePackageArg>(
		{ host: "x86_64-unknown-linux-gnu" },
		{ phases: { configure: { pre: tg`echo "pre-configure"` } } },
	);
	const phases = resolved.phases as std.phases.Phases;
	const configure = assertPhase(phases.configure, "configure");
	tg.assert(configure.pre !== undefined, "pre hook preserved");
}

async function testScriptBody() {
	const resolved = await std.packages.applyArgs<std.args.BasePackageArg>({
		phases: { build: tg`make -f Makefile.custom` },
	});
	const phases = resolved.phases as std.phases.Phases;
	const build = assertPhase(phases.build, "build");
	tg.assert(std.phases.isScriptBody(build.body), "body is script");
}

async function testCommandBody() {
	const resolved = await std.packages.applyArgs<std.args.BasePackageArg>(
		{
			phases: {
				configure: { command: "./configure", args: ["--prefix=/usr"] },
			},
		},
		{ phases: { configure: { args: ["--enable-shared"] } } },
	);
	const phases = resolved.phases as std.phases.Phases;
	const configure = assertPhase(phases.configure, "configure");
	tg.assert(std.phases.isCommandBody(configure.body), "body is command");
	const body = configure.body as std.phases.CommandBody;
	tg.assert(body.args?.length === 2, `args merged: ${body.args?.length}`);
}

async function testMutations() {
	// Suffix
	const resolved1 = await std.packages.applyArgs<std.args.BasePackageArg>(
		{ phases: { build: tg`make` } },
		{ phases: { build: tg.Mutation.suffix(tg` && echo done`) } },
	);
	const build1 = assertPhase(
		(resolved1.phases as std.phases.Phases).build,
		"suffix",
	);
	const text1 = templateText(build1.body as tg.Template);
	tg.assert(text1.includes("make") && text1.includes("done"), "suffix works");

	// Prefix
	const resolved2 = await std.packages.applyArgs<std.args.BasePackageArg>(
		{ phases: { install: tg`make install` } },
		{ phases: { install: tg.Mutation.prefix(tg`echo start && `) } },
	);
	const install = assertPhase(
		(resolved2.phases as std.phases.Phases).install,
		"prefix",
	);
	const text2 = templateText(install.body as tg.Template);
	tg.assert(
		text2.includes("start") && text2.includes("make install"),
		"prefix works",
	);

	// Unset
	const resolved3 = await std.packages.applyArgs<std.args.BasePackageArg>(
		{ phases: { configure: tg`./configure`, check: tg`make check` } },
		{ phases: { check: tg.Mutation.unset() } },
	);
	const phases3 = resolved3.phases as std.phases.Phases;
	tg.assert(phases3.configure !== undefined, "configure exists");
	tg.assert(phases3.check === undefined, "check unset");
}

async function testPhaseHooks() {
	const resolved = await std.packages.applyArgs<std.args.BasePackageArg>({
		phases: {
			configure: {
				body: { command: "./configure", args: ["--prefix=/usr"] },
				pre: tg`echo before`,
				post: tg`echo after`,
			},
		},
	});
	const configure = assertPhase(
		(resolved.phases as std.phases.Phases).configure,
		"hooks",
	);
	tg.assert(configure.pre !== undefined, "pre exists");
	tg.assert(configure.post !== undefined, "post exists");
	tg.assert(std.phases.isCommandBody(configure.body), "body is command");
}

async function testPhaseMerge() {
	// Args-only phase preserves command from defaults.
	const argsOnly: std.phases.PhasesArg = {
		configure: { args: ["--with-shared"] },
	};
	const defaults: std.phases.PhasesArg = {
		configure: { command: "./configure", args: ["--prefix=/usr"] },
	};
	const merged = await std.phases.arg(defaults, await std.phases.arg(argsOnly));
	const configure = assertPhase(merged.configure, "merge");
	const body = configure.body as std.phases.CommandBody;
	tg.assert(templateText(body.command) === "./configure", "command preserved");
	tg.assert(body.args?.length === 2, "args merged");

	// Unset propagates.
	const userPhases: std.phases.PhasesArg = {
		configure: tg.Mutation.unset(),
		build: await tg`make`,
	};
	const final = await std.phases.arg(defaults, userPhases);
	tg.assert(final.configure === undefined, "unset propagates");
	tg.assert(final.build !== undefined, "build exists");

	// Three-way merge preserves pre hooks.
	const specPhases: std.phases.PhasesArg = {
		configure: { args: ["--with-cxx-shared"] },
	};
	const topLevelPhases: std.phases.PhasesArg = {
		configure: { pre: await tg`echo "pre-configure"` },
	};
	const builderDefaults: std.phases.PhasesArg = {
		configure: { command: "./configure", args: ["--host=aarch64"] },
	};
	const preMerged = await std.phases.arg(specPhases, topLevelPhases);
	const threeWay = await std.phases.arg(builderDefaults, preMerged);
	const threeWayConfigure = assertPhase(threeWay.configure, "three-way");
	tg.assert(threeWayConfigure.pre !== undefined, "pre hook preserved");
	const threeWayBody = threeWayConfigure.body as std.phases.CommandBody;
	tg.assert(
		templateText(threeWayBody.command) === "./configure",
		"command preserved in three-way",
	);
}

export async function test() {
	await Promise.all([
		testConfigConstruction(),
		testConfigRoundTrip(),
		testPythonConfig(),
		testCommandInputArguments(),
		testOptionsPassToArtifacts(),
		testBaseFieldsPreserved(),
		testTransitiveDependencyArgs(),
		testKindSubdirectoryFiltering(),
		testBuildtimeKindSetsBuildAsHost(),
		testBooleanFlags(),
		testConditionEvaluation(),
		testWhenExcludesDependency(),
		testCrossCondition(),
		testExplicitArgOverridesWhen(),
		testEnabledPredicate(),
		testConfigureArgsShorthands(),
		testConfigureArgsExplicitForms(),
		testConfigureArgsRespectWhen(),
		testConfigureArgsIgnoreUndeclaredFlags(),
		testDepsContextNormalizesNulls(),
		testDependencySourceOverride(),
		testBootstrapDependencies(),
		testDependencyArtifactOverride(),
		testDependencyArtifactOverrideFiltersByKind(),
		testMergeOrder(),
		testBuildDefaultsToHost(),
		testTopLevelPhases(),
		testScriptBody(),
		testCommandBody(),
		testMutations(),
		testPhaseHooks(),
		testPhaseMerge(),
	]);
	return true;
}

export async function suppliedToolBuild(
	...args: tg.Args<std.args.BasePackageArg>
) {
	const arg = await std.packages.applyArgs<std.args.BasePackageArg>(...args);
	tg.assert(arg.bootstrap);
	return std.phases
		.run({
			bootstrap: arg.bootstrap,
			...std.args.optional("sandbox", arg.sandbox),
			...std.args.optional("env", arg.env),
			phases: {
				build: tg`mkdir -p ${tg.output}/lib
			test -z "\${PARENT_ONLY:-}"
			provided-tool > ${tg.output}/lib/result`,
			},
		})
		.then(tg.Directory.expect);
}

export async function testBootstrapDependencies() {
	const host = std.triple.host();
	const context = { host, build: host, bootstrap: true };
	const config = await mockDeps();
	const tools = await tg.directory({
		"bin/provided-tool": tg.file('#!/bin/sh\necho "$SHARED $CHILD"\n', {
			executable: true,
		}),
	});
	const env = await std.deps.env(mockDeps, {
		...context,
		dependencies: { buildtimeDep: tools },
		env: { PARENT_ONLY: "private" },
	});
	tg.assert(await std.env.tryWhich({ env, name: "provided-tool" }));
	const parent = await std.env.getKey({ env, key: "PARENT_ONLY" });
	tg.assert(templateText(parent) === "private");
	tg.assert(!(await std.env.providesUtils(env)));

	const child = await std.deps.artifacts(
		std.deps({ child: suppliedToolBuild }),
		{
			...context,
			env: { PARENT_ONLY: "private" },
			subtreeEnv: std.env.compose(std.bootstrap.utils(host), tools, {
				SHARED: "shared",
				CHILD: "default",
			}),
			dependencies: { child: { env: { CHILD: "override" } } },
		},
	);
	tg.assert(child.child);
	tg.assert(
		(await readFileText(child.child, "lib/result")) === "shared override\n",
	);
	const defaults = await std.deps.artifacts(config, context);
	const explicit = await std.deps.artifacts(transitiveDeps, {
		...context,
		dependencies: { parent: true },
	});
	tg.assert(explicit.parent);
	tg.assert(std.deps.enabledMap(config, context).pkgA && !defaults.pkgA);
	const supplied = await tg.directory({ lib: { marker: tg.file("provided") } });
	for (const bootstrap of [true, false]) {
		const args = await std.packages.applyArgs<MockDepsArg>(
			{ bootstrap, dependencies: { pkgA: { pkgAOption: "old" } } },
			{ dependencies: { pkgA: "host", pkgB: false } },
		);
		const enabled = std.deps.enabledMap(config, std.deps.context(args));
		tg.assert(enabled.pkgA && !enabled.pkgB);
		tg.assert(!(await std.deps.artifacts(config, args)).pkgA);
		for (const pkgA of [true, supplied, { pkgAOption: "new" }] as const) {
			const overrides = await std.packages.applyArgs<MockDepsArg>(args, {
				dependencies: { pkgA },
			});
			const artifact = (await std.deps.artifacts(config, overrides)).pkgA;
			tg.assert(artifact);
			if (pkgA === supplied)
				tg.assert((await readFileText(artifact, "lib/marker")) === "provided");
			else if (pkgA !== true)
				tg.assert((await readFileText(artifact, "lib/pkgAOption")) === "new");
		}
	}
}
