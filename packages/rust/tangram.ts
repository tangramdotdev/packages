import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };

export * as benchmark from "./benchmark.tg.ts";

import * as build_ from "./build.tg.ts";
export * as build from "./build.tg.ts";

import * as proxy_ from "./proxy.tg.ts";
export * as proxy from "./proxy.tg.ts";

export {
	runProcMacroDeps,
	testBindgen,
	testBuildScriptEnvDep,
	testBuildScriptFileDep,
	testCacheHitSharedDepsAcrossProjects,
	testCacheHitUnchangedWorkspaceCrates,
	testCacheHitVendoredDeps,
	testCacheHitWithDepVars,
	testCacheHitWithPreScript,
	testAliasedExtern,
	testCcRs,
	testCodegen,
	testCodegenEnv,
	testDependencyMacroSource,
	testExternalTsImport,
	testHello,
	testIndirectWorkspaceDependency,
	testMultiVersionCacheHit,
	testOpenSSL,
	testPassthrough,
	testPkgconfig,
	testProbe,
	testProcMacro,
	testProcMacroCross,
	testProcMacroDeps,
	testProcMacroWithDeps,
	testProxyCompiles,
	testProxyCrossterm,
	testPubUseReexport,
	testRunnerBuildScript,
	testRunnerCfgProbe,
	testRunnerEnvPassthrough,
	testRunnerPathExec,
	testRunnerPathTools,
	testStableBootstrapEnv,
	testStableLinkerPassthrough,
	testStableRunner,
	testSysLinkCache,
	testVendoredPubUse,
	testVendoredTransitiveDeps,
	testXzNative,
	testWorkspace,
	testWorkspaceBuildScript,
	testWorkspaceMode2,
} from "./proxy.tg.ts";

import * as cargoTests from "./cargo_test.tg.ts";
export * as cargo from "./cargo.tg.ts";
export { testDevelopmentWorkspace as testEnv } from "./cargo_test.tg.ts";

export const metadata = {
	builds: { exports: ["default", "env", "self"] },
	homepage: "https://www.rust-lang.org",
	license: "MIT",
	name: "rust",
	repository: "https://github.com/rust-lang/rust",
	version: "0.0.0",
	tag: "rust/0.0.0",
};

import cargoScript from "./cargo.sh" with { type: "file" };
import { compiler, distribution, VERSION } from "./compiler.tg.ts";
export { VERSION };

export type ToolchainArg = {
	/** Select stable (the default), beta, nightly, or a dated channel such as nightly-2026-10-12. */
	channel?: string;
	/** Configure the deployment linker for a native export. */
	unwrapped?: boolean | std.sdk.UnwrappedArg;
	host?: string;
	target?: string;
	targets?: Array<string>;

	/** Compile every crate and run every build script through the rustc proxy. Default: true. */
	proxy?: boolean;
	sdk?: std.sdk.Arg;
};

export async function self(arg?: tg.Unresolved<ToolchainArg>) {
	return (await configure(arg)).rust;
}

/** Run a command in the Rust development environment or compose it into a build. */
export function env(arg?: tg.Unresolved<ToolchainArg>) {
	return std.env(toolchain(arg));
}

/** Compose the configured compiler, Cargo, and their native and target SDKs. */
export async function toolchain(arg?: tg.Unresolved<ToolchainArg>) {
	const { rust, sdks } = await configure(arg);
	return std.env.compose(...sdks, rust);
}

export default self;

export function rustTriple(triple: string): string {
	return std.sdk.canonicalTriple(triple);
}

/** Configure the compilers and SDKs shared by the toolchain and the standalone Rust directory. */
async function configure(options_: tg.Unresolved<ToolchainArg> = {}) {
	const arg = await tg.resolve(options_);
	const host = rustTriple(arg.host ?? std.triple.host());
	const target = arg.target ? rustTriple(arg.target) : host;
	const cross = host !== target;
	const linux = std.triple.os(host) === "linux";
	const linuxToDarwin = linux && std.triple.os(target) === "darwin";
	const rust = await compiler({
		...std.args.optional("channel", arg.channel),
		development: true,
		host,
		targets: [target, ...(arg.targets ?? [])],
	});
	const options = {
		...std.sdk.argObject(arg.sdk ?? {}),
		...(arg.unwrapped ? { embedWrapper: false, proxyLinker: true } : {}),
	};
	// Rust expects libgcc_s on Linux.
	if (linux && options.toolchain === "llvm") options.toolchain = "gnu";
	const native = await tg.build(std.sdk, options, { host, target: host });
	const sdk = cross
		? await tg.build(
				std.sdk,
				options,
				{ host, target },
				linuxToDarwin
					? {
							toolchain: "llvm",
							proxyCompiler: false,
							proxyLinker: false,
							proxyStrip: false,
						}
					: {},
			)
		: native;
	const sdks = cross ? [native, sdk] : [native];
	const linker = await linkerEnvironment(host, target, sdk, arg.unwrapped);
	const env = await std.env.arg(...sdks, rust, linker);

	// Bind static tool paths once. Only a proxied or unwrapped cross build needs to inspect Cargo's invocation.
	const proxy = arg.proxy === false ? undefined : await proxy_.proxy();
	const direct = await linkerFeaturesWrapper(host, target, false);
	const crossTarget = arg.unwrapped && cross ? target : "";
	let cargo: tg.File;
	if (!proxy && !crossTarget) {
		if (direct) env.RUSTC_WRAPPER = await tg.Mutation.setIfUnset(direct);
		cargo = await std.wrap(rust.get("bin/cargo").then(tg.File.expect), { env });
	} else {
		const proxyExe = proxy ? await tg`${proxy}/bin/tgrustc` : "";
		const wrapper = proxy && (await linkerFeaturesWrapper(host, target, true));
		if (proxy) {
			env.TGRUSTC_SANDBOX_SDK = sdk;
			env.TGRUSTC_SANDBOX_TOOLCHAIN = rust;
			env.SOURCE_DATE_EPOCH = await tg.Mutation.setIfUnset("946684800");
			if (wrapper) env.TANGRAM_CARGO_RUSTC_PROXY = proxyExe;
		}
		cargo = await std.wrap(std.wrap.defaultShell({ includeUtils: false }), {
			args: [
				cargoScript,
				tg`${rust}/bin/cargo`,
				proxyExe,
				wrapper ?? proxyExe,
				direct ?? "",
				Object.keys(env).join(" "),
				crossTarget,
			],
			env,
		});
	}

	// Give plain rustc the SDK linker without changing the compiler Cargo passes to its wrappers.
	const rustc = linux ? await wrapRustc(rust, sdks, host, target) : undefined;
	return {
		rust: await tg.directory(rust, {
			"bin/cargo": cargo,
			...(rustc ? { "bin/rustc": rustc } : {}),
		}),
		sdks,
	};
}

/** Prepend the SDK linker for configured Linux targets so that a later linker argument takes precedence. */
async function wrapRustc(
	rust: tg.Directory,
	sdks: tg.Directory[],
	host: string,
	target: string,
) {
	const linker = lldFilterScript("TANGRAM_RUSTC_LINKER");
	const cross =
		host !== target && std.triple.os(target) === "linux"
			? `${target}) export TANGRAM_RUSTC_LINKER=${target}-cc ;;`
			: "";
	return std.wrap(std.wrap.defaultShell({ includeUtils: false }), {
		env: std.env.arg(...sdks),
		args: [
			"-c",
			tg`
target=${host}
previous=
for arg in "$@"; do
	case "$arg" in
		--target=*) target="\${arg#--target=}" ;;
		*) if [ "$previous" = --target ]; then target="$arg"; fi ;;
	esac
	previous="$arg"
done
case "$target" in
	${host}) export TANGRAM_RUSTC_LINKER=gcc ;;
	${cross}
	*) exec "${rust}/bin/rustc" "$@" ;;
esac
exec "${rust}/bin/rustc" -C linker="${linker}" "$@"
`,
			"rustc",
		],
	});
}

async function linkerEnvironment(
	rustHost: string,
	target: string,
	sdk: tg.Directory,
	unwrapped?: ToolchainArg["unwrapped"],
) {
	const os = std.triple.os(rustHost);
	const crossCompiling = target !== rustHost;
	const compilerName = os === "darwin" ? "clang" : "gcc";
	const targetLinkerName = crossCompiling ? `${target}-cc` : compilerName;

	// On Linux targets other than x86_64, stable rustc needs a linker script to drop -fuse-ld=lld.
	const lldFilter =
		std.triple.os(target) === "linux" && std.triple.arch(target) !== "x86_64"
			? await lldFilterScript("TANGRAM_CARGO_TARGET_LINKER")
			: undefined;
	const key = `CARGO_TARGET_${tripleToEnvVar(target, true)}_LINKER`;
	const env: Record<string, tg.Template.Arg> = {
		[key]: lldFilter ?? targetLinkerName,
		RUST_TARGET: target,
		CARGO_REGISTRIES_CRATES_IO_PROTOCOL: "sparse",
	};
	if (lldFilter) env["TANGRAM_CARGO_TARGET_LINKER"] = targetLinkerName;

	// Build scripts on a Linux host cannot use xcrun to find the macOS SDK.
	if (std.triple.os(target) === "darwin") {
		env["MACOSX_DEPLOYMENT_TARGET"] = std.sdk.macOsDeploymentTarget;
		env["SDKROOT"] =
			await tg`${std.bootstrap.macOsSdk(undefined, rustHost)}/MacOSX.sdk`;
	}

	if (crossCompiling) {
		env.CARGO_BUILD_TARGET = target;
		for (const [name, tool] of Object.entries({
			AR: "ar",
			CC: "cc",
			CXX: "c++",
		})) {
			const value = `${target}-${tool}`;
			env[`${name}_${tripleToEnvVar(target)}`] = value;
			env[`${name}_${target}`] = value;
		}
		// Build scripts and procedural macros also need the native linker.
		if (os === "linux" && std.triple.arch(rustHost) !== "x86_64") {
			env[`CARGO_TARGET_${tripleToEnvVar(rustHost, true)}_LINKER`] =
				await lldFilterScript("TANGRAM_CARGO_HOST_LINKER");
			env["TANGRAM_CARGO_HOST_LINKER"] = compilerName;
		}
	}

	const defaults: std.env.EnvObject = {};
	for (const [name, value] of Object.entries(env)) {
		defaults[name] = await tg.Mutation.setIfUnset(value);
	}
	// The Linux-to-macOS driver finds its configuration relative to its own path.
	if (!unwrapped || (os === "linux" && std.triple.os(target) === "darwin"))
		return defaults;
	const { args, compileArgs, libraryPaths } = await std.sdk.unwrapped({
		...(typeof unwrapped === "object" ? unwrapped : {}),
		host: rustHost,
		target,
	});

	// Search the deployment libc before the cross compiler's runtime libraries.
	if (crossCompiling) {
		for (const name of ["lib64", "lib"]) {
			const path = await sdk.tryGet(`${target}/${name}`);
			if (path instanceof tg.Directory) libraryPaths.push(path);
		}
	}
	const driver = await sdk.get(`bin/${targetLinkerName}`).then(tg.File.expect);
	const linker = await std.wrap(driver, {
		args: [...args, ...libraryPaths.map((path) => tg`-L${path}`)],
	});
	defaults[key] = lldFilter ?? linker;
	if (lldFilter) defaults.TANGRAM_CARGO_TARGET_LINKER = linker;

	// Leave the native build scripts' headers alone when cross-compiling.
	const suffix = crossCompiling ? `_${tripleToEnvVar(target)}` : "";
	const flags = await tg.Mutation.suffix(
		tg.Template.join(" ", ...compileArgs),
		" ",
	);
	defaults[`CFLAGS${suffix}`] = flags;
	defaults[`CXXFLAGS${suffix}`] = flags;
	return defaults;
}

function linkerFeaturesWrapper(
	rustHost: string,
	target: string,
	proxy: boolean,
) {
	// Only x86_64 GNU/Linux accepts the flag that disables the self-contained lld.
	if (std.triple.os(rustHost) !== "linux") return undefined;
	const usesLld = (triple: string) =>
		std.triple.arch(triple) === "x86_64" &&
		std.triple.os(triple) === "linux" &&
		std.triple.environment(triple) !== "musl";
	const hostLld = usesLld(rustHost);
	const targetLld = usesLld(target);
	if (!hostLld && !targetLld) return undefined;
	const linkerFeatures = "-C linker-features=-lld";
	// Preserve project rustflags and use Bash to pass through variables with hyphens in their names.
	const shebang = "#!/usr/bin/env bash";
	const namesTarget = `case " $* " in *" --target ${target} "*)`;
	const exec = proxy ? 'exec "$TANGRAM_CARGO_RUSTC_PROXY" "$@"' : 'exec "$@"';
	let script = `${shebang}\n${exec} ${linkerFeatures}\n`;
	if (!targetLld) {
		script = `${shebang}\n${namesTarget} ${exec} ;; esac\n${exec} ${linkerFeatures}\n`;
	} else if (!hostLld) {
		script = `${shebang}\n${namesTarget} ${exec} ${linkerFeatures} ;; esac\n${exec}\n`;
	}
	return tg.file(script, { executable: true });
}

/** Create a linker script that drops the `-fuse-ld=lld` argument and runs the linker named by the environment variable. */
function lldFilterScript(variable: string) {
	return tg.file(
		`#!/bin/sh\nfor arg do\n\tshift\n\t[ "$arg" = -fuse-ld=lld ] || set -- "$@" "$arg"\ndone\nexec "$${variable}" "$@"\n`,
		{ executable: true },
	);
}

function tripleToEnvVar(triple: string, upcase = false) {
	const name = triple.replaceAll("-", "_");
	return upcase ? name.toUpperCase() : name;
}

export async function test() {
	await Promise.all([
		testToolchainSelection(),
		testHostToolchain(),
		testDevelopmentRustc(),
		testLlvm(),
		testRustObjcopy(),
		testCargo(),
		testCargoProxy(),
		testNativeBuild(),
	]);

	return true;
}

export async function testHostToolchain() {
	const rustArtifact = await self();
	console.log("RUST", await rustArtifact.store());
	await std.build`
		rustc --version
		cargo --version
		test -x "$(rustc --print sysroot)/bin/clippy-driver"
		test "$(rustc --sysroot "$PWD" --print sysroot)" = "$PWD"
		test "$(rustc --sysroot="$PWD" --print sysroot)" = "$PWD"
	`.env(rustArtifact);
	return rustArtifact;
}

/** Verify that plain rustc links a wrapped executable with the development SDK. */
export async function testDevelopmentRustc() {
	const binary = await std.build`
		echo 'fn main() { println!("wrapped"); }' > main.rs
		rustc main.rs -o "${tg.output}"
		test "$("${tg.output}")" = wrapped
	`
		.env(env({ proxy: false }))
		.then(tg.File.expect);
	tg.assert(
		await std.wrap.Manifest.tryRead(binary),
		"rustc did not produce a wrapped executable",
	);
	return true;
}

import llvmTest from "./tests/llvm.c" with { type: "file" };

export async function testLlvm() {
	const host = std.triple.host();
	const toolchain = await self({ host });
	const output = await std.build`
		cc -x c ${llvmTest} -ldl -o load-llvm
		sysroot=$(rustc --print sysroot)
		unset LD_LIBRARY_PATH DYLD_LIBRARY_PATH
		./load-llvm "$sysroot"/lib/*LLVM*.so* "$sysroot"/lib/*LLVM*.dylib > ${tg.output}
	`
		.env(std.sdk({ host }), toolchain)
		.then(tg.File.expect);
	tg.assert((await output.text).trim() === "LLVM loaded");
	return true;
}

export async function testRustObjcopy() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "darwin") {
		console.log(
			"testRustObjcopy: skipping because rustc strips with rust-objcopy only for Apple targets",
		);
		return true;
	}
	const toolchain = await self({ host });
	await $`
		echo 'fn main() { println!("stripped"); }' > main.rs
		rustc -C debuginfo=full main.rs -o main
		sysroot=$(rustc --print sysroot)
		"$sysroot"/lib/rustlib/${rustTriple(host)}/bin/rust-objcopy --strip-debug main
		test "$(./main)" = "stripped"
	`.env(std.sdk({ host }), toolchain);
	return true;
}

export async function testCrossToolchain() {
	// Detect the host triple.
	const host = std.triple.host();

	// Determine the target triple with differing architecture from the host.
	const hostArch = std.triple.arch(host);
	const targetArch = hostArch === "x86_64" ? "aarch64" : "x86_64";
	const target = std.triple.create({
		arch: targetArch,
		vendor: "unknown",
		os: "linux",
		environment: "gnu",
	});

	const crossRust = await self({ targets: [target] });

	await std.build`
		rustc --version && cargo --version
		echo 'pub fn answer() -> u32 { 42 }' > lib.rs
		rustc --target ${target} --crate-type lib --emit metadata lib.rs
	`.env(crossRust);
	return crossRust;
}

export async function testCargo() {
	return cargoTests.test();
}

export async function testCargoProxy() {
	return await proxy_.test();
}

export async function testNativeBuild() {
	return await build_.test();
}

export function testChannels() {
	tg.assert(
		distribution("stable").url.endsWith(`channel-rust-${VERSION}.toml`),
	);
	for (const channel of ["beta", "nightly"]) {
		tg.assert(
			distribution(channel).url.endsWith(`/channel-rust-${channel}.toml`),
		);
	}
	for (const channel of ["stable", "beta", "nightly"]) {
		const pin = distribution(`${channel}-2026-10-12`);
		tg.assert(pin.url.endsWith(`/2026-10-12/channel-rust-${channel}.toml`));
	}
	for (const channel of ["1.95.0", "nightly-latest", "unknown"]) {
		let rejected = false;
		try {
			distribution(channel);
		} catch (error) {
			rejected = String(error).includes("unsupported Rust channel");
		}
		tg.assert(rejected);
	}
	return true;
}

export async function testToolchainSelection() {
	testChannels();
	await std.build`
		rustc --version | grep "rustc ${VERSION} "
		cargo --version
		CARGO_HOME="$PWD/cargo-home" cargo clippy --version
		cc --version
	`.env(toolchain({ channel: "stable" }));
}
