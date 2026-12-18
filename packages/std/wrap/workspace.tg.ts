import * as bootstrap from "../bootstrap.tg.ts";
import * as gnu from "../sdk/gnu.tg.ts";
import * as llvm from "../sdk/llvm.tg.ts";
import * as std from "../tangram.ts";
import cargoToml from "../Cargo.toml" with { type: "file" };
import cargoLock from "../Cargo.lock" with { type: "file" };

import * as wrapperSrc from "./wrapper.tg.ts";
import common from "../packages/common" with { type: "directory" };
import proxy from "../packages/proxy" with { type: "directory" };
import tgcc from "../packages/tgcc" with { type: "directory" };
import tginstallnametool from "../packages/tginstallnametool" with { type: "directory" };
import tgld from "../packages/tgld" with { type: "directory" };
import tgstrip from "../packages/tgstrip" with { type: "directory" };
import wrap_ from "../packages/wrap" with { type: "directory" };
export type Arg = {
	build?: string | null;
	host?: string | null;
	release?: boolean;
	source?: tg.Directory | null;
	verbose?: boolean;
};

/** Build the binaries that enable Tangram's wrapping and environment composition strategy. */
export async function workspace(...args: tg.Args<Arg>): Promise<tg.Directory> {
	const {
		build: build_,
		host: host_,
		release = true,
		source: source_,
		verbose = false,
	} = await tg.Args.apply<Arg, tg.ValueOrMaybeMutationMap<Arg>, Arg>({
		args,
		map: async (a) => a,
		reduce: {},
	});
	const host = host_ ?? std.triple.host();
	const buildTriple = build_ ?? host;

	// Get the source.
	const defaultSource = tg.directory({
		common,
		proxy,
		tgcc,
		tginstallnametool,
		tgld,
		tgstrip,
		["wrap"]: wrap_,
	});
	const source = source_
		? source_
		: await tg.directory({
				"Cargo.toml": cargoToml,
				"Cargo.lock": cargoLock,
				packages: defaultSource,
			});

	return await tg
		.build(build, {
			host: buildTriple,
			target: host,
			release,
			source,
			verbose,
		})
		.named("workspace");
}

/** Check if the resolved arguments match the defaults and should use the default workspace for cache optimization. */
async function shouldUseDefaultWorkspace(arg: {
	build: string | null | undefined;
	host: string | null | undefined;
	release: boolean;
	source: tg.Directory | null | undefined;
	verbose: boolean;
}): Promise<boolean> {
	const detectedHost = std.triple.host();
	const host = arg.host ?? detectedHost;
	const build = arg.build ?? host;

	return (
		build === host &&
		host === detectedHost &&
		arg.release === true &&
		(arg.source === undefined || arg.source === null) &&
		arg.verbose === false
	);
}

export async function ccProxy(arg: tg.Unresolved<Arg>) {
	const resolved = await tg.resolve(arg ?? {});
	const { build, host, release = true, source, verbose = false } = resolved;

	if (
		await shouldUseDefaultWorkspace({ build, host, release, source, verbose })
	) {
		const workspace = await tg
			.build(std.buildDefaultWorkspace)
			.named("default workspace");
		return workspace.get("bin/tgcc").then(tg.File.expect);
	}

	return await tg
		.build(workspace, arg)
		.named("workspace")
		.then((dir) => dir.get("bin/tgcc"))
		.then(tg.File.expect);
}

export async function ldProxy(arg: tg.Unresolved<Arg>) {
	const resolved = await tg.resolve(arg ?? {});
	const { build, host, release = true, source, verbose = false } = resolved;

	if (
		await shouldUseDefaultWorkspace({ build, host, release, source, verbose })
	) {
		const workspace = await tg
			.build(std.buildDefaultWorkspace)
			.named("default workspace");
		return workspace.get("bin/tgld").then(tg.File.expect);
	}

	return await tg
		.build(workspace, arg)
		.named("workspace")
		.then((dir) => dir.get("bin/tgld"))
		.then(tg.File.expect);
}

export type WrapOutput = {
	manifest?: std.wrap.Manifest;
	location?: FileLocation;
};

export type FileLocation = {
	offset: number;
	length: number;
};

export async function wrap(arg: tg.Unresolved<Arg>) {
	const resolved = await tg.resolve(arg ?? {});
	const { build, host, release = true, source, verbose = false } = resolved;
	if (
		await shouldUseDefaultWorkspace({ build, host, release, source, verbose })
	) {
		const workspace = await tg
			.build(std.buildDefaultWorkspace)
			.named("default workspace");
		return workspace.get("bin/wrap").then(tg.File.expect);
	}
	return await tg
		.build(workspace, arg)
		.named("workspace")
		.then((dir) => dir.get("bin/wrap"))
		.then(tg.File.expect);
}

export async function stripProxy(arg: tg.Unresolved<Arg>) {
	const resolved = await tg.resolve(arg ?? {});
	const { build, host, release = true, source, verbose = false } = resolved;

	if (
		await shouldUseDefaultWorkspace({ build, host, release, source, verbose })
	) {
		const workspace = await tg
			.build(std.buildDefaultWorkspace)
			.named("default workspace");
		return workspace.get("bin/tgstrip").then(tg.File.expect);
	}

	return await tg
		.build(workspace, arg)
		.named("workspace")
		.then((dir) => dir.get("bin/tgstrip"))
		.then(tg.File.expect);
}

export async function installNameToolProxy(arg: tg.Unresolved<Arg>) {
	const resolved = await tg.resolve(arg ?? {});
	const { build, host, release = true, source, verbose = false } = resolved;

	if (
		await shouldUseDefaultWorkspace({ build, host, release, source, verbose })
	) {
		const workspace = await tg
			.build(std.buildDefaultWorkspace)
			.named("default workspace");
		return workspace.get("bin/tginstallnametool").then(tg.File.expect);
	}

	return await tg
		.build(workspace, arg)
		.named("workspace")
		.then((dir) => dir.get("bin/tginstallnametool"))
		.then(tg.File.expect);
}

export async function wrapper(...args: tg.Args<Arg>) {
	const resolved = await tg.Args.apply<
		Arg,
		tg.ValueOrMaybeMutationMap<Arg>,
		Arg
	>({
		args,
		map: async (a) => a,
		reduce: {},
	});
	const { build, host, release = true, source, verbose = false } = resolved;

	if (
		await shouldUseDefaultWorkspace({ build, host, release, source, verbose })
	) {
		return tg.build(defaultWrapper).named("default wrapper");
	}

	return await tg
		.build(workspace, ...args)
		.named("workspace")
		.then((dir) => dir.get("bin/wrapper.exe"))
		.then(tg.File.expect);
}

/** The default workspace built with the default SDK for the detected host. This version uses the default SDK to ensure cache hits when used throughout the codebase. */
export async function defaultWorkspace() {
	const host = std.triple.host();
	return tg.build(workspace, { host }).named("default workspace");
}

/** The default wrapper built with the default SDK for the detected host. This version uses the default SDK to ensure cache hits when used throughout the codebase. */
export async function defaultWrapper() {
	const workspace = await tg
		.build(std.buildDefaultWorkspace)
		.named("default workspace");
	return workspace.get("bin/wrapper.exe").then(tg.File.expect);
}

/** Release helper - builds defaultWrapper with a referent to this file for cache hits. */
export async function buildDefaultWrapper() {
	return tg.build(defaultWrapper).named("default wrapper");
}

type ToolchainArg = {
	host?: string;
	llvmTools?: boolean;
	target?: string;
};

export async function rust(
	...args: tg.Args<ToolchainArg>
): Promise<tg.Directory> {
	const {
		host: host_,
		llvmTools = false,
		target: target_,
	} = await tg.Args.apply<
		ToolchainArg,
		tg.ValueOrMaybeMutationMap<ToolchainArg>,
		ToolchainArg
	>({
		args,
		map: async (a) => a,
		reduce: {},
	});
	const host = standardizeTriple(host_ ?? std.triple.host());
	const target = standardizeTriple(target_ ?? host);
	const hostSystem = std.triple.archAndOs(host);

	// Download and parse the Rust manifest for the selected version.
	const version = "1.100.1";
	const manifestBlob = await std.download({
		url: `https://static.rust-lang.org/dist/channel-rust-${version}.toml`,
		checksum:
			"sha256:5b7037aed7436905b9c8ebc5af92554df9e045408a294a8f08f216ff7687d273",
	});
	tg.Blob.assert(manifestBlob);
	const manifestFile = await tg.file(manifestBlob as tg.Blob);
	const manifest = tg.encoding.toml.decode(
		await manifestFile.text,
	) as RustupManifest;

	// Install the full minimal profile for the host.
	let packages = tg.directory();
	const components = [...(manifest.profiles["minimal"] ?? [])];
	if (llvmTools) components.push("llvm-tools-preview");
	for (const name of components) {
		const pkg = manifest.pkg[name]?.target[host];
		if (pkg?.available) {
			const artifact = std.download.extractArchive({
				checksum: `sha256:${pkg.xz_hash}`,
				url: pkg.xz_url,
			});
			packages = tg.directory(packages, {
				[name]: artifact,
			});
		}
	}

	// If there is a target specified different from the host, install just the rust-std package for that target.
	if (host !== target) {
		const name = "rust-std";
		const pkg = manifest.pkg[name]?.target[target];
		if (pkg?.available) {
			const artifact = std.download.extractArchive({
				checksum: `sha256:${pkg.xz_hash}`,
				url: pkg.xz_url,
			});
			packages = tg.directory(packages, {
				[name]: artifact,
			});
		}
	}

	// Install the packages.
	const env = bootstrap.sdk.env(host);
	const toolchain = await std
		.build(std.shBootstrap`
		set -x
		for package in ${packages}/*/* ; do
			/bin/sh $package/install.sh --prefix="${tg.output}"
			chmod -R +w "${tg.output}"
		done`)
		.host(hostSystem)
		.env(env)
		.named("rust toolchain install")
		.then(tg.Directory.expect);

	// rust-objcopy searches beside rustlib's bin directory for libLLVM on macOS.
	// The minimal profile installs the library in the toolchain's top-level lib.
	if (std.triple.os(host) === "darwin") {
		return tg.directory(toolchain, {
			[`lib/rustlib/${host}/lib/libLLVM.dylib`]: tg.symlink({
				path: "../../../libLLVM.dylib",
			}),
		});
	}
	return toolchain;
}

type RustupManifest = {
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

type BuildArg = {
	enableTracingFeature?: boolean;
	host?: string;
	release?: boolean;
	source: tg.Directory;
	target?: string;
	test?: boolean;
	verbose?: boolean;
};

export async function build(unresolved: tg.Unresolved<BuildArg>) {
	const arg = await tg.resolve(unresolved);
	const enableTracing = arg.enableTracingFeature ?? true;
	const release = arg.release ?? true;
	const source = arg.source;
	let host = arg.host ?? std.triple.host();
	const standardizedHost = standardizeTriple(host);
	let target = arg.target ?? standardizedHost;
	const standardizedTarget = standardizeTriple(target);
	const system = std.triple.archAndOs(standardizedHost);
	const hostOs = std.triple.os(system);
	let verbose = arg.verbose;

	const isCross =
		std.triple.arch(host) !== std.triple.arch(target) ||
		std.triple.os(host) !== std.triple.os(target);
	let prefix = ``;
	let suffix = tg``;
	if (hostOs === "linux" && isCross) {
		prefix = `${standardizedTarget}-`;
	}

	// Use the bootstrap shell and utils.
	const utilsArtifact = await bootstrap.sdk.prepareBootstrapUtils(host);

	// Get the appropriate toolchain directory.
	// You need a build toolchian AND a host toolchain. These may be the same.
	let buildToolchain = undefined;
	let hostToolchain = undefined;
	let setSysroot = false;
	if (hostOs === "linux") {
		if (!isCross) {
			buildToolchain = await bootstrap.sdk.env(host);
			host = bootstrap.toolchainTriple(host);
			target = host;
		} else {
			buildToolchain = await bootstrap.sdk.env(host);
			hostToolchain = await tg
				.build(gnu.toolchain, {
					host: system,
					target: standardizedTarget,
				})
				.named("gnu toolchain");
		}
	} else {
		if (isCross && std.triple.os(target) === "linux") {
			buildToolchain = await bootstrap.sdk.env(host);
			hostToolchain = await tg
				.build(llvm.toolchain, {
					host: standardizedHost,
					target: standardizedTarget,
				})
				.named("llvm toolchain")
				.then(tg.Directory.expect);
			const { directory: targetDirectory } = await std.sdk.toolchainComponents({
				env: await std.env.compose(hostToolchain),
				host: host,
			});
			suffix = tg.Template
				.raw` -target ${standardizedTarget} --sysroot ${targetDirectory}/${standardizedTarget}/sysroot`;
		} else {
			buildToolchain = await bootstrap.sdk.env(host);
			suffix = tg.Template.raw` -target ${standardizedTarget}`;
		}
	}

	const { directory, ldso, libDir } = await std.sdk.toolchainComponents({
		env: await std.env.compose(buildToolchain),
		host: isCross ? standardizedHost : host,
	});
	if (setSysroot) {
		suffix = tg.Template.raw` --sysroot ${directory}`;
	}

	// Get the Rust toolchain.
	const rustToolchain = await tg
		.build(rust, { host: standardizedHost, target: standardizedTarget })
		.named("rust toolchain");

	// Set up common environemnt.
	const certFile = tg`${std.caCertificates()}/cacert.pem`;

	const env: tg.Args<std.env.Arg> = [
		buildToolchain,
		hostToolchain ?? {},
		rustToolchain,
		utilsArtifact,
		{
			SSL_CERT_FILE: certFile,
			CARGO_HTTP_CAINFO: certFile,
			RUST_TARGET: standardizedTarget,
			CARGO_REGISTRIES_CRATES_IO_PROTOCOL: "sparse",
			RUSTFLAGS: `-C target-feature=+crt-static`,
			// Cargo expects a linker executable without compiler arguments.
			[`CARGO_TARGET_${tripleToEnvVar(standardizedTarget, true)}_LINKER`]: `${prefix}cc`,
			[`AR_${tripleToEnvVar(standardizedTarget)}`]: `${prefix}ar`,
			[`CC_${tripleToEnvVar(standardizedTarget)}`]: tg`${prefix}cc${suffix}`,
			[`CXX_${tripleToEnvVar(standardizedTarget)}`]: tg`${prefix}c++${suffix}`,
		},
	];

	if (hostOs === "darwin") {
		env.push({ MACOSX_DEPLOYMENT_TARGET: std.sdk.macOsDeploymentTarget });
	}

	if (hostOs === "linux") {
		env.push({ LDFLAGS: "-static" });
	}

	// Set up platform-specific environment.
	let interpreter = tg``;
	let cargo = tg``;
	if (hostOs === "linux") {
		tg.assert(ldso);
		const allocator = await mimalloc({
			env: std.env.compose(buildToolchain),
			host: system,
		});
		interpreter = tg`${ldso} --library-path ${libDir} --preload ${allocator}`;
		cargo = tg`${interpreter} ${rustToolchain}/bin/cargo`;
	} else if (hostOs === "darwin") {
		// The loader can resolve a hard-linked compiler to its store path, where @loader_path/../lib does not contain the Rust libraries.
		interpreter = tg`env DYLD_LIBRARY_PATH="${rustToolchain}/lib\${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"`;
		cargo = tg`${rustToolchain}/bin/cargo`;

		if (std.triple.os(target) === "linux") {
			env.push({
				SDKROOT: tg.Mutation.unset(),
			});
		} else {
			env.push({
				SDKROOT: tg`${bootstrap.macOsSdk(undefined, host)}/MacOSX.sdk`,
			});
		}
	}

	// Define phases.
	const rustc = tg`${interpreter} ${rustToolchain}/bin/rustc`;
	let prepare = tg`
		export CARGO_HOME=$PWD/cargo_home
		mkdir -p $CARGO_HOME

		export TARGET=$PWD/target
		mkdir -p "$TARGET"

		echo "#!/usr/bin/env sh" > rustc.sh
		echo 'set -eu' >> rustc.sh
		echo 'exec ${rustc} --sysroot ${rustToolchain} "$@"' >> rustc.sh
		chmod +x rustc.sh
		export RUSTC=$PWD/rustc.sh
		`;
	if (arg.test) {
		const rustdoc = tg`${interpreter} ${rustToolchain}/bin/rustdoc`;
		prepare = tg`
			${prepare}
			echo "#!/usr/bin/env sh" > rustdoc.sh
			echo 'set -eu' >> rustdoc.sh
			echo 'exec ${rustdoc} --sysroot ${rustToolchain} "$@"' >> rustdoc.sh
			chmod +x rustdoc.sh
			export RUSTDOC=$PWD/rustdoc.sh
		`;
	}
	if (hostOs === "darwin" && std.triple.os(target) === "linux") {
		const hostFlag = tg`--sysroot ${bootstrap.macOsSdk(undefined, host)}/MacOSX.sdk`;
		const { directory: targetDirectory } = await std.sdk.toolchainComponents({
			env: await std.env.compose(hostToolchain ?? null),
			host: host,
		});
		suffix = tg.Template
			.raw` -target ${standardizedTarget} --sysroot ${directory}/${standardizedTarget}/sysroot`;
		prepare = tg`
			${prepare}
			echo "#!/usr/bin/env sh" > build-cc.sh
			echo 'set -eu' >> build-cc.sh
			echo 'exec ${directory}/bin/clang ${hostFlag} "$@"' >> build-cc.sh
			chmod +x build-cc.sh
			echo "#!/usr/bin/env sh" > target-cc.sh
			echo 'set -eu' >> target-cc.sh
			echo 'exec ${targetDirectory}/bin/clang -target ${standardizedTarget} --sysroot ${targetDirectory}/${standardizedTarget}/sysroot "$@"' >> target-cc.sh
			chmod +x target-cc.sh
			echo "#!/usr/bin/env sh" > build-cxx.sh
			echo 'set -eu' >> build-cxx.sh
			echo 'exec ${directory}/bin/clang++ ${hostFlag} "$@"' >> build-cxx.sh
			chmod +x build-cxx.sh
			export CC=$PWD/build-cc.sh
			export CXX=$PWD/build-cxx.sh
			export CARGO_TARGET_${tripleToEnvVar(standardizedHost, true)}_LINKER=$PWD/build-cc.sh
			export CARGO_TARGET_${tripleToEnvVar(standardizedTarget, true)}_LINKER=$PWD/target-cc.sh
			`;
	}

	const args = [
		tg`--manifest-path ${source}/Cargo.toml`,
		`--target-dir $TARGET`,
		`--target $RUST_TARGET`,
		`--all`,
		`--locked`,
	];
	if (release) {
		args.push(`--release`);
	}
	if (enableTracing) {
		args.push(`--features tracing`);
	}
	if (verbose) {
		args.push("--verbose");
	}

	const build = {
		command: tg`${cargo} build`,
		args,
	};

	const buildType = release ? "/release" : "/debug";
	const items = ["tgcc", "tginstallnametool", "tgld", "tgstrip", "wrap"];
	const install = {
		pre: tg`mkdir -p ${tg.output}/bin`,
		body: tg`
			for item in ${items.join(" ")} ; do
				mv $TARGET/$RUST_TARGET${buildType}/$item ${tg.output}/bin/$item
			done
		`,
	};
	const phases: Record<string, tg.Unresolved<std.phases.PhaseArg>> = {
		prepare,
		build,
		install,
	};
	if (arg.test) {
		phases.check = { command: tg`${cargo} test`, args };
	}

	// Build, optionally test, and install all the crates.
	const crates = await std.phases
		.run({
			utils: "bootstrap",
			cpu: { min: 4 },
			env: std.env.compose(...env),
			phases,
			host: system,
			checksum: "sha256:any",
			memory: { min: 4 * 1024 ** 3 },
			network: true,
			processName: "workspace cargo build",
		})
		.then(tg.Directory.expect);

	// Build the wrapper.
	const wrapper = await tg
		.build(wrapperSrc.build, arg)
		.then(tg.Directory.expect);

	// Combine and return.
	return tg.directory(crates, wrapper);
}

export function mimallocSource() {
	return std.download.fromGithub({
		checksum:
			"sha256:c5ec406ac34006c751200e7e778f88e2a9070819e3f1d4ebbde4f4554ecf0d0b",
		owner: "microsoft",
		repo: "mimalloc",
		source: "tag",
		tag: "v2.3.2",
	});
}

type MimallocArg = {
	env: tg.Unresolved<std.env.Arg>;
	host: string;
};

/** Build mimalloc as a shared library to preload into the musl Rust toolchain, whose allocator serializes the threads that compile codegen units in parallel. */
async function mimalloc(arg: MimallocArg): Promise<tg.File> {
	const source = await mimallocSource();
	return await std.phases
		.run({
			utils: "bootstrap",
			env: arg.env,
			phases: {
				build: tg`cc -O2 -DNDEBUG -DMI_MALLOC_OVERRIDE -fPIC -ftls-model=initial-exec -shared -I${source}/include ${source}/src/static.c -o ${tg.output}`,
			},
			host: arg.host,
			processName: "compile mimalloc",
		})
		.then(tg.File.expect);
}

/* Ensure the passed triples are what we expect, musl on linux and standard for macOS. */
function standardizeTriple(triple: string): string {
	const components = std.triple.components(triple);
	const os = components.os;

	if (os === "darwin") {
		return std.triple.create({
			...components,
			vendor: "apple",
		});
	} else if (os === "linux") {
		return std.triple.create({
			...components,
			vendor: "unknown",
			environment: "musl",
		});
	} else {
		return tg.unreachable();
	}
}

function tripleToEnvVar(triple: string, upcase?: boolean) {
	const allCaps = upcase ?? false;
	let result = triple.replace(/-/g, "_");
	if (allCaps) {
		result = result.toUpperCase();
	}
	return result;
}

export async function test() {
	// Detect the host triple.
	const host = bootstrap.toolchainTriple();

	// Determine the target triple with differing architecture from the host.
	const hostArch = std.triple.arch(host);
	tg.assert(hostArch);

	const nativeWorkspace = await tg.build(workspace, {
		host,
	});

	// Assert the native workspace was built for the host.
	const os = std.triple.os(std.triple.archAndOs(host));
	const nativeWrapper = await nativeWorkspace.get("bin/wrapper.exe");
	tg.File.assert(nativeWrapper);
	const nativeMetadata = await std.file.executableMetadata(nativeWrapper);
	if (os === "linux") {
		std.assert.assertJsonSnapshot(
			nativeMetadata,
			`
			{
				"format": "elf",
				"arch": "${hostArch}"
			}
		`,
		);
		tg.assert(nativeMetadata.format === "elf");
		tg.assert(nativeMetadata.arch === hostArch);
	} else if (os === "darwin") {
		tg.assert(nativeMetadata.format === "mach-o");
		tg.assert(nativeMetadata.arches.includes(hostArch));
	} else {
		return tg.unreachable();
	}
	return nativeWorkspace;
}

export async function testDarwin() {
	const build = std.triple.host();
	if (std.triple.os(build) !== "darwin") {
		console.log("skipped wrap/workspace.tg.ts#testDarwin: requires Darwin");
		return null;
	}
	for (const arch of ["aarch64", "x86_64"]) {
		const host = `${arch}-apple-darwin`;
		const output = await tg.build(workspace, { build, host, release: false });
		for (const name of [
			"tgcc",
			"tginstallnametool",
			"tgld",
			"tgstrip",
			"wrap",
			"wrapper.exe",
		]) {
			const executable = await output.get(`bin/${name}`).then(tg.File.expect);
			const metadata = await std.file.executableMetadata(executable);
			tg.assert(metadata.format === "mach-o");
			tg.assert(metadata.arches.length === 1 && metadata.arches[0] === arch);
		}
	}
	return true;
}

/** Run every Rust unit test and documentation test with the bootstrap toolchain. */
export async function testRust() {
	return tg
		.build(build, {
			host: bootstrap.toolchainTriple(),
			release: false,
			source: std.rustSource,
			test: true,
		})
		.named("workspace Rust tests");
}

export async function testCross(target_?: string) {
	// Detect the host triple.
	const host = std.triple.host();

	// Default to a target triple with a different architecture from the host.
	const hostArch = std.triple.arch(host);
	const targetArch = hostArch === "x86_64" ? "aarch64" : "x86_64";
	const target =
		target_ ??
		std.triple.create({
			arch: targetArch,
			vendor: "unknown",
			os: "linux",
			environment: "gnu",
		});
	if (
		std.triple.os(host) === "darwin" &&
		!(await llvm.canExtractLinuxSysroot(target))
	) {
		console.log(
			`skipped wrap/workspace.tg.ts#testCross: the ${target} sysroot requires a case-sensitive filesystem`,
		);
		return null;
	}
	const crossWorkspace = await tg.build(workspace, {
		build: host,
		host: target,
		release: false,
	});

	// Assert the cross workspace was built for the target.
	const crossWrapper = await crossWorkspace.get("bin/wrapper.exe");
	tg.File.assert(crossWrapper);
	const crossMetadata = await std.file.executableMetadata(crossWrapper);
	tg.assert(crossMetadata.format === "elf");
	tg.assert(crossMetadata.arch === std.triple.arch(target));
	return true;
}

export async function rcodesign(host?: string) {
	const host_ = host ?? std.triple.host();
	let target = undefined;
	const checksums: Record<string, tg.Checksum> = {
		["aarch64-apple-darwin"]:
			"sha256:d1a532150adaf90048260d76359261aa716abafc45c53c5dc18845029184334a",
		["aarch64-unknown-linux-musl"]:
			"sha256:4af92c87ddf52f5f2d1258a3b4e56c7dcb8f1b2468df744976c5f139e031961f",
		["i686-pc-windows-msvc"]:
			"sha256:fd5aeb908f1d3be60f7e372003772f52a6ce4148106d3aaf22aec6861f5d8a5e",
		["macos-universal.tar"]:
			"sha256:d98372d5524226ccf9dc0eda03d4e4f5826182dabb2fc3f2bd303ed9113a748d",
		["x86_64-apple-darwin"]:
			"sha256:14ef11bedd51a8d95eafd767939ae96d5900e5a61511bef75bb21db6e7c74140",
		["x86_64-pc-windows-msvc"]:
			"sha256:54bb500e2da7a8de02fcae0f331d1cac6e6d7173b4281042ff9c528ba3159aaa",
		["x86_64-unknown-linux-musl"]:
			"sha256:dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002",
	};
	if (std.triple.os(host_) === "linux") {
		target = `${std.triple.arch(host_)}-unknown-linux-musl`;
	} else if (std.triple.os(host_) === "darwin") {
		target = `${std.triple.arch(host_)}-apple-darwin`;
	}

	tg.assert(target);
	const checksum = Object.entries(checksums).find(
		([key]) => key === target,
	)?.[1];
	tg.assert(checksum);

	const version = "0.29.0";
	const url = `https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F${version}/apple-codesign-${version}-${target}.tar.gz`;
	const release = await tg
		.download(url, checksum, {
			mode: "extract",
		})
		.then(tg.Directory.expect);
	return release
		.get(`apple-codesign-${version}-${target}/rcodesign`)
		.then(tg.File.expect);
}
