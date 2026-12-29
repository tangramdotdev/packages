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

	// Build the compiler or use the supplied directory.
	let toolchain: tg.Directory;
	if (toolchain_ === "gnu") {
		toolchain = await tg
			.build(gnu.toolchain, { host, target })
			.named("gnu toolchain");
	} else if (toolchain_ === "llvm") {
		toolchain = await tg
			.build(llvm.toolchain, { host, target })
			.named("llvm toolchain");
	} else {
		toolchain = toolchain_;
	}

	// Resolve explicit linkers by name, since a supplied toolchain can already use a different linker.
	const prefix = host === target ? "" : `${target}-`;
	let linkerExe: proxy.Arg["linkerExe"];
	if (typeof linker !== "string") {
		linkerExe = linker;
	} else if (std.triple.os(target) === "linux") {
		const path = `bin/${prefix}ld.${linker}`;
		if (await toolchain.tryGet(path)) {
			linkerExe = await tg`${toolchain}/${path}`;
		} else if (linker === "bfd") {
			const tools = await tg
				.build(binutils, { host, target })
				.named("binutils");
			linkerExe = tg.File.expect(await tools.get(`bin/${prefix}ld`));
		} else if (linker === "lld") {
			linkerExe = await llvm.lld({ host });
		} else {
			const tools = await tg.build(mold, { host }).named("mold");
			linkerExe = tg.File.expect(await tools.get("bin/mold"));
		}
	}

	// Proxy the host toolchain.
	const proxyArg: proxy.Arg = {
		build: host,
		compiler: proxyCompiler,
		...(embedWrapper !== undefined ? { embedWrapper } : {}),
		host: target,
		installNameTool: proxyInstallNameTool,
		linker: proxyLinker,
		...std.args.optional("linkerExe", linkerExe),
		...(typeof linker === "string" ? { linkerName: linker } : {}),
		strip: proxyStrip,
		toolchain,
	};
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
		/** The machine this SDK produces executables for. On Linux, GCC and Clang accept a glibc version in the target, e.g. `x86_64-unknown-linux-gnu2.37`. */
		target?: string | null;
		/** Select a compiler or provide its directory. The default is GCC on Linux and Clang when building on or targeting macOS. */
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

		if (hostOs === "darwin" && toolchain_ === "gnu") {
			throw new Error("The GCC toolchain is not available on macOS.");
		}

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
			// Reject an unavailable cross sysroot before starting a compiler build.
			if (
				toolchain_ === "llvm" &&
				host !== target &&
				std.triple.os(target) === "linux"
			) {
				llvm.linuxSysrootSource(host, target);
			}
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

	type CompilerInfo = {
		directory: tg.Directory;
		flavor: ToolchainFlavor;
		targetPrefix: string;
	};

	const compilerNames = {
		gnu: ["gcc", "g++"],
		llvm: ["clang", "clang++"],
	} as const;

	function compilerPrefixes(host: string, target: string) {
		return isCrossCompilation(host, target)
			? [`${target}-`]
			: ["", `${target}-`];
	}

	/** Find the compiler pair and matching utilities for the requested target. */
	async function findToolchain(
		arg: ToolchainEnvArg,
	): Promise<CompilerInfo | undefined> {
		const { env } = arg;
		const host = canonicalTriple(arg.host ?? std.triple.host());
		const target = canonicalTriple(arg.target ?? host);
		const flavors: ToolchainFlavor[] =
			std.triple.os(host) === "darwin" ? ["llvm", "gnu"] : ["gnu", "llvm"];

		// A cross SDK can keep the raw Clang drivers for its shims without providing a native cc.
		for (const targetPrefix of compilerPrefixes(host, target)) {
			const driver = await std.env.whichArtifact({
				env,
				name: `${targetPrefix}cc`,
			});
			for await (const [directory, bin] of std.env.dirsInVar({
				env,
				key: "PATH",
			})) {
				const entries = await bin.entries;
				if (driver && !entries[`${targetPrefix}cc`]) continue;
				if (
					!targetPrefix &&
					!driver &&
					Object.keys(entries).some((name) => name.endsWith("-cc"))
				) {
					continue;
				}
				for (const flavor of flavors) {
					const [cc, cxx] = compilerNames[flavor];
					if (!entries[targetPrefix + cc] || !entries[targetPrefix + cxx])
						continue;
					const ld = getLinkerName(target, flavor);
					const names = [ld, "ar", "nm", "ranlib", "strip"].map(
						(name) => targetPrefix + name,
					);
					if (await std.env.provides({ env, names })) {
						return { directory, flavor, targetPrefix };
					}
				}
			}
		}

		return undefined;
	}

	async function requireToolchain(arg: ToolchainEnvArg): Promise<CompilerInfo> {
		const info = await findToolchain(arg);
		const target = arg.target ?? arg.host ?? std.triple.host();
		tg.assert(
			info,
			`could not find a complete GNU or LLVM toolchain for ${target}`,
		);
		return info;
	}

	/** Assert that the environment provides a toolchain for the target. */
	export async function assertProvidesToolchain(arg: ToolchainEnvArg) {
		await requireToolchain(arg);
		return true;
	}

	/** Determine whether the environment provides a toolchain for the target. */
	export async function providesToolchain(
		arg: ToolchainEnvArg,
	): Promise<boolean> {
		return (await findToolchain(arg)) !== undefined;
	}

	/** Locate the C and C++ compilers, linker, and ld.so from a toolchain. */
	export async function toolchainComponents(
		arg?: ToolchainEnvArg,
	): Promise<ToolchainComponents> {
		tg.assert(arg, "the toolchain query requires an environment");
		const { env } = arg;
		const compilerInfo = await requireToolchain(arg);
		const host = await determineToolchainHost(arg);
		const os = std.triple.os(host);
		const target = canonicalTriple(arg.target ?? host);
		const isCross = isCrossCompilation(
			canonicalTriple(arg.host ?? host),
			target,
		);
		const { directory } = compilerInfo;
		const { cc, cxx, fortran } = await createCompilerSymlinks(compilerInfo);

		// Locate the linker for the selected compiler.
		const ld = await locateLinker(
			directory,
			env,
			compilerInfo.targetPrefix + getLinkerName(target, compilerInfo.flavor),
		);

		// Locate the dynamic linker and the library directory.
		const { ldso, libDir } = await locateDynamicComponents(
			directory,
			os,
			target,
			isCross,
		);

		const stripName = `${compilerInfo.targetPrefix}strip`;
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

	function isCrossCompilation(
		standardizedHost: string,
		target: string,
	): boolean {
		return standardizedHost !== target;
	}

	async function createCompilerSymlinks(compilerInfo: CompilerInfo): Promise<{
		cc: tg.Symlink;
		cxx: tg.Symlink;
		fortran?: tg.Symlink;
	}> {
		const { directory, targetPrefix } = compilerInfo;
		const [ccName, cxxName] = compilerNames[compilerInfo.flavor];
		const compiler = `${targetPrefix}${ccName}`;
		const cxxCompiler = `${targetPrefix}${cxxName}`;

		const cc = await tg.symlink(tg`${directory}/bin/${compiler}`);
		const cxx = await tg.symlink(tg`${directory}/bin/${cxxCompiler}`);

		let fortran;
		if (
			compilerInfo.flavor === "gnu" &&
			(await directory.tryGet(`bin/${targetPrefix}gfortran`))
		) {
			fortran = await tg.symlink(tg`${directory}/bin/${targetPrefix}gfortran`);
		}

		return { cc, cxx, ...(fortran !== undefined ? { fortran } : {}) };
	}

	async function locateLinker(
		directory: tg.Directory,
		env: std.env.EnvObject,
		linkerName: string,
	): Promise<tg.Symlink> {
		// Prefer the linker in the compiler's own directory.
		const foundLd = await directory.tryGet(`bin/${linkerName}`);
		if (foundLd) {
			return await tg.symlink(tg`${directory}/bin/${linkerName}`);
		}

		// Fall back to a linker supplied on PATH.
		const ldDir = await std.env.whichArtifact({ env, name: linkerName });
		if (ldDir) {
			return await tg.symlink(tg`${ldDir}/bin/${linkerName}`);
		}

		throw new Error(`Could not find ${linkerName}`);
	}

	function getLinkerName(target: string, flavor: ToolchainFlavor) {
		return std.triple.os(target) === "linux" && flavor === "llvm"
			? "ld.lld"
			: "ld";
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
			const targetDir = tg.Directory.expect(await directory.get(target));
			const sysroot = tg.Directory.expect(await targetDir.get("sysroot"));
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
		// A Linux-to-Darwin toolchain has no ELF interpreter.
		if (isCross && std.triple.os(target) === "darwin") {
			const libDir = tg.Directory.expect(await directory.tryGet("lib"));
			return { libDir };
		}

		// A proxied SDK symlinks the target directory. Resolve it before descending into its libraries.
		const targetDir = await directory.tryGet(target);
		// The host and the target can use identically named loaders from different glibc releases.
		const roots = isCross ? [targetDir, directory] : [directory, targetDir];
		const ldsoPath = libc.interpreterName(target);
		for (const root of roots) {
			if (!(root instanceof tg.Directory)) continue;
			const libDir = await root.tryGet("lib");
			if (!(libDir instanceof tg.Directory)) continue;
			const ldso = await libDir.tryGet(ldsoPath);
			if (ldso instanceof tg.File) return { ldso, libDir };
		}

		throw new Error(
			`could not find the dynamic linker ${ldsoPath} for ${target}`,
		);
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
		const target = canonicalTriple(arg.target ?? arg.host ?? std.triple.host());
		return (await supportedTargets(arg.env)).includes(target);
	}

	/** Obtain the host system for the compilers provided by this env. Throws an error if no compiler is found. */
	export async function determineToolchainHost(
		arg: ToolchainEnvArg,
	): Promise<string> {
		const { env: env_, host: host_, target: target_ } = arg;
		let detectedHost = canonicalTriple(host_ ?? std.triple.host());
		const target = canonicalTriple(target_ ?? detectedHost);
		const isCross = isCrossCompilation(detectedHost, target);

		if (std.triple.os(detectedHost) === "darwin") {
			return detectedHost;
		}

		// Prefer the selected C driver over any raw Clang binary belonging to another target.
		const targetString = isCross ? target : "";
		const ccEnvVar = isCross
			? `CC_${targetString.replace(/[.-]/g, "_")}`
			: "CC";
		let cmd = `$${ccEnvVar}`;
		let foundCC = await std.env.tryGetArtifactByKey({
			env: env_,
			key: ccEnvVar,
		});
		for (const prefix of compilerPrefixes(detectedHost, target)) {
			for (const name of ["cc", "gcc", "clang"]) {
				if (foundCC) break;
				cmd = prefix + name;
				foundCC = await std.env.tryWhich({ env: env_, name: cmd });
			}
		}
		tg.assert(foundCC, `could not find a C compiler for ${target}`);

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
			return canonicalTriple((await output.text).trim());
		}
	}

	/** Discover the native driver and the target-prefixed compilers in the environment. */
	export async function supportedTargets(
		env: std.env.EnvObject,
	): Promise<Array<string>> {
		const foundTargets = new Set<string>();

		for await (const [name] of std.env.binsInPath({
			env,
			predicate: (name) => name.endsWith("-cc"),
		})) {
			const triple = name.slice(0, -3);
			if (
				triple.split("-").every(Boolean) &&
				std.triple.tryComponents(triple)
			) {
				foundTargets.add(canonicalTriple(triple));
			}
		}

		// Ask the native compiler which libc it targets, since the process host omits it on Linux.
		if (await std.env.tryWhich({ env, name: "cc" })) {
			foundTargets.add(await determineToolchainHost({ env }));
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
		flavor: sdk.ToolchainFlavor;
		fuseLd?: string;
		linkerFlavor?: "bfd" | "LLD" | "mold";
		parameters: ProxyTestParameters;
		proxiedLinker?: boolean;
		sdkEnv: std.env.Arg;
		host?: string;
		target?: string;
	};

	/** Check the compiled program and its wrapper, and run it when the host and target share an architecture and OS. */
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
		if (flavor === "llvm" && isCross && !hasPrefixedCc) {
			cmd = `${cmd} -target ${sdk.canonicalTriple(expectedTarget)}`;
		}
		if (arg.fuseLd) {
			cmd += ` -fuse-ld=${arg.fuseLd}`;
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
		// Exercise the compile-only drivers with warnings as errors before linking the objects.
		const separate = arg.parameters === testClangParameters;
		const input = separate ? "main.o hello.o" : tg`-x${langStr} ${testProgram}`;
		const compile = tg`${cmd} -v ${input} -o ${tg.output}`;
		// BFD does not leave a signature in the ELF comment. Ask it for its version during the link.
		const invocation =
			linkerFlavor === "bfd"
				? tg`
			version=$(${compile} -Wl,-v)
			case "$version" in
				*"GNU ld "*) ;;
				*) echo "expected GNU ld, got $version" >&2; exit 1 ;;
			esac`
				: compile;
		const compiledProgram = await std
			.build(std.shBootstrap`echo "testing ${title}, proxied linker: ${proxiedLinker.toString()}"
				set -ex
				${
					separate
						? tg`
					${targetPrefix}cc -Werror -c -xc ${testClangCSource} -o hello.o
					${cmd} -Werror -c -xc++ ${testProgram} -o main.o`
						: ""
				}
				${invocation}`)
			.env(std.env.compose(...env))
			.host(std.triple.archAndOs(expectedHost))
			.then(tg.File.expect);

		// Assert the resulting program was compiled for the expected target.
		const expectedArch = std.triple.arch(expectedTarget);
		const manifest = await std.wrap.Manifest.read(compiledProgram);
		let metadata = await std.file.executableMetadata(compiledProgram);
		if (metadata.format === "elf") {
			tg.assert(metadata.arch === expectedArch);
			const dependencies = manifest
				? await compiledProgram.dependencyObjects
				: [];
			const references = new Map(
				dependencies.map((object) => [object.id, object]),
			);
			let executable = compiledProgram;
			// A separate static launcher keeps the program dependencies in its executable.
			if (manifest?.executable.kind === "path") {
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
			// Check the injection library even when the host cannot run the target program.
			if (isCross && manifest && arg.parameters === testCParameters) {
				const interpreter = await std.wrap.interpreterFromManifestInterpreter(
					manifest.interpreter,
					references,
				);
				tg.assert(
					interpreter?.kind === "ld-linux" || interpreter?.kind === "ld-musl",
				);
				const injection = tg.File.expect(interpreter.preloads?.[0]);
				const library = await std.file.elfExecutableMetadata(injection);
				tg.assert(
					library.arch === expectedArch &&
						library.needed?.includes(expectedLibc),
					`expected the injection library to target ${expectedTarget}, got ${library.arch} with ${library.needed?.join(", ")}`,
				);
			}
			if (separate) {
				const runtime = isCross ? "libstdc++.so.6" : "libc++.so.1";
				tg.assert(
					metadata.needed?.includes(runtime),
					`expected ${runtime} for ${expectedTarget}`,
				);
			}
			if (linkerFlavor && linkerFlavor !== "bfd") {
				await assertComment(executable, arg.sdkEnv, linkerFlavor, targetPrefix);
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

		// Run wrapped programs without the SDK environment, including targets that change only the libc or its version.
		if (
			proxiedLinker &&
			std.triple.archAndOs(expectedHost) ===
				std.triple.archAndOs(expectedTarget)
		) {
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

		const allTargets = await sdk.supportedTargets(env);
		const hasNativeCc =
			(await std.env.tryWhich({ env, name: "cc" })) !== undefined;
		const requestedTarget = canonicalTriple(expected.target);
		tg.assert(
			allTargets.includes(requestedTarget),
			`the SDK does not provide the requested target ${requestedTarget}`,
		);
		await Promise.all(
			allTargets.map(async (target) => {
				const { flavor } = await requireToolchain({
					env,
					host: expected.host,
					target,
				});
				// The linker proxy only wraps the target selected for this SDK.
				const proxiedLinker = proxyLinker && target === requestedTarget;

				// Check the linker signature for the linkers that record it in the executable.
				let linkerFlavor: ProxyTestArg["linkerFlavor"];
				if (expected.linker === "mold" || expected.linker === "bfd") {
					linkerFlavor = expected.linker;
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
					expected.toolchain === "llvm" && std.triple.os(target) === "linux"
						? testClangParameters
						: testCxxParameters,
					testCxxAtomicParameters,
				];
				if (flavor === "gnu" && std.triple.os(target) === "linux") {
					programs.push(testFortranParameters);
				}
				const version = std.triple.environmentVersion(target);
				if (std.triple.environment(target) === "gnu" && version) {
					programs.push(testGlibcVersionParameters(version));
					if (expected.toolchain === "llvm" && target !== expected.host) {
						await assertClangGlibc(
							toolchainDir,
							target,
							version,
							proxiedLinker,
						);
					}
				}
				const passthrough = proxiedLinker
					? await std.env.compose(env, { TANGRAM_LINKER_PASSTHROUGH: true })
					: undefined;
				for (const parameters of programs) {
					// Exercise the selected linker both implicitly and by its build-system flag.
					const fuseLd =
						parameters === testCxxAtomicParameters &&
						typeof expected.linker === "string" &&
						actualHostOs === "linux" &&
						std.triple.os(target) === "linux"
							? expected.linker
							: undefined;
					const options: ProxyTestArg = {
						flavor,
						...std.args.optional("fuseLd", fuseLd),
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
	targetPrefix = "",
) {
	const env = await std.env.compose(toolchain);
	const readelf =
		targetPrefix &&
		(await std.env.provides({ env, name: `${targetPrefix}readelf` }))
			? `${targetPrefix}readelf`
			: "readelf";
	const elfComment = await std
		.build(std.shBootstrap`${readelf} -p .comment ${exe} > ${tg.output}`)
		.env(env)
		.then(tg.File.expect);
	const text = await elfComment.text;
	tg.assert(
		text.includes(textToMatch),
		`expected ${textToMatch} in the ELF comment, got ${text}`,
	);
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

/** Throw the runtime glibc version across a shared-library boundary to exercise the target's C++ runtime and unwinder. */
async function assertClangGlibc(
	directory: tg.Directory,
	target: string,
	version: string,
	proxyLinker: boolean,
) {
	const source = tg.file`
		#include <gnu/libc-version.h>
		#include <stdexcept>
		void report() { throw std::runtime_error(gnu_get_libc_version()); }
	`;
	const main = tg.file`
		#include <cstdio>
		#include <stdexcept>
		void report();
		int main() {
			try { report(); }
			catch (const std::runtime_error &e) { puts(e.what()); return 0; }
			return 1;
		}
	`;
	const library = await std.build`
		mkdir ${tg.output}
		${target}-c++ -shared -fPIC -Wl,-soname,libversion.so -xc++ ${source} -o ${tg.output}/libversion.so
	`
		.env(directory)
		.then(tg.Directory.expect);
	const metadata = await std.file.elfExecutableMetadata(
		await library.get("libversion.so").then(tg.File.expect),
	);
	for (const name of ["libstdc++.so.6", "libgcc_s.so.1", "libc.so.6"]) {
		tg.assert(
			metadata.needed?.includes(name),
			`expected ${name} for ${target}`,
		);
	}
	const program = await std.build`
		${target}-c++ -xc++ ${main} -L${library} -lversion -o ${tg.output}
	`
		.env(directory)
		.then(tg.File.expect);
	const lib = await directory.get(`${target}/lib`).then(tg.Directory.expect);
	const loader = await lib
		.get(libc.interpreterName(target))
		.then(tg.File.expect);
	const manifest = await std.wrap.Manifest.read(program);
	if (proxyLinker) {
		tg.assert(manifest?.interpreter?.kind === "ld-linux");
		tg.assert(
			manifest.interpreter.path.components[0]?.value === loader.id,
			`expected the ${target} loader`,
		);
	} else {
		tg.assert(manifest === undefined);
	}
	if (
		std.triple.archAndOs(target) === std.triple.archAndOs(std.triple.host())
	) {
		const command = proxyLinker
			? program
			: tg`${loader} --inhibit-cache --library-path ${lib}:${library} ${program}`;
		const result = await std
			.run(std.shBootstrap`${command} > ${tg.output}`)
			.then(tg.File.expect);
		const actual = (await result.text).trim();
		tg.assert(
			actual === version,
			`expected glibc ${version} at runtime, got ${actual}`,
		);
	}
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

const testClangCSource = tg.file`
	#include <stdio.h>
	void hello(void) { puts("hello"); }
`;

const testClangParameters: ProxyTestParameters = {
	expectedOutput: "hello",
	lang: "c++",
	testProgram: tg.file`
		#include <stdexcept>
		extern "C" void hello(void);
		int main() {
			try { throw std::runtime_error("hello"); }
			catch (const std::exception &) { hello(); }
		}`,
	title: "clang-exceptions",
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

/** Check that each prefixed driver finds its own sysroot in both orders on PATH. */
export async function testLinuxCrossDrivers() {
	const host = std.triple.host();
	const arch =
		std.triple.os(host) === "darwin" || std.triple.arch(host) === "x86_64"
			? "aarch64"
			: "x86_64";
	const gnu = `${arch}-unknown-linux-gnu`;
	const musl = `${arch}-unknown-linux-musl`;
	for (const proxyLinker of [true, false]) {
		const args = { proxyLinker, toolchain: "llvm" as const };
		const [gnuSdk, muslSdk] = await Promise.all([
			sdk({ ...args, target: gnu }),
			sdk({ ...args, target: musl }),
		]);
		for (const order of [
			[gnuSdk, muslSdk],
			[muslSdk, gnuSdk],
		]) {
			const env = await std.env.compose(...order);
			for (const target of [gnu, musl]) {
				await sdk.assertCompiler({
					flavor: "llvm",
					host,
					parameters: testClangParameters,
					proxiedLinker: proxyLinker,
					sdkEnv: env,
					target,
				});
			}
		}
	}
	return true;
}

/** Check that an explicit linker overrides the supplied directory's default. */
export async function testSuppliedLinker() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk.tg.ts#testSuppliedLinker: requires Linux");
		return null;
	}
	const options = { proxyLinker: false, proxyStrip: false };
	for (const toolchain of ["gnu", "llvm"] as const) {
		const directory = await sdk({ ...options, toolchain, linker: "mold" });
		await assertSdk({
			...options,
			toolchain: directory,
			linker: toolchain === "gnu" ? "bfd" : "lld",
		});
	}

	// A raw LLVM distribution may provide only ld.lld.
	const host = sdk.canonicalTriple(std.triple.host());
	const raw = await tg.build(llvm.toolchain, { host, target: host });
	await assertSdk({
		...options,
		toolchain: await tg.directory(raw, { "bin/ld": null }),
		linker: "lld",
	});
	return true;
}

/** Check that an explicit linker runs even when every proxy is disabled. */
export async function testCustomLinker() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk.tg.ts#testCustomLinker: requires Linux");
		return null;
	}
	const raw = await sdk({ proxyLinker: false, proxyStrip: false });
	const linker = await tg.file(
		'#!/bin/sh\nset -e\n: > "$MARKER"\nexec "$REAL_LD" "$@"\n',
		{ executable: true },
	);
	for (const toolchain of ["gnu", "llvm"] as const) {
		for (const proxyLinker of [true, false]) {
			const directory = await sdk({
				linker,
				proxyLinker,
				proxyStrip: false,
				toolchain,
			});
			const executable = await std
				.build(std.shBootstrap`
				set -e
				echo 'int main(void) { return 0; }' | MARKER=linked cc -xc - -o ${tg.output}
				test -f linked
				MARKER=direct ld -v
				test -f direct
			`)
				.env(directory, { REAL_LD: tg`${raw}/bin/ld` })
				.then(tg.File.expect);
			const manifest = await std.wrap.Manifest.read(executable);
			tg.assert(
				(manifest !== undefined) === proxyLinker,
				`unexpected wrapper for ${toolchain} with a custom linker and proxyLinker=${proxyLinker}`,
			);
		}
	}
	return true;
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

/** The unprefixed strip proxy must preserve the architecture and wrapper of a cross-compiled executable. */
export async function testCrossStripOutput() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "linux") {
		console.log("skipped sdk.tg.ts#testCrossStripOutput: requires Linux");
		return null;
	}
	const arch = std.triple.arch(host) === "aarch64" ? "x86_64" : "aarch64";
	const target = sdk.canonicalTriple(`${arch}-linux`);
	for (const toolchain of ["gnu", "llvm"] as const) {
		const directory = await sdk({ target, toolchain });
		const output = await std
			.build(std.shBootstrap`
			set -e
			mkdir ${tg.output}
			cd ${tg.output}
			echo 'int main(void) { return 0; }' | ${target}-cc -g -xc - -o original
			strip -o stripped original
			if cmp -s original stripped; then
				echo "strip left the ${toolchain} executable unchanged" >&2
				exit 1
			fi
		`)
			.env(directory, std.bootstrap.sdk.prepareBootstrapUtils())
			.then(tg.Directory.expect);
		for (const name of ["original", "stripped"]) {
			const file = tg.File.expect(await output.get(name));
			const metadata = await std.file.executableMetadata(file);
			tg.assert(metadata.format === "elf" && metadata.arch === arch);
			tg.assert(
				await std.wrap.Manifest.read(file),
				`the ${name} ${toolchain} executable lost its wrapper`,
			);
		}
	}
	return true;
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

	// Check that a native musl program can load the zlib shipped with LLVM.
	const source = await tg.file`
		extern const char *zlibVersion(void);
		int main(void) { return zlibVersion()[0] == 0; }
	`;
	await std
		.build(std.shBootstrap`
		cc -xc ${source} -lz -o test-zlib
		./test-zlib > ${tg.output}
	`)
		.env(env);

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
			await Promise.all([
				assertDarwinToLinux(target),
				assertDarwinToLinux(target, false),
			]);
			return [target, true] as const;
		}),
	);
	return Object.fromEntries(results);
}

export async function assertDarwinToLinux(target: string, proxyLinker = true) {
	const host = std.triple.host();
	if (std.triple.os(host) !== "darwin") {
		throw new Error(`This test is only valid on Darwin`);
	}

	const sdkArg = { host, target, proxyLinker };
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
	const crossArch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	if (std.triple.os(host) === "darwin") {
		const target = `${crossArch}-apple-darwin`;
		return [
			{},
			{ proxyLinker: false },
			{ target },
			{ target, proxyLinker: false },
		];
	}

	const hostGnu = sdk.canonicalTriple(host);
	const hostMusl = std.triple.create(hostGnu, { environment: "musl" });
	const olderGnu = std.triple.create(hostGnu, { environmentVersion: "2.37" });
	const olderCrossGnu = std.triple.create(olderGnu, { arch: crossArch });
	const crossGnu = std.triple.create(hostGnu, { arch: crossArch });
	const crossMusl = std.triple.create(crossGnu, { environment: "musl" });

	// Exercise the built-in drivers with and without the linker proxy.
	const toolchains: Array<sdk.ArgObject> = [
		{},
		{ host: hostMusl },
		{ host: olderGnu },
		{ host: hostGnu, target: olderGnu },
		{ host: hostGnu, target: olderCrossGnu },
		{ host: hostGnu, target: hostMusl },
		{ host: hostMusl, target: hostGnu },
		{ host: hostGnu, target: crossGnu },
		{ host: hostGnu, target: crossMusl },
		{ host: hostMusl, target: crossMusl },
		{ host: hostMusl, target: crossGnu },
		{ toolchain: "llvm" },
		{ host: hostMusl, toolchain: "llvm" },
		{ host: hostGnu, target: olderGnu, toolchain: "llvm" },
		{ host: hostGnu, target: olderCrossGnu, toolchain: "llvm" },
		{ host: hostGnu, target: crossGnu, toolchain: "llvm" },
		{ host: hostGnu, target: crossMusl, toolchain: "llvm" },
		{ host: hostMusl, target: crossGnu, toolchain: "llvm" },
		{ host: hostMusl, target: crossMusl, toolchain: "llvm" },
		{ host: hostGnu, target: hostMusl, toolchain: "llvm" },
		{ host: hostMusl, target: hostGnu, toolchain: "llvm" },
	];

	// Check each named linker on the native host and a different architecture.
	for (const toolchain of ["gnu", "llvm"] as const) {
		for (const linker of ["bfd", "lld", "mold"] as const) {
			toolchains.push(
				{ linker, toolchain },
				{ linker, target: crossGnu, toolchain },
			);
		}
	}
	return toolchains.flatMap((arg) => [arg, { ...arg, proxyLinker: false }]);
}

/** Validate the matrix on every supported host without building the toolchains. */
export async function testSdkArgs() {
	// A supplied toolchain can provide a glibc version unavailable to the built-in toolchain.
	const versioned = {
		host: "aarch64-linux",
		target: "x86_64-unknown-linux-gnu2.34",
	};
	let message;
	try {
		await sdk.arg({ ...versioned, toolchain: "llvm" });
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		message = error.message;
	}
	tg.assert(
		message?.includes(versioned.target),
		"expected a diagnostic naming the unavailable LLVM sysroot",
	);
	await sdk.arg({ ...versioned, toolchain: await tg.directory() });

	for (const host of std.triple.allHosts) {
		const args = await Promise.all(
			sdkTestArgs(host).map((arg) => sdk.arg({ host }, arg)),
		);
		const configurations = new Set<string>();
		for (const arg of args) {
			const key = JSON.stringify(arg);
			tg.assert(!configurations.has(key), `duplicate SDK configuration ${key}`);
			configurations.add(key);
		}
		// Every configuration must have a matching row with the linker proxy toggled.
		for (const arg of args) {
			const other = { ...arg, proxyLinker: !arg.proxyLinker };
			tg.assert(
				configurations.has(JSON.stringify(other)),
				`missing the other proxy setting for ${JSON.stringify(arg)}`,
			);
		}
		const enabled = args.filter((arg) => arg.proxyLinker);
		const native = enabled.filter((arg) => arg.host === arg.target);
		const cross = enabled.filter((arg) => arg.host !== arg.target);
		if (std.triple.os(host) === "darwin") {
			tg.assert(
				native.length === 1 && cross.length === 1,
				`expected native and cross SDKs for ${host}`,
			);
			continue;
		}
		// Each compiler has three named linkers, in addition to the default runtime combinations.
		for (const group of [native, cross]) {
			const names = group
				.filter((arg) => arg.linker)
				.map((arg) => `${arg.toolchain}-${arg.linker}`);
			tg.assert(
				new Set(names).size === 6,
				`missing a compiler and linker pair for ${host}`,
			);
		}
		tg.assert(
			native.some(
				(arg) =>
					arg.toolchain === "llvm" &&
					std.triple.environment(arg.host) === "musl",
			),
			`missing native musl Clang for ${host}`,
		);
		tg.assert(
			native.some((arg) => std.triple.environmentVersion(arg.host) === "2.37"),
			`missing glibc 2.37 for ${host}`,
		);
		tg.assert(cross.length === 22, `incomplete cross SDK matrix for ${host}`);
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
