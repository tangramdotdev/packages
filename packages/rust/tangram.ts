import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };

export * as benchmark from "./benchmark.tg.ts";

import * as rustc from "./build.tg.ts";
export { rustc };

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
	testProcMacroWorkingDirectory,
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
	testTrimPaths,
	testVendoredPubUse,
	testVendoredTransitiveDeps,
	testXzNative,
	testWorkspace,
	testWorkspaceBuildScript,
	testWorkspaceMode2,
} from "./proxy.tg.ts";

import * as cargoTests from "./cargo_test.tg.ts";
export * as cargo from "./cargo.tg.ts";
import { build } from "./cargo.tg.ts";
export { build };
export { testDevelopmentWorkspace } from "./cargo_test.tg.ts";

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://www.rust-lang.org",
	license: "MIT",
	name: "rust",
	repository: "https://github.com/rust-lang/rust",
	run: "cargo",
	version: "0.0.0",
	tag: "rust/0.0.0",
};

import { distribution, VERSION } from "./compiler.tg.ts";
import {
	configure,
	rustTriple,
	tools,
	type Arg as ToolchainArg,
} from "./tools.tg.ts";
export { rustTriple, type ToolchainArg, VERSION };

export async function self(...args: tg.Args<ToolchainArg>) {
	return (await configure(true, ...args)).rust;
}

export default self;

export async function test() {
	await Promise.all([
		testToolchainSelection(),
		testHostToolchain(),
		testDevelopmentRustc(),
		testMissingRustRuntime(),
		testLinuxLinkers("gnu", false),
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
		.env(tools({ proxy: false }))
		.then(tg.File.expect);
	tg.assert(
		await std.wrap.Manifest.tryRead(binary),
		"rustc did not produce a wrapped executable",
	);
	return true;
}

/** A supplied toolchain with no GNU unwinder must not silently fall back to GCC. */
export async function testMissingRustRuntime() {
	const host = rustTriple(std.triple.host());
	if (std.triple.os(host) !== "linux" || std.triple.environment(host) !== "gnu")
		return null;
	const toolchain = await tg.directory({
		"bin/cc": tg.file("#!/bin/sh\nexit 1\n", { executable: true }),
		"lib/libgcc_s.so": tg.file("GROUP ( libgcc_s.so.1 -lgcc )"),
	});
	try {
		await tools({
			sdk: { toolchain, proxyLinker: false, proxyStrip: false },
			proxy: false,
		});
	} catch (error) {
		if (String(error).includes(host) && String(error).includes("libgcc_s.so.1"))
			return true;
		throw error;
	}
	throw new Error("expected the missing Rust unwinder to be reported");
}

import linkerWorkspace from "./tests/hello-proc-macro" with { type: "directory" };

/** Check the actual link commands, including a cross build with native build scripts and macros. */
export async function testLinuxLinkers(
	toolchain: std.sdk.ToolchainFlavor = "llvm",
	cross = true,
) {
	const host = rustTriple(std.triple.host());
	if (std.triple.os(host) !== "linux" || std.triple.environment(host) !== "gnu")
		return null;
	const arch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const sdk = { toolchain };
	const flags = "-C link-arg=-v -C link-arg=-Wl,-v";
	const expected =
		toolchain === "llvm"
			? ["clang version", "LLD "]
			: ["gcc version", "GNU ld "];
	const unwind = `
		std::panic::set_hook(Box::new(|_| {}));
		assert!(std::panic::catch_unwind(|| panic!("unwind")).is_err());
		println!("caught");
	`;
	const main = tg.file(`fn main() { ${unwind} }`);
	const source = await tg.directory(linkerWorkspace, {
		"app/build.rs": tg.file`
			fn main() {
				println!("cargo:rustc-env=EXPECTED=Hello from Greeter!");
			}
		`,
		"app/src/main.rs": tg.file(`
			#[derive(derive_hello::Hello)]
			struct Greeter;
			fn main() {
				assert_eq!(Greeter.hello(), env!("EXPECTED"));
				${unwind}
			}
		`),
	});

	const targets = cross ? [host, rustTriple(`${arch}-linux`)] : [host];
	for (const target of targets) {
		const targetFlag = target === host ? "" : `--target=${target}`;
		const direct = await std.build`
			mkdir ${tg.output}
			rustc ${targetFlag} --crate-name app ${flags} ${main} -o ${tg.output}/app 2>${tg.output}/log || {
				cat ${tg.output}/log >&2
				exit 1
			}
		`
			.env(tools({ sdk, target, proxy: false }))
			.then(tg.Directory.expect);
		const cargo = await build({
			captureStderr: true,
			env: { RUSTFLAGS: flags },
			pkgConfig: false,
			proxy: target !== host,
			source,
			sdk,
			target,
		});
		for (const [output, name, log] of [
			[direct, "app", "log"],
			[cargo, "bin/app", "cargo-stderr.log"],
		] as const) {
			const text = await output
				.get(log)
				.then(tg.File.expect)
				.then((file) => file.text);
			for (const signature of expected) {
				tg.assert(
					text.includes(signature),
					`expected ${signature} for ${target} in ${log}\n${text.slice(-2000)}`,
				);
			}
			const file = await output.get(name).then(tg.File.expect);
			tg.assert(await std.wrap.Manifest.read(file), "missing SDK wrapper");
			const metadata = await std.file.elfExecutableMetadata(file);
			tg.assert(metadata.arch === std.triple.arch(target));
			tg.assert(metadata.needed?.includes("libgcc_s.so.1"));
			if (target === host) await std.assert.stdoutIncludes(file, "caught");
		}
	}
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
	return await rustc.test();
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
	`.env(tools({ channel: "stable" }));
}
