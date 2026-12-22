/** This module provides environments ready to produce Tangram-wrapped executables from C and C++ code. */

import * as bootstrap from "./bootstrap.tg.ts";
import binutils from "./sdk/gnu/binutils.tg.ts";
import * as gnu from "./sdk/gnu.tg.ts";
import * as libc from "./sdk/libc.tg.ts";
import type { GlibcVersion } from "./sdk/libc/glibc.tg.ts";
import * as llvm from "./sdk/llvm.tg.ts";
import mold from "./sdk/mold.tg.ts";
import * as proxy from "./sdk/proxy.tg.ts";
import * as std from "./tangram.ts";

export * as cmake from "./sdk/cmake.tg.ts";
export * as dependencies from "./sdk/dependencies.tg.ts";
export * as mold from "./sdk/mold.tg.ts";
export * as ninja from "./sdk/ninja.tg.ts";
export * as kernelHeaders from "./sdk/kernel_headers.tg.ts";
export * as gnu from "./sdk/gnu.tg.ts";
export * as llvm from "./sdk/llvm.tg.ts";
export * as proxy from "./sdk/proxy.tg.ts";

/** An SDK combines a compiler, a linker, a libc, and a set of basic utilities.
 * Normalizes variadic args and delegates to pre-built release SDKs when the
 * resolved arguments match platform defaults, enabling remote cache hits. */
export async function sdk(
	...args: tg.Args<sdk.ArgObject>
): Promise<tg.Directory> {
	const resolved = await sdk.arg(...args);
	const sources =
		typeof resolved.toolchain === "string"
			? tg
					.build(std.prefetchSources, resolved.host)
					.named("std source prefetch")
			: undefined;
	let output: tg.Unresolved<tg.Directory> | undefined;

	// Delegate to pre-built SDKs when args match defaults for remote cache hits.
	const detectedHost = sdk.canonicalTriple(std.triple.host());
	if (resolved.host === detectedHost && sdk.isDefaultArgs(resolved)) {
		if (resolved.target === detectedHost) {
			output = tg.build(std.buildSdk);
		}
		if (output === undefined && std.triple.os(detectedHost) === "linux") {
			const arch = std.triple.arch(detectedHost);
			const crossArch = arch === "x86_64" ? "aarch64" : "x86_64";
			const expectedCross = sdk.canonicalTriple(`${crossArch}-linux`);
			if (resolved.target === expectedCross) {
				output = tg.build(std.buildCrossSdk);
			}
		}
	}

	output ??= tg.build(sdkInner, resolved);
	const [result] = await Promise.all([output, sources]);
	return result;
}

/** Inner SDK implementation. Takes already-resolved, canonical arguments so
 * the build ID is stable across all callers. */
export async function sdkInner(...args: tg.Args<sdk.ResolvedArg>) {
	const {
		embedWrapper,
		host,
		proxyCompiler,
		proxyInstallNameTool,
		proxyLinker,
		proxyStrip,
		target,
		toolchain: toolchain_,
		linker,
	} = await tg.Args.apply<
		sdk.ResolvedArg,
		tg.ValueOrMaybeMutationMap<sdk.ResolvedArg>,
		sdk.ResolvedArg
	>({
		args,
		map: async (a) => a,
		// Every argument is already resolved, so each required field is replaced by
		// the last argument that provides it.
		reduce: {
			host: "set",
			proxyCompiler: "set",
			proxyInstallNameTool: "set",
			proxyLinker: "set",
			proxyStrip: "set",
			target: "set",
			toolchain: "set",
		},
	});
	const hostOs = std.triple.os(host);

	// Determine host toolchain.
	let toolchain: tg.Directory | undefined = undefined;
	if (toolchain_ === "gnu") {
		if (hostOs === "darwin") {
			throw new Error(`The GCC toolchain is not available on macOS`);
		}
		toolchain = await tg
			.build(gnu.toolchain, { host, target })
			.named("gnu toolchain");
	} else if (toolchain_ === "llvm") {
		let arg: llvm.LLVMArg = { host, target };
		toolchain = await tg.build(llvm.toolchain, arg).named("llvm toolchain");

		// Clang searches beside the driver before PATH, so only supply the default linker name when the proxy is disabled.
		if (
			!proxyLinker &&
			hostOs === "linux" &&
			std.triple.os(target) === "linux"
		) {
			const prefix = host === target ? "" : `${target}-`;
			toolchain = await tg.directory(toolchain, {
				[`bin/${prefix}ld`]: tg.symlink("ld.lld"),
			});
		}
	} else {
		toolchain = toolchain_;
	}
	tg.assert(toolchain);

	const { flavor } = await std.sdk.toolchainComponents({
		env: await std.env.compose(toolchain),
		host,
		target,
	});

	// Swap linker if requested.
	let linkerExe: tg.File | tg.Symlink | tg.Template | undefined = undefined;
	if (linker) {
		if (linker instanceof tg.Symlink || linker instanceof tg.File) {
			linkerExe = linker;
		} else {
			switch (linker) {
				case "bfd": {
					if (flavor === "llvm") {
						const binutilsDir = await tg
							.build(binutils, { host })
							.named("binutils");
						linkerExe = tg.File.expect(await binutilsDir.get("bin/ld"));
					}
					break;
				}
				case "lld": {
					if (flavor === "gnu") {
						linkerExe = await llvm.lld({ host });
					}
					break;
				}
				case "mold": {
					const moldArtifact = await tg.build(mold, { host }).named("mold");
					linkerExe = tg.File.expect(await moldArtifact.get("bin/mold"));
					break;
				}
			}
		}
	}

	// Proxy the host toolchain.
	let proxyArg: proxy.Arg = {
		compiler: proxyCompiler,
		...(embedWrapper !== undefined ? { embedWrapper } : {}),
		installNameTool: proxyInstallNameTool,
		linker: proxyLinker,
		strip: proxyStrip,
		toolchain: toolchain,
		build: host,
		host: target,
	};
	if (linkerExe) {
		proxyArg = { ...proxyArg, linkerExe };
	}
	if (linker === "mold") {
		proxyArg = { ...proxyArg, linkerName: "mold" };
	}
	const proxiedSdk = await tg.build(proxy.env, proxyArg).named("proxy sdk");
	if (hostOs !== "darwin") {
		return proxiedSdk;
	}
	return await tg.directory(proxiedSdk, { "bin/sw_vers": swVers() });
}

/** Provide the `sw_vers` that macOS build systems probe, since the sandbox denies the real one. It reports the deployment target rather than the version of the machine running the build, so the answer stays identical everywhere. */
const swVers = () => {
	const version = sdk.macOsDeploymentTarget;
	const script = [
		`#!/bin/sh`,
		`case "$1" in`,
		`\t-productName) echo "macOS" ;;`,
		`\t-productVersion) echo "${version}" ;;`,
		`\t"") printf 'ProductName:\\tmacOS\\nProductVersion:\\t${version}\\n' ;;`,
		`\t*) echo "sw_vers: the Tangram shim does not implement $1" >&2; exit 1 ;;`,
		`esac`,
		``,
	].join("\n");
	return tg.file(script, { executable: true });
};

export namespace sdk {
	/** The minimum macOS version that produced binaries should support. */
	export const macOsDeploymentTarget = "14.0";

	/** Options for exporting native executables without a Tangram wrapper or artifact dependencies. */
	export type UnwrappedArg = {
		/** The glibc version to link against on GNU/Linux. Defaults to the SDK's libc. */
		glibcVersion?: GlibcVersion;

		/** The names of shared libraries that the executable may require in addition to the system libraries, such as `libfdb_c.so`, which the caller provides where the executable runs. */
		libraries?: Array<string>;
	};

	/** Get the target compiler and linker options for an executable that uses system libraries without a Tangram wrapper. `compileArgs` select the headers of the deployment libc, and `args` and `libraryPaths` link against it. */
	export async function unwrapped(
		arg: UnwrappedArg & { host?: string; target?: string } = {},
	) {
		const host = canonicalTriple(arg.host ?? std.triple.host());
		const target = canonicalTriple(arg.target ?? host);
		tg.assert(
			host === canonicalTriple(std.triple.host()),
			"unwrapped builds must run on their host",
		);
		// A Linux target links against a deployment sysroot. A macOS target needs no options, because its compiler driver already selects the macOS SDK and the deployment target.
		const args: Array<tg.Template> = [];
		const compileArgs: Array<tg.Template> = [];
		const libraryPaths: Array<tg.Directory> = [];
		if (std.triple.os(target) === "linux") {
			// Request the system dynamic linker for a glibc target. A musl compiler already requests it for a dynamic executable and requests none for a static one, which the flag would give an interpreter, because it overrides the `--no-dynamic-linker` of a static position-independent link.
			if (std.triple.environment(target) !== "musl") {
				args.push(
					await tg`-Wl,--dynamic-linker,${libc.interpreterPath(target)}`,
				);
			}
			if (std.triple.environment(target) !== "musl" && arg.glibcVersion) {
				// Build the deployment sysroot with its own native build tools.
				const env = std.dependencies.buildTools({
					host,
					pkgConfig: false,
					python: true,
				});

				// Keep the existing compiler's target prefix when selecting the deployment libc.
				const deploymentTarget = std.triple.stripVersions(target);

				// Include the Linux headers, so that code compiled against the deployment libc finds every system header in the sysroot.
				const sysroot = await libc
					.constructSysroot({
						build: host,
						env,
						glibcVersion: arg.glibcVersion,
						host: deploymentTarget,
					})
					.then((directory) => directory.get(deploymentTarget))
					.then(tg.Directory.expect);
				args.push(await tg`--sysroot=${sysroot}`);
				compileArgs.push(await tg`--sysroot=${sysroot}`);
				// Search the deployment headers before a cross compiler's tool directory, which holds the SDK's libc headers and which GCC searches regardless of the sysroot.
				if (host !== target) {
					compileArgs.push(await tg`-isystem ${sysroot}/include`);
				}
				libraryPaths.push(await sysroot.get("lib").then(tg.Directory.expect));
			}
		}

		return { args, compileArgs, libraryPaths };
	}

	/**
	 * The `sdk` field of a builder argument.
	 *
	 * Either arguments for the SDK, or `"none"` to add no toolchain, no build tools, and no standard utilities, in which case `env` must provide everything the build needs. `"none"` is what the bootstrap chain uses, because the tools a managed SDK depends on do not exist yet at that point.
	 *
	 * `std.sdk` itself takes an `ArgObject`, because `"none"` says not to build an SDK at all rather than how to build one.
	 */
	export type Arg = ArgObject | "none";

	/** The argument object of a builder `sdk` field, or undefined when the field asks for no SDK or gives no arguments. Use this to inspect an `sdk` field that may be `"none"`. */
	export const argObject = (sdk?: Arg | null): ArgObject | undefined =>
		sdk === undefined || sdk === null || sdk === "none" ? undefined : sdk;

	/**
	 * Merge two builder `sdk` fields, with `b` taking precedence.
	 *
	 * This is the reducer for the `sdk` key. Two argument sets merge. `"none"` is not an argument set, so it replaces whatever came before it, and a later argument set replaces an earlier `"none"`.
	 *
	 * Following the argument convention, an absent field contributes nothing and a null field clears back to the default, which each builder supplies for itself. A null therefore means "use the default SDK", not "use no SDK".
	 */
	export async function mergeArg(
		a?: Arg | null,
		b?: Arg | null,
	): Promise<Arg | undefined> {
		if (b === undefined) {
			return a ?? undefined;
		}
		if (b === null) {
			return undefined;
		}
		if (a === undefined || a === null || a === "none" || b === "none") {
			return b;
		}

		// Apply defaults only after the builder has merged the inherited options and selected its target.
		return { ...a, ...b };
	}

	export type ArgObject = {
		embedWrapper?: boolean;
		/** The machine this SDK will compile on. */
		host?: string | null;
		/** An alternate linker to use. */
		linker?: LinkerKind | null;
		/** Use the compiler proxy? Default: false. */
		proxyCompiler?: boolean;
		/** Use the `install_name_tool` proxy when both the host and target run macOS? Default: true. */
		proxyInstallNameTool?: boolean;
		/** Use the linker proxy? Default: true. */
		proxyLinker?: boolean;
		/** Use the strip proxy? Default: true. */
		proxyStrip?: boolean;
		/** The machine this SDK produces executables for. */
		target?: string | null;
		/** Env containing the compiler. If not provided, will default to a native GCC toolchain. */
		toolchain?: sdk.ToolchainKind | null;
	};

	export async function arg(...args: tg.Args<ArgObject | null>) {
		let {
			embedWrapper,
			host: host_,
			linker,
			proxyCompiler = false,
			proxyInstallNameTool = true,
			proxyLinker = true,
			proxyStrip = true,
			target,
			toolchain: toolchain_,
		} = await tg.Args.apply<
			sdk.ArgObject | null,
			tg.MaybeMutationMap<sdk.ArgObject>,
			sdk.ArgObject
		>({
			args,
			map: async (arg) => {
				if (arg === undefined || arg === null) {
					return {};
				} else {
					return arg;
				}
			},
			reduce: {},
		});

		// Obtain host and targets.
		let host = host_ ?? std.triple.host();
		const hostOs = std.triple.os(host);

		if (hostOs === "darwin" && linker && linker !== "lld") {
			throw new Error(`Alternate linkers are only available for Linux hosts.`);
		}

		// If no target is set, the target is the host.
		if (!target) {
			target = host;
		}

		validateCrossTarget({ host, target });

		// A Linux host targets macOS only with the LLVM toolchain and produces unwrapped Mach-O outputs, because Tangram cannot yet wrap Mach-O outputs on a Linux build machine. The proxies are therefore always off.
		if (hostOs === "linux" && std.triple.os(target) === "darwin") {
			if (toolchain_ === "gnu") {
				throw new Error(
					`The GNU toolchain cannot target ${target}. Use the LLVM toolchain to target macOS from a Linux host.`,
				);
			}
			if (linker !== undefined && linker !== null && linker !== "lld") {
				throw new Error(
					`Alternate linkers are not available when targeting ${target} from a Linux host.`,
				);
			}
			if (toolchain_ === undefined || toolchain_ === null) {
				toolchain_ = "llvm";
			}
			linker = undefined;
			embedWrapper = undefined;
			proxyCompiler = false;
			proxyLinker = false;
			proxyStrip = false;
		}

		// Set the default toolchain if not provided.
		if (toolchain_ === undefined || toolchain_ === null) {
			toolchain_ = hostOs === "darwin" ? "llvm" : "gnu";
		}

		// If we're building our own toolchain, canonicalize the host and targets.
		if (toolchain_ === "gnu" || toolchain_ === "llvm") {
			host = sdk.canonicalTriple(host);
			target = sdk.canonicalTriple(target);
		}

		return {
			host,
			proxyCompiler,
			proxyInstallNameTool,
			proxyLinker,
			proxyStrip,
			target,
			toolchain: toolchain_,
			...(embedWrapper !== undefined ? { embedWrapper } : {}),
			...std.args.optional("linker", linker),
		};
	}

	///////// QUERIES

	type ProvidesToolchainArg = {
		env: std.env.EnvObject;
		host?: string | null;
		target?: string | null;
	};

	function requiredCompilerComponents(os: string, flavor: "gnu" | "llvm") {
		const cc = flavor === "llvm" ? "clang" : "gcc";
		const cxx = flavor === "llvm" ? "clang++" : "g++";
		const ld = os === "linux" && flavor === "llvm" ? "ld.lld" : "ld";
		return [cc, cxx, ld];
	}

	const requiredUtils = ["ar", "nm", "ranlib", "strip"];

	/** Assert that an env provides an toolchain. */
	export async function assertProvidesToolchain(arg: ProvidesToolchainArg) {
		const { env, host: host_, target: target_ } = arg;

		const llvm = await std.env.provides({ env, names: ["clang"] });

		const host = canonicalTriple(host_ ?? std.triple.host());
		const target = canonicalTriple(target_ ?? host);
		const os = std.triple.os(target);
		const isCross = host !== target;
		const compilerComponents = requiredCompilerComponents(
			os,
			llvm ? "llvm" : "gnu",
		);

		// For cross-compilation, require prefixed tools from either flavor.
		if (isCross) {
			const targetPrefix = `${target}-`;
			await std.env.assertProvides({
				env,
				names: requiredUtils.map((name) => `${targetPrefix}${name}`),
			});
			await std.env.assertProvides({
				env,
				names: compilerComponents.map((name) => `${targetPrefix}${name}`),
			});
		} else {
			// For native, try without prefix first, then with prefix
			try {
				await std.env.assertProvides({
					env,
					names: requiredUtils,
				});
				await std.env.assertProvides({
					env,
					names: compilerComponents,
				});
			} catch {
				// If unprefixed fails, try with prefix
				const targetPrefix = `${target}-`;
				await std.env.assertProvides({
					env,
					names: requiredUtils.map((name) => `${targetPrefix}${name}`),
				});
				await std.env.assertProvides({
					env,
					names: compilerComponents.map((name) => `${targetPrefix}${name}`),
				});
			}
		}
		return true;
	}

	/** Determine whether an env provides an toolchain. */
	export async function providesToolchain(
		arg: ProvidesToolchainArg,
	): Promise<boolean> {
		const { env, host: host_, target: target_ } = arg;
		const host = canonicalTriple(host_ ?? std.triple.host());
		const target = canonicalTriple(target_ ?? host);
		const os = std.triple.os(target);
		const isCross = host !== target;
		const llvm = await std.env.provides({ env, names: ["clang"] });

		const compilerComponents = requiredCompilerComponents(
			os,
			llvm ? "llvm" : "gnu",
		);

		// For cross-compilation, require prefixed tools
		if (isCross) {
			const targetPrefix = `${target}-`;
			return std.env.provides({
				env,
				names: compilerComponents.map((name) => `${targetPrefix}${name}`),
			});
		} else {
			// For native, try without prefix first
			const hasUnprefixed = await std.env.provides({
				env,
				names: compilerComponents,
			});
			if (hasUnprefixed) {
				return true;
			}

			// Try with prefix as fallback
			const targetPrefix = `${target}-`;
			return std.env.provides({
				env,
				names: compilerComponents.map((name) => `${targetPrefix}${name}`),
			});
		}
	}

	/** Locate the C and C++ compilers, linker, and ld.so from a toolchain. */
	export async function toolchainComponents(
		arg?: ToolchainEnvArg,
	): Promise<ToolchainComponents> {
		const { env, host: host_, target: targetTriple } = arg ?? {};

		if (env === undefined) {
			throw new Error("No environment provided.");
		}

		// Make sure we have a toolchain.
		await sdk.assertProvidesToolchain({
			env,
			host: host_ ?? null,
			target: targetTriple ?? null,
		});

		const host = await determineToolchainHost({
			env,
			host: host_ ?? null,
			target: targetTriple ?? null,
		});
		const os = std.triple.os(host);
		const target = targetTriple ?? host;
		const detectedHost = std.triple.host();
		const host__ = host_ ?? detectedHost;
		const standardizedHost = std.sdk.canonicalTriple(host__);
		const isCross = isCrossCompilation(
			standardizedHost,
			std.sdk.canonicalTriple(target),
		);

		// Detect compilers and determine flavor and prefix
		const compilerInfo = await detectCompilers(env, os, target, isCross);

		// Get toolchain directory and create symlinks
		const directory = await getToolchainDirectory(
			env,
			compilerInfo,
			compilerInfo.targetPrefix,
		);
		const { cc, cxx, fortran } = await createCompilerSymlinks(
			directory,
			compilerInfo,
			compilerInfo.targetPrefix,
		);

		// Locate linker
		const ld = await locateLinker(
			directory,
			env,
			os,
			std.triple.os(target),
			compilerInfo.flavor,
			compilerInfo.targetPrefix,
		);

		// Locate dynamic interpreter and lib directory
		const { ldso, libDir } = await locateDynamicComponents(
			directory,
			os,
			target,
			isCross,
		);

		// Locate strip utility
		const stripName = compilerInfo.targetPrefix
			? `${compilerInfo.targetPrefix}strip`
			: "strip";
		const strip = await std.env.which({ env, name: stripName });

		return {
			cc,
			cxx,
			...(fortran !== undefined ? { fortran } : {}),
			directory,
			flavor: compilerInfo.flavor,
			host,
			ld,
			ldso,
			libDir,
			strip,
			target,
		};
	}

	type CompilerInfo = {
		cc: tg.File | tg.Symlink;
		cxx: tg.File | tg.Symlink;
		fortran?: tg.File | tg.Symlink;
		flavor: sdk.ToolchainFlavor;
		targetPrefix: string;
	};

	function isCrossCompilation(
		standardizedHost: string,
		target: string,
	): boolean {
		return (
			std.triple.arch(standardizedHost) !== std.triple.arch(target) ||
			std.triple.os(standardizedHost) !== std.triple.os(target) ||
			std.triple.environment(standardizedHost) !==
				std.triple.environment(target)
		);
	}

	async function detectCompilers(
		env: any,
		os: string,
		target: string,
		isCross: boolean,
	): Promise<CompilerInfo> {
		const preferredFlavor: "gnu" | "llvm" = os === "linux" ? "gnu" : "llvm";

		// For cross-compilation, require prefixed tools, from either flavor.
		if (isCross) {
			const targetPrefix = `${target}-`;
			const fallbackFlavor = preferredFlavor === "gnu" ? "llvm" : "gnu";
			const result =
				(await tryDetectCompilerFlavor(env, preferredFlavor, targetPrefix)) ??
				(await tryDetectCompilerFlavor(env, fallbackFlavor, targetPrefix));
			if (!result) {
				throw new Error(
					`No suitable cross-compiler found for ${target} (tried both GNU and LLVM toolchains)`,
				);
			}
			return { ...result, targetPrefix };
		}

		// For native compilation, try without prefix first, then with prefix.
		let result = await tryDetectCompilerFlavor(env, preferredFlavor, "");
		if (result) {
			return { ...result, targetPrefix: "" };
		}

		// Try with prefix.
		const targetPrefix = `${target}-`;
		result = await tryDetectCompilerFlavor(env, preferredFlavor, targetPrefix);
		if (result) {
			return { ...result, targetPrefix };
		}

		// Fall back to other flavor without prefix.
		const fallbackFlavor: "gnu" | "llvm" =
			preferredFlavor === "gnu" ? "llvm" : "gnu";
		result = await tryDetectCompilerFlavor(env, fallbackFlavor, "");
		if (result) {
			return { ...result, targetPrefix: "" };
		}

		// Try fallback flavor with prefix.
		result = await tryDetectCompilerFlavor(env, fallbackFlavor, targetPrefix);
		if (result) {
			return { ...result, targetPrefix };
		}

		// Try fallback with prefix.
		result = await tryDetectCompilerFlavor(env, fallbackFlavor, targetPrefix);
		if (result) {
			return { ...result, targetPrefix };
		}

		throw new Error(
			`No suitable compiler found (tried both GNU and LLVM toolchains)`,
		);
	}

	async function tryDetectCompilerFlavor(
		env: std.env.EnvObject,
		flavor: "gnu" | "llvm",
		targetPrefix: string,
	): Promise<Omit<CompilerInfo, "targetPrefix"> | undefined> {
		if (flavor === "gnu") {
			return await tryDetectGnuCompilers(env, targetPrefix);
		} else {
			return await tryDetectLlvmCompilers(env, targetPrefix);
		}
	}

	async function tryDetectGnuCompilers(
		env: std.env.EnvObject,
		targetPrefix: string,
	): Promise<Omit<CompilerInfo, "targetPrefix"> | undefined> {
		const gcc = await std.env.tryWhich({ env, name: `${targetPrefix}gcc` });
		if (!gcc) {
			return undefined;
		}

		const gxx = await std.env.tryWhich({ env, name: `${targetPrefix}g++` });
		if (!gxx) {
			throw new Error(`Found ${targetPrefix}gcc but not ${targetPrefix}g++.`);
		}

		const gfortran = await std.env.tryWhich({
			env,
			name: `${targetPrefix}gfortran`,
		});

		return {
			cc: gcc,
			cxx: gxx,
			...(gfortran !== undefined ? { fortran: gfortran } : {}),
			flavor: "gnu",
		};
	}

	async function tryDetectLlvmCompilers(
		env: std.env.EnvObject,
		targetPrefix: string,
	): Promise<Omit<CompilerInfo, "targetPrefix"> | undefined> {
		const clang = await std.env.tryWhich({ env, name: `${targetPrefix}clang` });
		if (!clang) {
			return undefined;
		}

		const clangxx = await std.env.tryWhich({
			env,
			name: `${targetPrefix}clang++`,
		});
		if (!clangxx) {
			throw new Error(
				`Found ${targetPrefix}clang but not ${targetPrefix}clang++.`,
			);
		}

		return {
			cc: clang,
			cxx: clangxx,
			flavor: "llvm",
		};
	}

	async function getToolchainDirectory(
		env: std.env.EnvObject,
		compilerInfo: CompilerInfo,
		targetPrefix?: string,
	): Promise<tg.Directory> {
		const compilerName = compilerInfo.flavor === "gnu" ? "gcc" : "clang";

		const directory = await std.env.whichArtifact({
			name: `${targetPrefix}${compilerName}`,
			env,
		});
		if (!directory) {
			throw new Error("Unable to find toolchain directory.");
		}

		return directory;
	}

	async function createCompilerSymlinks(
		directory: tg.Directory,
		compilerInfo: CompilerInfo,
		targetPrefix: string,
	): Promise<{
		cc: tg.Symlink;
		cxx: tg.Symlink;
		fortran?: tg.Symlink;
	}> {
		const [ccName, cxxName] =
			compilerInfo.flavor === "gnu" ? ["gcc", "g++"] : ["clang", "clang++"];
		const compiler = `${targetPrefix}${ccName}`;
		const cxxCompiler = `${targetPrefix}${cxxName}`;

		const cc = await tg.symlink(tg`${directory}/bin/${compiler}`);
		const cxx = await tg.symlink(tg`${directory}/bin/${cxxCompiler}`);

		let fortran;
		if (compilerInfo.fortran) {
			fortran = await tg.symlink(tg`${directory}/bin/${targetPrefix}gfortran`);
		}

		return { cc, cxx, ...(fortran !== undefined ? { fortran } : {}) };
	}

	async function locateLinker(
		directory: tg.Directory,
		env: std.env.EnvObject,
		hostOs: string,
		targetOs: string,
		flavor: sdk.ToolchainFlavor,
		targetPrefix: string,
	): Promise<tg.Symlink> {
		const linkerName = getLinkerName(hostOs, targetOs, flavor, targetPrefix);

		// Try to find linker in toolchain directory first
		const foundLd = await directory.tryGet(`bin/${linkerName}`);
		if (foundLd) {
			return await tg.symlink(tg`${directory}/bin/${linkerName}`);
		}

		// Fall back to PATH search
		const ldDir = await std.env.whichArtifact({ env, name: linkerName });
		if (ldDir) {
			return await tg.symlink(tg`${ldDir}/bin/${linkerName}`);
		}

		throw new Error(`Could not find ${linkerName}`);
	}

	function getLinkerName(
		hostOs: string,
		targetOs: string,
		flavor: "gnu" | "llvm",
		targetPrefix: string,
	): string {
		// The Linux-to-Darwin LLVM toolchain provides `ld64.lld` under the prefixed name.
		if (hostOs === "linux" && targetOs === "darwin") {
			return `${targetPrefix}ld`;
		}

		if (hostOs === "darwin") {
			return "ld";
		}

		return flavor === "gnu" ? `${targetPrefix}ld` : "ld.lld";
	}

	async function locateDynamicComponents(
		directory: tg.Directory,
		os: string,
		target: string,
		isCross: boolean,
	): Promise<{ ldso?: tg.File; libDir: tg.Directory }> {
		if (os === "darwin") {
			return await locateDarwinComponents(directory, target, isCross);
		} else {
			return await locateUnixComponents(directory, target, isCross);
		}
	}

	async function locateDarwinComponents(
		directory: tg.Directory,
		target: string,
		isCross: boolean,
	): Promise<{ ldso?: tg.File; libDir: tg.Directory }> {
		if (isCross && std.triple.os(target) === "linux") {
			const sysroot = await directory
				.get(`${target}/sysroot`)
				.then(tg.Directory.expect);
			const libDir = await sysroot.get(`lib`).then(tg.Directory.expect);

			let ldso;
			if (std.triple.environment(target) === "gnu") {
				const ldsoPath = libc.interpreterName(target);
				ldso = await sysroot.get(`lib/${ldsoPath}`).then(tg.File.expect);
			} else {
				ldso = await sysroot.get(`lib/libc.so`).then(tg.File.expect);
			}

			return { ldso, libDir };
		} else {
			const libDir = await directory.get("lib").then(tg.Directory.expect);
			return { libDir };
		}
	}

	async function locateUnixComponents(
		directory: tg.Directory,
		target: string,
		isCross: boolean,
	): Promise<{ ldso?: tg.File; libDir: tg.Directory }> {
		// The Linux-to-Darwin cross toolchain has no LDSO.
		if (isCross && std.triple.os(target) === "darwin") {
			const libDir = tg.Directory.expect(await directory.tryGet("lib"));
			return { libDir };
		} else {
			// All other toolchains will place their sysroot libdir and ldso in either the toplevel lib or triple-prefixed sysroot lib directory.
			const ldsoPath = libc.interpreterName(target);

			// Try the toplevel lib directory first
			const libDir = await directory.tryGet("lib");
			if (libDir && libDir instanceof tg.Directory) {
				const ldso = await libDir.tryGet(ldsoPath);
				if (ldso && ldso instanceof tg.File) {
					return { ldso, libDir };
				}
			}

			const sysrootLibDir = await directory.tryGet(`${target}/lib`);
			tg.assert(
				sysrootLibDir instanceof tg.Directory,
				`failed to locate the toolchain sysroot libdir for ${target}`,
			);
			const ldso = await sysrootLibDir.tryGet(ldsoPath);
			tg.assert(
				ldso instanceof tg.File,
				`failed to locate ${ldsoPath} in the toolchain sysroot libdir for ${target}`,
			);
			return { ldso, libDir: sysrootLibDir };
		}
	}

	type ToolchainEnvArg = {
		/** The environment to ascertain the host from. */
		env: std.env.EnvObject;
		/** What machine is the compiler expecting to run on? */
		host?: string | null;
		/** If the environment is a cross-compiler, what target should we use to look for prefixes? */
		target?: string | null;
	};

	export type ToolchainComponents = {
		cc: tg.Symlink;
		cxx: tg.Symlink;
		fortran?: tg.Symlink;
		directory: tg.Directory;
		flavor: ToolchainFlavor;
		host: string;
		ld: tg.Symlink;
		ldso?: tg.File | undefined; // NOTE - not present on macOS.
		libDir: tg.Directory;
		strip: tg.File | tg.Symlink;
		target: string;
	};

	export type ToolchainFlavor = "gnu" | "llvm";

	/** Determine whether an SDK supports compiling for a specific target. */
	export async function supportsTarget(arg: ToolchainEnvArg): Promise<boolean> {
		const detectedHost = std.triple.host();
		const target = arg.target ?? detectedHost;
		if (
			std.triple.os(detectedHost) === "darwin" &&
			std.triple.os(target) === "darwin"
		) {
			return true;
		}

		const allTargets = await supportedTargets(arg.env);
		return allTargets.some((t) => t === target);
	}

	/** Obtain the host system for the compilers provided by this env. Throws an error if no compiler is found. */
	export async function determineToolchainHost(
		arg: ToolchainEnvArg,
	): Promise<string> {
		const { env: env_, host: host_, target: target_ } = arg;
		let detectedHost = host_ ?? std.triple.host();
		const target = target_ ?? detectedHost;
		const isCross = detectedHost !== target;

		if (std.triple.os(detectedHost) === "darwin") {
			return detectedHost;
		}

		// Locate the C compiler using the CC variable if set, falling back to "cc" in PATH if not.
		const targetString = isCross ? target : "";
		const ccEnvVar = isCross ? `CC_${targetString.replace(/-/g, "_")}` : "CC";
		let cmd = `$${ccEnvVar}`;
		let foundCC = await std.env.tryGetArtifactByKey({
			env: env_,
			key: ccEnvVar,
		});
		const targetPrefix = isCross ? `${targetString}-` : "";
		if (!foundCC) {
			const clang = await std.env.tryWhich({ env: env_, name: "clang" });
			if (clang) {
				cmd = "clang";
				foundCC = clang as tg.File | tg.Symlink;
			} else {
				const name = `${targetPrefix}cc`;
				foundCC = await std.env.tryWhich({ env: env_, name });
				cmd = name;
			}
		}

		// If we couldn't locate a file or symlink at either CC or `cc` in $PATH, we can't determine the host.
		if (
			!foundCC ||
			!(foundCC instanceof tg.File || foundCC instanceof tg.Symlink)
		) {
			throw new Error(
				`Could not find a valid file or symlink via CC or looking up ${targetPrefix}cc in PATH`,
			);
		}

		// If the file is a symlink, resolve it.
		if (foundCC instanceof tg.Symlink) {
			foundCC = (await foundCC.resolve()) ?? undefined;
		}
		tg.assert(foundCC instanceof tg.File);

		// Inspect the file to see which system it should run on.
		const metadata = await std.file.executableMetadata(foundCC);
		let detectedArch: string | undefined;
		if (metadata.format === "elf") {
			detectedArch = metadata.arch;
		} else if (metadata.format === "mach-o") {
			detectedArch = metadata.arches[0] ?? "aarch64";
		}
		if (metadata.format !== "shebang") {
			const os = metadata.format === "elf" ? "linux" : "darwin";
			const arch = detectedArch ?? "x86_64";
			detectedHost = `${arch}-${os}`;
		}

		// For cross compilers, use the host detected.  For host compilers, run the compiler on the detected system to ask what host triple it's configured for.
		if (isCross) {
			return detectedHost;
		} else {
			const output = await std
				.build(std.shBootstrap`${cmd} -dumpmachine > ${tg.output}`)
				.env(env_)
				.host(std.triple.archAndOs(detectedHost))
				.then(tg.File.expect);
			const host = (await output.text).trim();
			std.triple.assert(host);
			return host;
		}
	}

	/** Retreive the full range of targets an SDK supports. */
	export async function supportedTargets(
		sdk: std.env.EnvObject,
	): Promise<Array<string>> {
		// Collect all available `*cc` binaries.
		const foundTargets: Set<string> = new Set();

		for await (const [name, _] of std.env.binsInPath({
			env: sdk,
			predicate: (name) => name.endsWith("-cc"),
		})) {
			const triple = name.slice(0, -3);
			foundTargets.add(triple);
		}

		return Array.from(foundTargets);
	}

	export async function resolveHostAndTarget(
		arg?: HostAndTargetsOptions,
	): Promise<HostAndTarget> {
		const host = arg?.host ?? std.triple.host();
		const target = arg?.target ?? host;
		return { host, target };
	}

	type ProxyTestArg = {
		// Only the lld and mold linkers leave comments in the binary we can search for.
		flavor: sdk.ToolchainFlavor;
		linkerFlavor?: "LLD" | "mold";
		parameters: ProxyTestParameters;
		proxiedLinker?: boolean;
		sdkEnv: std.env.Arg;
		host?: string;
		target?: string;
	};

	/** Compile a program and assert a correct wrapper for the target was produced. If `host === target`, ensure the wrapper execute and produces the expected output. */
	export async function assertCompiler(arg: ProxyTestArg) {
		const proxiedLinker = arg.proxiedLinker ?? false;
		const linkerFlavor = arg.linkerFlavor;
		const flavor = arg.flavor;
		// Determine requested host and target.
		const expected = await resolveHostAndTarget({
			host: arg.host ?? null,
			target: arg.target ?? null,
		});
		const expectedHost = expected.host;
		const expectedTarget = expected.target;
		tg.assert(expectedTarget);

		// Determine compiler target prefix, if any. A toolchain that does not advertise a prefixed driver for this target gets a -target flag instead.
		const isCross = isCrossCompilation(
			canonicalTriple(expectedHost),
			canonicalTriple(expectedTarget),
		);
		const hasPrefixedCc =
			isCross &&
			(await std.env.provides({
				env: await std.env.compose(arg.sdkEnv),
				name: `${expectedTarget}-cc`,
			}));
		const targetPrefix = hasPrefixedCc ? `${expectedTarget}-` : ``;

		// Set up test parameters.
		const { lang, testProgram, expectedOutput, title } = arg.parameters;
		let cmd;
		if (lang === "c") {
			cmd = `${targetPrefix}cc`;
		} else if (lang === "c++") {
			cmd = `${targetPrefix}c++`;
		} else if (lang === "fortran") {
			cmd = `${targetPrefix}gfortran`;
		} else {
			throw new Error(`Unexpected language ${lang}.`);
		}
		if (flavor === "llvm" && !hasPrefixedCc) {
			cmd = `${cmd} -target ${sdk.canonicalTriple(expectedTarget)}`;
		}
		tg.assert(cmd);

		// Compile the test source using the expected host system.
		let langStr: string = lang;
		if (lang === "fortran") {
			langStr = "f95";
		}
		// Supply the macOS SDK explicitly when the compiler wrapper is disabled.
		const env: tg.Args<std.env.Arg> = [arg.sdkEnv];
		if (!proxiedLinker && std.triple.os(expectedTarget) === "darwin") {
			env.push({
				MACOSX_DEPLOYMENT_TARGET: sdk.macOsDeploymentTarget,
				SDKROOT: tg`${bootstrap.macOsSdk(undefined, expectedHost)}/MacOSX.sdk`,
			});
		}
		const compiledProgram = await std
			.build(std.shBootstrap`echo "testing ${title}, proxied linker: ${proxiedLinker.toString()}"
				set -x
				${cmd} -v -x${langStr} ${testProgram} -o ${tg.output}`)
			.env(std.env.compose(...env))
			.host(std.triple.archAndOs(expectedHost))
			.then(tg.File.expect);

		// Assert the resulting program was compiled for the expected target.
		const expectedArch = std.triple.arch(expectedTarget);
		const manifest = await std.wrap.Manifest.read(compiledProgram);
		let metadata = await std.file.executableMetadata(compiledProgram);
		if (metadata.format === "elf") {
			tg.assert(metadata.arch === expectedArch);
			let executable = compiledProgram;
			// A separate static launcher keeps the program dependencies in its executable.
			if (manifest?.executable.kind === "path") {
				const references = new Map(
					(await compiledProgram.dependencyObjects).map((object) => [
						object.id,
						object,
					]),
				);
				executable = tg.File.expect(
					await std.wrap.executableFromManifestExecutable(
						manifest.executable,
						references,
					),
				);
			}
			metadata = await std.file.executableMetadata(executable);
			// Assert the executable has the correct format, architecture, and dependencies.
			tg.assert(metadata.format === "elf");
			tg.assert(metadata.arch === expectedArch);
			// Check for the correct libc name based on the environment.
			const targetEnvironment = std.triple.environment(expectedTarget);
			const expectedLibc =
				targetEnvironment === "musl" ? "libc.so" : "libc.so.6";
			tg.assert(
				metadata.needed?.includes(expectedLibc),
				`Expected libc dependency ${expectedLibc}, got ${metadata.needed?.join(", ") ?? "none"}`,
			);
			if (linkerFlavor) {
				await assertComment(executable, arg.sdkEnv, linkerFlavor);
			}
		} else if (metadata.format === "mach-o") {
			tg.assert(
				metadata.arches.includes(expectedArch),
				`Expected arch ${expectedArch}, got ${metadata.arches.join(", ")}`,
			);
			tg.assert(
				metadata.dependencies?.includes("/usr/lib/libSystem.B.dylib"),
				`Missing required dependency: /usr/lib/libSystem.B.dylib. Found: ${metadata.dependencies?.join(", ") ?? "none"}`,
			);
		} else {
			throw new Error(`Unexpected executable format ${metadata.format}.`);
		}

		if (proxiedLinker) {
			tg.assert(
				manifest !== undefined,
				`Expected the linker proxy to wrap the output of ${title}, but it contains no manifest.`,
			);
		} else {
			tg.assert(
				manifest === undefined,
				`Expected a bypassed linker proxy to leave the output of ${title} unwrapped, but it contains a manifest.`,
			);
		}

		// Run native wrapped executables without the SDK environment.
		if (!isCross && proxiedLinker) {
			const testOutput = await std
				.build(std.shBootstrap`${compiledProgram} > ${tg.output}`)
				.env({ TANGRAM_WRAPPER_TRACING: "true" })
				.host(std.triple.archAndOs(expectedHost))
				.then(tg.File.expect);
			const outputText = (await testOutput.text).trim();
			tg.assert(
				outputText === expectedOutput,
				`the ${title} program printed "${outputText}" instead of "${expectedOutput}"`,
			);
		}
		return true;
	}

	/** Assert that glibc's iconv can perform a real charset conversion with a `GCONV_PATH` that has no modules, proving the module path compiled into libc resolves. The wrapper sets `GCONV_PATH` only when it is unset, and glibc searches its compiled-in path after it. */
	export async function assertIconv(sdkEnv: std.env.Arg, host: string) {
		const testProgram = tg.file`
			#include <stdio.h>
			#include <string.h>
			#include <iconv.h>

			int main() {
				iconv_t cd = iconv_open("ISO-8859-1", "UTF-8");
				if (cd == (iconv_t)-1) {
					printf("iconv_open failed\\n");
					return 1;
				}
				char in[] = "caf\\xc3\\xa9";
				char out[16];
				char *ip = in, *op = out;
				size_t il = strlen(in), ol = sizeof(out);
				if (iconv(cd, &ip, &il, &op, &ol) == (size_t)-1) {
					printf("iconv failed\\n");
					return 1;
				}
				iconv_close(cd);
				printf("%d %02x\\n", (int)(op - out), (unsigned char)out[3]);
				return 0;
			}`;
		const output = await std
			.build(std.shBootstrap`echo "testing iconv"
				set -x
				cc -xc ${testProgram} -o iconv-test
				export GCONV_PATH=/nonexistent
				./iconv-test > ${tg.output}`)
			.env(sdkEnv)
			.host(std.triple.archAndOs(host))
			.then(tg.File.expect);
		const text = (await output.text).trim();
		tg.assert(
			text === "4 e9",
			`iconv produced "${text}" instead of a correct UTF-8 to ISO-8859-1 conversion, expected "4 e9"`,
		);
	}

	/** Assert that glibc's getconf runs from the SDK in a sandbox. */
	export async function assertGetconf(sdkEnv: std.env.Arg, host: string) {
		const output = await std
			.build(std.shBootstrap`getconf PAGE_SIZE > ${tg.output}`)
			.env(sdkEnv)
			.host(std.triple.archAndOs(host))
			.then(tg.File.expect);
		const text = (await output.text).trim();
		tg.assert(
			/^[1-9][0-9]*$/.test(text),
			`getconf printed "${text}" instead of the page size`,
		);
	}

	/** Check that the SDK provides the requested target and can compile for every advertised target. */
	export async function assertValid(
		toolchainDir: tg.Directory,
		arg: sdk.ArgObject,
	) {
		const expected = await sdk.arg(arg);
		const env = await std.env.compose(toolchainDir);
		const { proxyLinker } = expected;

		// Check the host architecture and operating system.
		const actualHost = await sdk.determineToolchainHost({
			env,
			host: expected.host,
			target: expected.target,
		});
		const actualHostArch = std.triple.arch(actualHost);
		const expectedHostArch = std.triple.arch(expected.host);
		const actualHostOs = std.triple.os(actualHost);
		const expectedHostOs = std.triple.os(expected.host);
		tg.assert(
			actualHostArch === expectedHostArch,
			`Given env provides an SDK with host arch ${actualHostArch} instead of expected ${expectedHostArch}.`,
		);
		tg.assert(
			actualHostOs === expectedHostOs,
			`Given env provides an SDK with host os ${actualHostOs} instead of expected ${expectedHostOs}.`,
		);

		// Only a native compiler reports the host libc with -dumpmachine.
		const expectedHostEnvironment = std.triple.environment(expected.host);
		if (expected.host === expected.target && expectedHostEnvironment) {
			const actualHostEnvironment = std.triple.environment(actualHost);
			tg.assert(
				actualHostEnvironment === expectedHostEnvironment,
				`Given env provides an SDK with host environment ${actualHostEnvironment} instead of expected ${expectedHostEnvironment}.`,
			);
		}

		// Include the native compiler even when it has no prefixed alias.
		const allTargets = new Set(await sdk.supportedTargets(env));
		const hasNativeCc =
			(await std.env.tryWhich({ env, name: "cc" })) !== undefined;
		if (hasNativeCc) {
			allTargets.add(actualHost);
		}
		const requestedTarget = canonicalTriple(expected.target);
		tg.assert(
			Array.from(allTargets).some(
				(target) => canonicalTriple(target) === requestedTarget,
			),
			`the SDK does not provide the requested target ${requestedTarget}`,
		);
		const flavor = (await std.env.provides({ env, name: "clang" }))
			? "llvm"
			: "gnu";
		await Promise.all(
			Array.from(allTargets, async (target) => {
				// The linker proxy only wraps the target selected for this SDK.
				const proxiedLinker =
					proxyLinker && canonicalTriple(target) === requestedTarget;

				// Check the linker signature for the linkers that record it in the executable.
				let linkerFlavor: ProxyTestArg["linkerFlavor"];
				if (expected.linker === "mold") {
					linkerFlavor = "mold";
				} else if (
					expected.linker === "lld" ||
					(actualHostOs === "linux" &&
						flavor === "llvm" &&
						expected.linker === undefined)
				) {
					linkerFlavor = "LLD";
				}

				// Run the same programs through the linker proxy and its passthrough mode.
				const programs = [
					testCParameters,
					testCxxParameters,
					testCxxAtomicParameters,
				];
				if (flavor === "gnu" && std.triple.os(target) === "linux") {
					programs.push(testFortranParameters);
				}
				const version = std.triple.environmentVersion(target);
				if (std.triple.environment(target) === "gnu" && version) {
					programs.push(testGlibcVersionParameters(version));
				}
				const passthrough = proxiedLinker
					? await std.env.compose(env, { TANGRAM_LINKER_PASSTHROUGH: true })
					: undefined;
				for (const parameters of programs) {
					const options: ProxyTestArg = {
						flavor,
						host: expected.host,
						...(linkerFlavor !== undefined ? { linkerFlavor } : {}),
						parameters,
						proxiedLinker,
						sdkEnv: env,
						target,
					};
					await assertCompiler(options);
					if (passthrough !== undefined) {
						await assertCompiler({
							...options,
							proxiedLinker: false,
							sdkEnv: passthrough,
						});
					}
				}
			}),
		);

		const isGlibc =
			expectedHostEnvironment === undefined ||
			expectedHostEnvironment === "gnu";
		if (actualHostOs === "linux" && isGlibc && hasNativeCc && proxyLinker) {
			await assertIconv(env, expected.host);
		}
	}

	export function canonicalTriple(triple: string): string {
		const components = std.triple.components(std.triple.normalize(triple));
		if (components.os === "linux") {
			return std.triple.create({
				...components,
				environment: components.environment ?? "gnu",
			});
		} else if (components.os === "darwin") {
			return std.triple.create({
				...components,
				vendor: "apple",
			});
		} else {
			throw new Error(`Unsupported OS ${components.os}`);
		}
	}

	export type HostAndTargetsOptions = {
		host?: string | null;
		target?: string | null;
	};

	export type HostAndTarget = {
		host: string;
		target: string;
	};

	export type LinkerKind = "bfd" | "lld" | "mold" | tg.Symlink | tg.File;

	export type ToolchainKind = sdk.ToolchainFlavor | tg.Directory;

	/** The resolved form of SDK args, returned by `sdk.arg()`. All fields are
	 * canonical and defaulted. */
	export type ResolvedArg = {
		embedWrapper?: boolean;
		host: string;
		proxyCompiler: boolean;
		proxyInstallNameTool: boolean;
		proxyLinker: boolean;
		proxyStrip: boolean;
		target: string;
		toolchain: ToolchainKind;
		linker?: LinkerKind;
	};

	/** Check whether the resolved args match platform defaults. Used by `sdk()`
	 * to delegate to pre-built release SDKs for remote cache hits. */
	export function isDefaultArgs(resolved: ResolvedArg): boolean {
		const defaultToolchain: ToolchainFlavor =
			std.triple.os(resolved.host) === "darwin" ? "llvm" : "gnu";
		return (
			resolved.embedWrapper === undefined &&
			resolved.linker === undefined &&
			resolved.proxyCompiler === false &&
			resolved.proxyInstallNameTool === true &&
			resolved.proxyLinker === true &&
			resolved.proxyStrip === true &&
			resolved.toolchain === defaultToolchain
		);
	}
}

/** Check whether Tangram supports building a cross compiler from the host to the target. */
type ValidateCrossTargetArg = {
	host: string;
	target: string;
};

function validateCrossTarget(arg: ValidateCrossTargetArg) {
	const { host, target } = arg;

	// All triples can compile for themselves.
	if (host === target) {
		return true;
	}

	const hostOs = std.triple.os(host);
	const targetOs = std.triple.os(target);

	// Darwin supports cross-compiling.
	if (hostOs === "darwin") {
		return true;
	}

	// Linux supports cross compiling to other linux or darwin architectures.
	if (hostOs === "linux" && (targetOs === "linux" || targetOs === "darwin")) {
		return true;
	}

	// Otherwise, we don't support cross-compiling.
	return false;
}

/** Merge all lib and lib64 directories into a single lib directory, leaving a symlink. */
export async function mergeLibDirs(dir: tg.Directory) {
	for await (const [name, artifact] of dir) {
		// If we find a lib64, merge it with the adjacent lib.
		if (artifact instanceof tg.Directory) {
			if (name === "lib64") {
				const maybeLibDir = await dir.tryGet("lib");
				if (!maybeLibDir) {
					// There was no adjacent lib - this is best effort. Do nothing.
					continue;
				}
				// If we found it, deep merge the lib64 into it.
				const libDir = maybeLibDir;
				tg.assert(libDir instanceof tg.Directory);
				let mergedLibDir = await tg.directory(libDir, artifact);

				// Recurse into the merged lib directory.
				mergedLibDir = await mergeLibDirs(mergedLibDir);

				// Replace the original lib directory with the merged one, and add a symlink.
				dir = await tg.directory(dir, {
					lib: mergedLibDir,
					lib64: tg.symlink("lib"),
				});
			} else {
				// For all other directories, just recurse.
				const mergedSubdir = await mergeLibDirs(artifact);
				dir = await tg.directory(dir, {
					[name]: mergedSubdir,
				});
			}
		}
	}
	return dir;
}

/** Assert the given ELF file contains a comment that includes the provided string. */
export async function assertComment(
	exe: tg.File,
	toolchain: std.env.Arg,
	textToMatch: string,
) {
	const elfComment = await std
		.build(
			std.shBootstrap`readelf -p .comment ${exe} | grep ${textToMatch} > ${tg.output}`,
		)
		.env(toolchain, bootstrap.sdk.prepareBootstrapUtils())
		.then(tg.File.expect);
	const text = await elfComment.text;
	tg.assert(text.includes(textToMatch));
}

//////// TESTS

const testCParameters: ProxyTestParameters = {
	expectedOutput: "Hello, Tangram!",
	lang: "c",
	testProgram: tg.file`
		#include <stdio.h>

		int main() {
			printf("Hello, Tangram!\\n");
			return 0;
		}`,
	title: "c-hello",
};

function testGlibcVersionParameters(version: string): ProxyTestParameters {
	const [major, minor] = version.split(".");
	return {
		expectedOutput: version,
		lang: "c",
		testProgram: tg.file(`
			#include <gnu/libc-version.h>
			#include <stdio.h>

			_Static_assert(__GLIBC__ == ${major} && __GLIBC_MINOR__ == ${minor}, "expected glibc ${version} headers");

			int main(void) {
				puts(gnu_get_libc_version());
				return 0;
			}`),
		title: "glibc-version",
	};
}

const testCxxParameters: ProxyTestParameters = {
	expectedOutput: `new Tangram().send("Hello!")`,
	lang: "c++",
	testProgram: tg.file`
		#include <iostream>

		int main() {
			std::cout << "new Tangram().send(\\"Hello!\\")" << std::endl;
			return 0;
		}`,
	title: "c++-hello",
};

const testCxxAtomicParameters: ProxyTestParameters = {
	expectedOutput: "Atomic operations working: 42",
	lang: "c++",
	testProgram: tg.file`
		#include <iostream>
		#include <atomic>

		int main() {
			std::atomic<int> value{0};
			value.store(42);
			int result = value.load();
			std::cout << "Atomic operations working: " << result << std::endl;
			return 0;
		}`,
	title: "c++-atomic",
};

const testFortranParameters: ProxyTestParameters = {
	expectedOutput: "Hello, Fortran!",
	lang: "fortran",
	testProgram: tg.file`
		program hello
			print *, "Hello, Fortran!"
		end program hello`,
	title: "fortran-hello",
};

type ProxyTestParameters = {
	expectedOutput: string;
	lang: "c" | "c++" | "fortran";
	testProgram: tg.Unresolved<tg.File>;
	title: string;
};

export async function testDefault() {
	const env = await sdk();
	const detectedHost = std.triple.host();
	await sdk.assertValid(env, { host: detectedHost });
	if (std.triple.os(detectedHost) === "linux") {
		await sdk.assertGetconf(env, detectedHost);
	}
	return env;
}

export async function testMold() {
	const detectedHost = std.triple.host();
	if (std.triple.os(detectedHost) !== "linux") {
		console.log("skipped sdk.tg.ts#testMold: requires Linux");
		return null;
	}

	const sdkArg = { host: detectedHost, linker: "mold" as const };

	const moldSdk = await sdk(sdkArg);

	// Ensure that the SDK is valid.
	await sdk.assertValid(moldSdk, sdkArg);
	return moldSdk;
}

export async function testGccLld() {
	const detectedHost = std.triple.host();
	if (std.triple.os(detectedHost) !== "linux") {
		console.log("skipped sdk.tg.ts#testGccLld: requires Linux");
		return null;
	}

	const sdkArg = { host: detectedHost, linker: "lld" as const };

	const lldSdk = await sdk(sdkArg);

	// Ensure that the SDK is valid.
	await sdk.assertValid(lldSdk, sdkArg);
	return lldSdk;
}

export async function testMusl() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "linux") {
		console.log("skipped sdk.tg.ts#testMusl: requires Linux");
		return null;
	}
	const muslHost = std.triple.create(host, { environment: "musl" });
	const sdkArg = { host: muslHost };
	const env = await sdk(sdkArg);
	await sdk.assertValid(env, sdkArg);
	return env;
}

export async function testCrossGcc() {
	const detectedHost = std.triple.host();
	const detectedOs = std.triple.os(detectedHost);
	if (detectedOs === "darwin") {
		console.log("skipped sdk.tg.ts#testCrossGcc: requires Linux");
		return null;
	}
	const detectedArch = std.triple.arch(detectedHost);
	const crossArch = detectedArch === "x86_64" ? "aarch64" : "x86_64";
	const crossTarget = sdk.canonicalTriple(
		std.triple.create(detectedHost, { arch: crossArch }),
	);
	const sdkArg = { host: detectedHost, target: crossTarget };
	const env = await sdk(sdkArg);
	await sdk.assertValid(env, sdkArg);
	return env;
}

export async function testLLVM() {
	const env = await sdk({ toolchain: "llvm" });
	await sdk.assertValid(env, { toolchain: "llvm" });
	return env;
}

export async function testLLVMMold() {
	const detectedHost = std.triple.host();
	if (std.triple.os(detectedHost) !== "linux") {
		console.log("skipped sdk.tg.ts#testLLVMMold: requires Linux");
		return null;
	}

	const sdkArg = {
		host: detectedHost,
		linker: "mold" as const,
		toolchain: "llvm" as const,
	};

	const moldSdk = await sdk(sdkArg);

	// Ensure that the SDK is valid.
	await sdk.assertValid(moldSdk, sdkArg);

	return moldSdk;
}

/** Test that a GCC SDK that links with mold also provides it to `-fuse-ld=mold`, which a build's flags can select, such as the rustflags in a user's Cargo configuration. */
export async function testMoldFuseLd() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "linux") {
		console.log("skipped sdk.tg.ts#testMoldFuseLd: requires Linux");
		return null;
	}

	// Link a shared library, as rustc links a proc macro.
	const sdkEnv = await sdk({ host, linker: "mold", toolchain: "gnu" });
	const library = await std
		.build(
			std.shBootstrap`echo 'int f() { return 0; }' | cc -shared -fPIC -fuse-ld=mold -xc - -o ${tg.output}`,
		)
		.env(sdkEnv)
		.host(std.triple.archAndOs(host))
		.then(tg.File.expect);
	await assertComment(library, sdkEnv, "mold");

	return true;
}

export async function testLLVMBfd() {
	const detectedHost = std.triple.host();
	if (std.triple.os(detectedHost) !== "linux") {
		console.log("skipped sdk.tg.ts#testLLVMBfd: requires Linux");
		return null;
	}

	const sdkArg = {
		host: detectedHost,
		linker: "bfd" as const,
		toolchain: "llvm" as const,
	};

	const bfdSdk = await sdk(sdkArg);

	// Ensure that the SDK is valid.
	await sdk.assertValid(bfdSdk, sdkArg);
	return bfdSdk;
}

export async function testExplicitGlibcVersion() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "linux") {
		console.log("skipped sdk.tg.ts#testExplicitGlibcVersion: requires Linux");
		return null;
	}
	const oldGlibcHost = std.triple.create(host, {
		environment: "gnu",
		environmentVersion: "2.37",
	});
	const sdkArg = { host: oldGlibcHost };
	const env = await sdk(sdkArg);
	await sdk.assertValid(env, sdkArg);
	return env;
}

export async function testLLVMMusl() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "linux") {
		console.log("skipped sdk.tg.ts#testLLVMMusl: requires Linux");
		return null;
	}
	const muslHost = std.triple.create(host, { environment: "musl" });
	const sdkArg = { host: muslHost, toolchain: "llvm" as const };
	const env = await sdk(sdkArg);
	await sdk.assertValid(env, sdkArg);
	return env;
}

export async function testCrossLLVM() {
	const detectedHost = std.triple.host();
	const detectedOs = std.triple.os(detectedHost);
	if (detectedOs === "darwin") {
		console.log("skipped sdk.tg.ts#testCrossLLVM: requires Linux");
		return null;
	}
	const detectedArch = std.triple.arch(detectedHost);
	const crossArch = detectedArch === "x86_64" ? "aarch64" : "x86_64";
	const crossTarget = sdk.canonicalTriple(
		std.triple.create(detectedHost, { arch: crossArch }),
	);
	const sdkArg: sdk.ArgObject = {
		host: detectedHost,
		target: crossTarget,
		toolchain: "llvm",
	};
	const env = await sdk(sdkArg);
	await sdk.assertValid(env, sdkArg);
	return env;
}

export async function testDarwinToLinux() {
	if (std.triple.os(std.triple.host()) !== "darwin") {
		console.log("skipped sdk.tg.ts#testDarwinToLinux: requires Darwin");
		return null;
	}

	const targets = [
		"aarch64-unknown-linux-gnu",
		"aarch64-unknown-linux-musl",
		"x86_64-unknown-linux-gnu",
		"x86_64-unknown-linux-musl",
	];
	const results = await Promise.all(
		targets.map(async (target) => {
			if (!(await llvm.canExtractLinuxSysroot(target))) {
				console.log(
					`skipped sdk.tg.ts#testDarwinToLinux: the ${target} sysroot requires a case-sensitive filesystem`,
				);
				return [target, null] as const;
			}
			await assertDarwinToLinux(target);
			return [target, true] as const;
		}),
	);
	return Object.fromEntries(results);
}

export async function assertDarwinToLinux(target: string) {
	const host = std.triple.host();
	if (std.triple.os(host) !== "darwin") {
		throw new Error(`This test is only valid on Darwin`);
	}

	const sdkArg = { host, target };
	const env = await sdk(sdkArg);
	await sdk.assertValid(env, sdkArg);
	return env;
}

export async function testLinuxToDarwin() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "linux") {
		console.log("skipped sdk.tg.ts#testLinuxToDarwin: requires Linux");
		return null;
	}

	const targets = ["aarch64-apple-darwin", "x86_64-apple-darwin"];
	const results = await Promise.all(
		targets.map(async (target) => {
			const sdkArg = { host, target };
			const env = await sdk(sdkArg);
			await sdk.assertValid(env, sdkArg);
			return [target, env] as const;
		}),
	);
	return tg.directory(Object.fromEntries(results));
}

export async function testAllNativeProxied() {
	return assertSdks(await allNativeProxiedArgs());
}

export async function allNativeProxiedArgs(): Promise<
	Array<std.sdk.ArgObject>
> {
	return (await allSdkArgs()).filter(
		(arg) => arg.target === undefined && arg.proxyLinker !== false,
	);
}

export async function allSdkArgs(): Promise<Array<std.sdk.ArgObject>> {
	return sdkTestArgs(std.triple.host());
}

function sdkTestArgs(host: string): Array<sdk.ArgObject> {
	if (std.triple.os(host) === "darwin") {
		return [{}, { proxyLinker: false }];
	}

	const hostGnu = sdk.canonicalTriple(host);
	const hostMusl = std.triple.create(hostGnu, { environment: "musl" });
	const crossArch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const crossGnu = std.triple.create(hostGnu, { arch: crossArch });
	const crossMusl = std.triple.create(crossGnu, { environment: "musl" });

	// Test the default linker of each toolchain with and without the proxy.
	const toolchains: Array<sdk.ArgObject> = [
		{},
		{ host: hostMusl },
		{ host: std.triple.create(hostGnu, { environmentVersion: "2.37" }) },
		{ host: hostGnu, target: crossGnu },
		{ host: hostGnu, target: crossMusl },
		{ host: hostMusl, target: crossMusl },
		{ host: hostMusl, target: crossGnu },
		{ toolchain: "llvm" },
		{ host: hostMusl, toolchain: "llvm" },
		{ host: hostGnu, target: crossGnu, toolchain: "llvm" },
	];

	// The proxy selects alternate linkers. Test their unwrapped outputs with TANGRAM_LINKER_PASSTHROUGH in assertValid.
	return [
		...toolchains.flatMap((arg) => [arg, { ...arg, proxyLinker: false }]),
		{ linker: "mold" },
		{ toolchain: "gnu", linker: "lld" },
		{ toolchain: "llvm", linker: "mold" },
		{ toolchain: "llvm", linker: "bfd" },
	];
}

/** Validate the matrix on every supported host without building the toolchains. */
export async function testSdkArgs() {
	for (const host of std.triple.allHosts) {
		const args = await Promise.all(
			sdkTestArgs(host).map((arg) => sdk.arg({ host }, arg)),
		);
		const configurations = new Set<string>();
		for (const arg of args) {
			const key = JSON.stringify(arg);
			tg.assert(!configurations.has(key), `duplicate SDK configuration ${key}`);
			configurations.add(key);
			tg.assert(
				arg.linker === undefined || arg.proxyLinker,
				`the alternate linker requires a proxy in ${key}`,
			);
		}
		if (std.triple.os(host) === "linux") {
			for (const proxyLinker of [true, false]) {
				const native = args.filter(
					(arg) => arg.host === arg.target && arg.proxyLinker === proxyLinker,
				);
				tg.assert(
					native.some(
						(arg) =>
							arg.toolchain === "llvm" &&
							std.triple.environment(arg.host) === "musl",
					),
					`the ${host} matrix is missing LLVM with musl and proxyLinker=${proxyLinker}`,
				);
				tg.assert(
					native.some(
						(arg) =>
							std.triple.environment(arg.host) === "gnu" &&
							std.triple.environmentVersion(arg.host) === "2.37",
					),
					`the ${host} matrix is missing glibc 2.37 and proxyLinker=${proxyLinker}`,
				);
			}
		}
	}
	return true;
}

export async function testAllSdks() {
	return assertSdks(await allSdkArgs());
}

async function assertSdks(args: Array<sdk.ArgObject>) {
	const results = await Promise.allSettled(
		args.map((arg) =>
			tg.build(assertSdk, arg).named(`sdk ${JSON.stringify(arg)}`),
		),
	);
	const failures: Array<string> = [];
	const errors: Array<unknown> = [];
	for (const [index, result] of results.entries()) {
		if (result.status === "rejected") {
			const error = result.reason;
			const detail =
				error instanceof tg.Error
					? ((await error.values).id ?? (await error.message))
					: String(error);
			failures.push(`${JSON.stringify(args[index])} (${detail})`);
			errors.push(error);
		}
	}
	if (failures.length > 0) {
		throw new AggregateError(
			errors,
			`the following SDK configurations failed:\n${failures.join("\n")}`,
		);
	}
	return true;
}

/** Run a single configuration from the SDK matrix. */
export async function assertSdk(arg: sdk.ArgObject) {
	await sdk.assertValid(await sdk(arg), arg);
	return true;
}
