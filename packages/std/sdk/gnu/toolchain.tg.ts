/** This package takes a bootstrap C/C++ compiler and some utilities and canadian-crosses up a sizzling plate of farm-fresh GCC. The output of this package can then be used to build other compilers like LLVM. */

import * as bootstrap from "../../bootstrap.tg.ts";
import * as std from "../../tangram.ts";
import binutils from "./binutils.tg.ts";
import * as dependencies from "../dependencies.tg.ts";
import * as gcc from "./gcc.tg.ts";
import kernelHeaders from "../kernel_headers.tg.ts";
import { constructSysroot } from "../libc.tg.ts";
import * as proxy from "../proxy.tg.ts";

// Bootstrap builds supply their own tools and compiler flags. Keep these flags out of the sysroot and host library builds.
function compilerEnv(
	host: string,
	env: tg.Unresolved<std.env.Arg>,
	fortifySource = false,
) {
	const flags: tg.Args<std.env.Arg> = [];
	std.cc.flags({ host, opt: "3", fortifySource }, flags);
	return std.env.compose(...flags, env);
}

export type ToolchainArg = {
	build?: string;
	env?: std.env.Arg;
	host?: string;
	sdk?: std.sdk.Arg;
	target?: string;
};

/** Construct a complete binutils + libc + gcc toolchain. */
export async function toolchain(arg: ToolchainArg) {
	const { host: host_, target: target_ } = arg;
	const host = std.sdk.canonicalTriple(host_ ?? std.triple.host());
	const target = std.sdk.canonicalTriple(target_ ?? host);

	if (std.triple.os(host) === "darwin") {
		throw new Error("gcc builds are not supported on Darwin hosts");
	}

	// Always build a native toolchain.
	const nativeToolchain = await canadianCross({ host });

	// If only the native toolchain was requested, return it.
	if (host === target) {
		return nativeToolchain;
	}

	// If a cross-target was requested, build the components required using the native toolchain.
	const nativeProxyEnv = await proxy.env({
		toolchain: nativeToolchain,
		build: host,
		host,
	});
	const proxiedNativeToolchain = await std.env.compose(
		nativeToolchain,
		nativeProxyEnv,
		{
			CC: tg.Mutation.setIfUnset("gcc"),
			CXX: tg.Mutation.setIfUnset("g++"),
		},
	);

	// Create a new set of build tools against the new native toolchain.
	const nativeUtils = await tg
		.build(std.utils.env, {
			env: proxiedNativeToolchain,
			host,
		})
		.named("native utils");
	const nativeBuildTools = await tg
		.build(dependencies.buildTools, {
			host,
			buildToolchain: std.env.arg(proxiedNativeToolchain, nativeUtils),
			preset: "toolchain",
		})
		.named("native build tools");
	const nativeBuildEnv = std.env.arg(nativeUtils, nativeBuildTools);

	const { crossGcc } = await crossToolchain({
		build: host, // We've produced a native toolchain, so we can use it to build the cross-toolchain.
		buildToolchain: proxiedNativeToolchain,
		env: nativeBuildEnv,
		host,
		target,
		variant: "stage2_full",
	});

	return crossGcc;
}

type CanadianCrossArg = {
	host?: string;
	env?: std.env.EnvObject;
};

export async function canadianCross(arg?: CanadianCrossArg) {
	const { host: host_, env: env_ } = arg ?? {};
	const host = std.sdk.canonicalTriple(host_ ?? std.triple.host());

	const target = host;
	const build = bootstrap.toolchainTriple(host);
	const bootstrapToolchain = bootstrap.sdk(host);

	// Set up build environment tools. The stages before the C library use only pkg-config, m4, and perl, so they receive only those and do not wait for the remaining build tools.
	const bootstrapUtils = await tg
		.build(std.utils.env, {
			env: bootstrapToolchain,
		})
		.named("bootstrap utils");
	const bootstrapBuildToolchain = std.env.arg(
		bootstrap.toolchainSdk(build),
		bootstrapUtils,
	);
	const bootstrapBuildTools = tg
		.build(dependencies.buildTools, {
			host: build,
			buildToolchain: bootstrapBuildToolchain,
			preset: "toolchain",
		})
		.named("bootstrap build tools");
	const bootstrapInitialBuildTools = tg
		.build(dependencies.buildTools, {
			host: build,
			buildToolchain: bootstrapBuildToolchain,
			m4: true,
			perl: true,
		})
		.named("bootstrap initial build tools");
	const bootstrapBuildEnv = std.env.arg(
		bootstrapUtils,
		bootstrapBuildTools,
		env_ ?? null,
	);
	const bootstrapInitialBuildEnv = std.env.arg(
		bootstrapUtils,
		bootstrapInitialBuildTools,
		env_ ?? null,
	);

	// Create cross-toolchain from build to host.
	const { crossGcc: buildToHostCross, sysroot } =
		await buildToHostCrossToolchain({
			host,
			env: bootstrapBuildEnv,
			initialEnv: bootstrapInitialBuildEnv,
		});

	// Proxy the cross toolchain.
	const crossProxyEnv = await proxy.env({
		toolchain: buildToHostCross,
		build,
		host,
	});

	// Combine the libraries that each linked output needs into one directory, so that the native toolchain references those libraries rather than the cross toolchain.
	const stage1HostSdk = std.env.arg(
		buildToHostCross,
		crossProxyEnv,
		bootstrapUtils,
		bootstrapBuildTools,
		{ TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: "combine" },
		env_ ?? null,
	);

	// Create a native toolchain (host to host).
	const nativeBinutils = await binutils({
		fortifySource: false,
		bootstrap: true,
		env: compilerEnv(host, stage1HostSdk),
		build: host,
		host,
		target,
	});

	// Build a fully native GCC toolchain.
	const nativeGcc = await tg
		.build(gcc.build, {
			bootstrap: true,
			build: host,
			bundledSources: true, // Build gmp/isl/mpfr/mpc inline
			crossNative: true, // Include workaround for configuring target libraries with an unproxied compiler.
			env: compilerEnv(host, stage1HostSdk),
			host,
			sysroot,
			target,
			targetBinutils: nativeBinutils,
			variant: "stage2_full",
		})
		.named("native gcc")
		.then(tg.Directory.expect);

	// Add this toolchain's library directory to the library paths of the programs that the cross toolchain linked, so that the libraries they load at runtime resolve against this toolchain.
	const buildToolchain = await std.env.compose(nativeGcc);
	const libDir = await nativeGcc.get("lib").then(tg.Directory.expect);
	const programs: Record<string, tg.Unresolved<tg.File>> = {};
	for (const name of ["bin", `${target}/bin`, "libexec"]) {
		const directory = await nativeGcc.tryGet(name);
		if (!(directory instanceof tg.Directory)) {
			continue;
		}
		for await (const [path, file] of directory.walk()) {
			if (!(file instanceof tg.File) || !(await file.executable)) {
				continue;
			}
			const metadata = await std.file.tryExecutableMetadata(file);
			if (
				metadata?.format !== "elf" ||
				metadata.interpreter !== undefined ||
				metadata.soname !== undefined
			) {
				continue;
			}
			programs[`${name}/${path}`] = std.wrap.Manifest.tryRead(file).then(
				(manifest) =>
					manifest === undefined
						? file
						: std.wrap(file, {
								build: host,
								buildToolchain,
								host,
								libraryPaths: [{ path: libDir, preserve: true }],
							}),
			);
		}
	}

	// Wrap the C library's programs, which request the system dynamic linker, with this toolchain so that they run in a sandbox.
	const libcBin = await sysroot.tryGet(`${target}/bin`);
	if (!(libcBin instanceof tg.Directory)) {
		return tg.directory(nativeGcc, programs);
	}
	const libraryPaths = [tg`${nativeGcc}/lib`];
	for (const name of Object.keys(await libcBin.entries)) {
		const file = await nativeGcc.tryGet(`bin/${name}`);
		if (!(file instanceof tg.File) || !(await file.executable)) {
			continue;
		}
		const metadata = await std.file.tryExecutableMetadata(file);
		if (metadata?.format !== "elf" || metadata.interpreter === undefined) {
			continue;
		}
		programs[`bin/${name}`] = std.wrap(file, {
			build: host,
			buildToolchain,
			host,
			libraryPaths,
		});
	}

	return tg.directory(nativeGcc, programs);
}

export async function buildToHostCrossToolchain(
	arg?: Pick<CrossToolchainArg, "env" | "host" | "initialEnv">,
) {
	const { host: host_, env, initialEnv } = arg ?? {};
	const host = std.sdk.canonicalTriple(host_ ?? std.triple.host());
	const build = bootstrap.toolchainTriple(host);
	const buildToolchain = bootstrap.toolchainSdk(build);

	// Create cross-toolchain from build to host.
	return crossToolchain({
		build,
		buildToolchain,
		...std.args.optional("env", env),
		...std.args.optional("initialEnv", initialEnv),
		host: build,
		target: host,
		variant: "stage1_limited",
	});
}

export type CrossToolchainArg = {
	build?: string;
	/** The compiler for the build triple. Separated from the other env to allow dropping this compiler partway through the build. */
	buildToolchain?: tg.Unresolved<std.env.Arg>;
	/** Additional utilities. */
	env?: tg.Unresolved<std.env.Arg>;
	host?: string;
	/** Additional utilities for the stages before the C library: the host libraries, the target binutils, the Linux headers, and the initial compiler. Defaults to `env`. It is resolved separately from `env`, so these stages do not wait for `env`. */
	initialEnv?: tg.Unresolved<std.env.Arg>;
	sdk?: std.sdk.Arg;
	source?: tg.Directory;
	target: string;
	variant?: gcc.Variant;
};

export async function crossToolchain(arg: CrossToolchainArg) {
	const { env: env_, initialEnv: initialEnv_ = env_, ...rest } = arg;
	const {
		buildToolchain,
		build: build_,
		host: host_,
		sdk,
		target: target_,
		variant = "stage2_full",
	} = await tg.resolve(rest);

	const host = host_ ?? std.triple.host();
	const buildTriple = build_ ?? host;
	const target = target_ ?? host;

	// Produce the binutils for building the cross-toolchain.
	const hostLibraries = await tg
		.build(dependencies.hostLibraries, {
			host,
			buildToolchain: std.env.compose(
				buildToolchain ?? null,
				initialEnv_ ?? null,
			),
			preset: "gcc",
		})
		.named("host libraries");
	const buildEnv = std.env.compose(
		env_ ?? null,
		buildToolchain ?? null,
		hostLibraries,
	);

	const targetBinutils = binutils({
		bootstrap: true,
		build: buildTriple,
		env: compilerEnv(
			host,
			std.env.compose(
				initialEnv_ ?? null,
				buildToolchain ?? null,
				hostLibraries,
			),
		),
		host,
		target,
	});

	const binutilsEnv = std.env.compose(
		env_ ?? null,
		targetBinutils,
		hostLibraries,
	);

	const sysroot = await buildSysroot({
		build: buildTriple,
		...std.args.optional("buildToolchain", buildToolchain),
		env: binutilsEnv,
		host: target,
		initialEnv: std.env.compose(
			initialEnv_ ?? null,
			targetBinutils,
			hostLibraries,
		),
		...(sdk !== undefined ? { sdk } : {}),
		targetBinutils,
	});

	// Produce a toolchain containing the sysroot and a cross-compiler.
	const crossGcc = await tg
		.build(gcc.build, {
			bootstrap: true,
			build: buildTriple,
			env: compilerEnv(
				host,
				buildEnv,
				variant !== "stage2_full" && host === target,
			),
			host,
			...std.args.optional("sdk", sdk),
			sysroot,
			target,
			targetBinutils,
			variant,
		})
		.named("cross gcc");

	return {
		crossGcc,
		sysroot,
	};
}

export type BuildSysrootArg = {
	build?: string;
	// This is kept separate from the remaining env to avoid passing it in to the libc build.
	buildToolchain?: tg.Unresolved<std.env.Arg>;
	env?: tg.Unresolved<std.env.Arg>;
	host?: string;
	/** Additional utilities for the Linux headers and the initial compiler. Defaults to `env`. It is resolved separately from `env`, so these stages do not wait for `env`. */
	initialEnv?: tg.Unresolved<std.env.Arg>;
	sdk?: std.sdk.Arg;
	targetBinutils?: tg.Unresolved<tg.Directory>;
};

export async function buildSysroot(arg: BuildSysrootArg) {
	const { env, initialEnv = env, ...rest } = arg;
	const {
		build: build_,
		buildToolchain,
		targetBinutils: targetBinutils_,
		host: host_,
		sdk,
	} = await tg.resolve(rest);

	const host = host_ ?? std.triple.host();
	const buildTriple = build_ ?? host;
	const target = host;

	const buildEnv = std.env.compose(initialEnv ?? null, buildToolchain ?? null);
	const targetBinutils =
		targetBinutils_ ??
		(await binutils({
			bootstrap: true,
			build: buildTriple,
			env: compilerEnv(host, buildEnv),
			host,
			...std.args.optional("sdk", sdk),
			target,
		}));

	// Produce the linux headers.
	const linuxHeaders = await tg.directory({
		include: await kernelHeaders({
			sdk: "none",
			build: buildTriple,
			env: buildEnv,
			host: target,
			...std.args.optional("sdk", sdk),
		}),
	});

	// THe initial GCC needs a sysroot containing the Linux headers only.
	const sysroot = await tg.directory({
		[target]: linuxHeaders,
	});

	// Produce the initial gcc required to build the standard C library.
	const initialGccDir = await tg
		.build(gcc.build, {
			bootstrap: true,
			build: buildTriple,
			env: compilerEnv(buildTriple, buildEnv, buildTriple === target),
			host: buildTriple,
			...std.args.optional("sdk", sdk),
			sysroot,
			target,
			targetBinutils,
			variant: "stage1_bootstrap",
		})
		.named("initial gcc");

	// Produce a combined directory containing the correct C library for the host and the Linux headers.
	return constructSysroot({
		sdk: "none",
		build: buildTriple,
		host,
		linuxHeaders,
		env: std.env.compose(env ?? null, initialGccDir),
		...(sdk !== undefined ? { sdk } : {}),
	});
}

export async function extractSysroot(hostArg?: string) {
	const host = hostArg ?? std.triple.host();
	const fullToolchain = await canadianCross({ host });
	const include = fullToolchain.get("include").then(tg.Directory.expect);
	const lib = fullToolchain.get("lib").then(tg.Directory.expect);
	const filtered = await tg.directory({ include, lib });
	return filtered;
}

export async function extractSysrootGlibc() {
	const detectedHost = std.triple.host();
	const triple = std.triple.normalize(
		std.triple.create(detectedHost, { environment: "gnu" }),
	);
	return await extractSysroot(triple);
}

export async function extractSysrootMusl() {
	const detectedHost = std.triple.host();
	const triple = std.triple.normalize(
		std.triple.create(detectedHost, { environment: "musl" }),
	);
	return await extractSysroot(triple);
}

/** Check the flags given to bootstrap GCC and binutils without building either toolchain. */
export async function testCompilerEnv() {
	for (const host of [
		"x86_64-unknown-linux-gnu",
		"aarch64-unknown-linux-gnu",
	]) {
		const env = await compilerEnv(host, null);
		const expected = await std.env.compose(
			std.cc.env({
				host,
				sdk: "none",
				opt: "3",
				fortifySource: false,
			}),
		);
		for (const key of ["CFLAGS", "CXXFLAGS", "LDFLAGS"]) {
			const actual = await std.env.getKey({ env, key });
			const standard = await std.env.getKey({ env: expected, key });
			tg.assert(
				actual.components.join("") === standard.components.join(""),
				`the bootstrap ${key} for ${host} must match the standard compiler flags`,
			);
		}
	}
	return true;
}

export async function testCanadianCross() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log(
			"skipped sdk/gnu/toolchain.tg.ts#testCanadianCross: requires Linux",
		);
		return null;
	}

	const toolchainDir = await canadianCross();
	return toolchainDir;
}

export async function testCross() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk/gnu/toolchain.tg.ts#testCross: requires Linux");
		return null;
	}

	const host = std.triple.host();
	const hostArch = std.triple.arch(host);
	const targetArch = hostArch === "x86_64" ? "aarch64" : "x86_64";
	const target = std.triple.create(host, { arch: targetArch });
	const dir = await toolchain({ host, target });
	return dir;
}

export async function testCrossMips() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log(
			"skipped sdk/gnu/toolchain.tg.ts#testCrossMips: requires Linux",
		);
		return null;
	}

	const host = std.triple.host();
	const target = "mips-unknown-linux-gnu";
	const dir = await toolchain({ host, target });
	return dir;
}

export async function testCrossRpi() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk/gnu/toolchain.tg.ts#testCrossRpi: requires Linux");
		return null;
	}

	const host = std.triple.host();
	const target = "armv7l-linux-gnueabihf";
	const dir = await toolchain({ host, target });
	return dir;
}
