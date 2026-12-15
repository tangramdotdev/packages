import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };
import zlib from "zlib-ng" with { source: "../zlib-ng.tg.ts" };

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

import * as cargo_ from "./cargo.tg.ts";
export * as cargo from "./cargo.tg.ts";

export const metadata = {
	builds: { exports: ["default", "env", "self"] },
	homepage: "https://www.rust-lang.org",
	license: "MIT",
	name: "rust",
	repository: "https://github.com/rust-lang/rust",
	version: "0.0.0",
	tag: "rust/0.0.0",
};

const PROFILE = "minimal" as const;
export const VERSION = "1.100.1" as const;

export type ToolchainArg = {
	/** Toolchain channel: "stable" (default), "nightly", or "nightly-YYYY-MM-DD" for pinned nightly. */
	channel?: "stable" | "nightly" | string;
	host?: string;
	target?: string;
	targets?: Array<string>;
};

export type EnvArg = ToolchainArg & {
	/** Proxy dependency compilations through Tangram by default. */
	proxy?: boolean;
	sdk?: std.sdk.Arg;
};

export async function self(arg?: tg.Unresolved<EnvArg>) {
	return (await cargo_.development(await tg.resolve(arg ?? {}))).rust;
}

/** Run a command in the Rust development environment or compose it into a build. */
export async function env(arg?: tg.Unresolved<EnvArg>) {
	const { rust, sdks } = await cargo_.development(await tg.resolve(arg ?? {}));
	return std.env(...sdks, rust);
}

/** Install the compiler separately so that Cargo can build its own proxy. */
export async function toolchain(
	unresolvedArg?: tg.Unresolved<ToolchainArg>,
	development = false,
) {
	const arg = await tg.resolve(unresolvedArg ?? null);
	// Determine the list of target triples to support other than the inferred host.
	const detectedHost = std.triple.host();
	const host = rustTriple(arg?.host ?? detectedHost);
	const channel = arg?.channel ?? "stable";
	const targets = [];
	if (arg?.target && arg.target !== host) {
		targets.push(arg.target);
	}
	if (arg?.targets) {
		for (const target of arg?.targets) {
			if (target !== host) {
				targets.push(target);
			}
		}
	}

	// Download the Rust manifest for the selected channel.
	let manifestUrl: string;
	let manifestChecksum: tg.Checksum;
	if (channel === "stable" || channel === undefined) {
		manifestUrl = `https://static.rust-lang.org/dist/channel-rust-${VERSION}.toml`;
		manifestChecksum =
			"sha256:5b7037aed7436905b9c8ebc5af92554df9e045408a294a8f08f216ff7687d273";
	} else if (channel === "nightly") {
		manifestUrl = "https://static.rust-lang.org/dist/channel-rust-nightly.toml";
		manifestChecksum = "sha256:any";
	} else if (channel.startsWith("nightly-")) {
		// Pinned nightly: "nightly-YYYY-MM-DD".
		const date = channel.slice("nightly-".length);
		manifestUrl = `https://static.rust-lang.org/dist/${date}/channel-rust-nightly.toml`;
		manifestChecksum = "sha256:any";
	} else {
		throw new Error(`Unsupported toolchain channel: ${channel}`);
	}

	const manifestBlob = await std.download({
		url: manifestUrl,
		checksum: manifestChecksum,
	});
	const manifestFile = await tg.file(manifestBlob as tg.Blob);

	// Parse the manifest.
	const manifest = (await tg.encoding.toml.decode(
		await manifestFile.text,
	)) as RustupManifestV2;

	// Get all the available packages for the selected profile and target.
	const packageNames = manifest.profiles[PROFILE];
	tg.assert(Array.isArray(packageNames));
	if (development) {
		for (const tool of ["clippy", "rustfmt"]) {
			const name = manifest.renames[tool]?.to ?? tool;
			tg.assert(
				manifest.pkg[name]?.target[host]?.available,
				`the ${channel} toolchain does not provide ${tool} for ${host}`,
			);
			packageNames.push(name);
		}
	}
	const packages = packageNames.flatMap((packageName) => {
		const data = manifest.pkg[packageName];
		const pkg = data?.target[host];
		if (pkg?.available === true) {
			return [[packageName, pkg]] as const;
		} else {
			return [];
		}
	});

	// Add any additionally requested rust-std targets.
	for (const target of targets) {
		const name = "rust-std";
		const data = manifest.pkg[name];
		const pkg = data?.target[target];
		if (pkg?.available === true) {
			packages.push([`${name}-${target}`, pkg]);
		}
	}

	// Download each package, and add each one as a subdirectory. The subdirectory will be named with the package's name.
	let packagesArtifact = await tg.directory();
	for (const [name, pkg] of packages) {
		const artifact = await std.download.extractArchive({
			checksum: `sha256:${pkg.xz_hash}`,
			url: pkg.xz_url,
		});
		packagesArtifact = await tg.directory(packagesArtifact, {
			[name]: artifact,
		});
	}

	// Use tg.build to create cacheable build nodes matching the std release.
	const sdks: Array<tg.Unresolved<std.env.Arg>> = [tg.build(std.sdk, { host })];
	for (const target of targets) {
		// The rust-std installer only copies files, so a macOS target on a Linux host does not need the cross SDK.
		if (std.triple.os(host) === "linux" && std.triple.os(target) === "darwin") {
			continue;
		}
		sdks.push(tg.build(std.sdk, { host, target }));
	}
	const env = await std.env.arg(...sdks);

	// Install each package.
	let rustInstall = await std.build`
			for package in ${packagesArtifact}/*/* ; do
				echo "Installing $package"
				bash "$package/install.sh" --prefix="${tg.output}"
				chmod -R +w "${tg.output}"
			done
		`
		.env(env)
		.then(tg.Directory.expect);

	// Make LLVM's zlib dependency available to programs that load it from the sysroot.
	const zlibArtifact = await zlib({ host });
	const zlibName =
		std.triple.os(host) === "darwin" ? "libz.1.dylib" : "libz.so.1";
	rustInstall = await tg.directory(rustInstall, {
		[`lib/${zlibName}`]: tg.symlink({
			artifact: zlibArtifact,
			path: `lib/${zlibName}`,
		}),
	});

	// Proxy rust-objcopy with a library path that includes LLVM's zlib dependency.
	rustInstall = await proxyRustObjcopy({
		build: host,
		buildToolchain: env,
		host,
		rustInstall,
	});

	// Wrap the Rust binaries.
	const executables = [
		"bin/rustc",
		"bin/cargo",
		"bin/rustdoc",
		"bin/rust-gdb",
		"bin/rust-gdbgui",
		"bin/rust-lldb",
	];

	if (development) {
		executables.push(
			"bin/cargo-clippy",
			"bin/clippy-driver",
			"bin/cargo-fmt",
			"bin/rustfmt",
		);
	}

	let artifact = tg.directory();

	for (const executable of executables) {
		// Filter dynamic libraries while retaining the Rust sysroot structure.
		const unwrapped = rustInstall.get(executable).then(tg.File.expect);
		const wrapped = std.wrap(unwrapped, {
			libraryPaths: [{ path: tg`${rustInstall}/lib`, preserve: true }],
		});

		artifact = tg.directory(artifact, {
			[executable]: wrapped,
		});
	}

	return artifact;
}

export default self;

type ProxyRustObjcopyArg = {
	build: string;
	buildToolchain: std.env.EnvObject;
	host: string;
	rustInstall: tg.Directory;
};

export async function proxyRustObjcopy(
	arg: ProxyRustObjcopyArg,
): Promise<tg.Directory> {
	const { build, buildToolchain, host, rustInstall } = arg;

	// Get the rust-objcopy executable.
	// NOTE - `host` is assumed to already be a valid rust triple, produced by the caller.
	const rustObjcopySubpath = `lib/rustlib/${host}/bin/rust-objcopy`;
	const rustObjcopyExe = await rustInstall
		.get(rustObjcopySubpath)
		.then(tg.File.expect);

	// Produce the proxy wrapper, which puts the sysroot's lib directory on the library path because the rpath of rust-objcopy does not reach libLLVM.
	const wrappedRustObjcopyExe = await std.stripProxy({
		buildToolchain,
		build,
		host,
		runtimeLibraryPath: tg`${rustInstall}/lib`,
		stripCommand: rustObjcopyExe,
	});

	// Replace the original path with the wrapper.
	return tg.directory(rustInstall, {
		[rustObjcopySubpath]: wrappedRustObjcopyExe,
	});
}

type RustupManifestV2 = {
	"manifest-version": "2";
	artifacts: {
		[artifact: string]: {
			target: {
				[target: string]: Array<{
					"hash-sha256": string;
					url: string;
				}>;
			};
		};
	};
	date: string;
	pkg: {
		[pkg: string]: {
			git_commit_hash: string;
			target: {
				[target: string]:
					| undefined
					| { available: false }
					| {
							available: true;
							hash: string;
							url: string;
							xz_hash: string;
							xz_url: string;
					  };
			};
			version: string;
		};
	};
	profiles: {
		[profile: string]: Array<string>;
	};
	renames: {
		[alias: string]: {
			to: string;
		};
	};
};

export function rustTriple(triple: string): string {
	const components = std.triple.components(std.triple.normalize(triple));
	if (components.os === "darwin") {
		return std.triple.create({
			...components,
			vendor: "apple",
		});
	} else if (components.os === "linux") {
		return std.triple.create({
			...components,
			environment: components.environment ?? "gnu",
		});
	} else {
		throw new Error(`Unsupported OS: ${components.os}`);
	}
}

export async function test() {
	const tests = [];

	tests.push(testHostToolchain());
	tests.push(testEnv());
	tests.push(testDevelopmentRustc());
	tests.push(testLlvm());
	tests.push(testRustObjcopy());
	tests.push(testCargo());
	tests.push(testCargoProxy());
	tests.push(testNativeBuild());

	const results = await Promise.all(tests);
	tg.assert(results.every((r) => r));

	return true;
}

export async function testHostToolchain() {
	const rustArtifact = await self();
	console.log("RUST", await rustArtifact.store());
	await $`rustc --version && cargo --version`.env(rustArtifact);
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

/** Build a workspace executable and an external dependency with the development environment. */
export async function testEnv() {
	const dependency = await tg.directory({
		"Cargo.toml": tg.file(
			'[package]\nname = "answer"\nversion = "0.1.0"\nedition = "2021"\n',
		),
		"src/lib.rs": tg.file("pub fn answer() -> u32 { 42 }"),
	});
	const binary = await std.build`
		export CARGO_HOME="$PWD/cargo-home"
		export TGRUSTC_SPAWN_LOG="$PWD/spawns"
		mkdir src
		cat > Cargo.toml <<EOF
[package]
name = "example"
version = "0.1.0"
edition = "2021"
[dependencies]
answer = { path = "${dependency}" }
EOF
		echo 'fn main(){println!("{}", answer::answer());}' > src/main.rs
		cargo fmt
		cargo fmt --check
		cargo build --offline
		test -s "$TGRUSTC_SPAWN_LOG"
		test "$(target/debug/example)" = 42
		cargo clippy --offline -- -D warnings
		cp target/debug/example ${tg.output}
	`
		.env(env())
		.then(tg.File.expect);
	tg.assert(
		await std.wrap.Manifest.tryRead(binary),
		"Cargo did not produce a wrapped executable",
	);
	return binary;
}

import llvmTest from "./tests/llvm.c" with { type: "file" };

export async function testLlvm() {
	const host = std.triple.host();
	const toolchain = await self({ host });
	const output = await $`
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

	await $`rustc --version && cargo --version`.env(crossRust);
	return crossRust;
}

export async function testCargo() {
	return await cargo_.test();
}

export async function testCargoProxy() {
	return await proxy_.test();
}

export async function testNativeBuild() {
	return await build_.test();
}
