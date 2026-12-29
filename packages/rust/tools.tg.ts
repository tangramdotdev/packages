import * as std from "std" with { source: "../std" };
import cargoScript from "./cargo.sh" with { type: "file" };
import { compiler } from "./compiler.tg.ts";
import { proxy as buildProxy } from "./proxy.tg.ts";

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

export function rustTriple(triple: string): string {
	return std.sdk.canonicalTriple(triple);
}

export async function tools(...args: tg.Args<ToolchainArg>) {
	const { rust, sdks } = await configure(...args);
	return std.env.compose(...sdks, rust);
}

/** Configure the compilers and SDKs shared by the toolchain and the standalone Rust directory. */
export async function configure(...args: tg.Args<ToolchainArg>) {
	const arg = await tg.Args.apply<
		ToolchainArg,
		tg.ValueOrMaybeMutationMap<ToolchainArg>,
		ToolchainArg
	>({
		args,
		map: (arg) => arg,
		reduce: { sdk: std.sdk.mergeArg, targets: "append" },
	});
	const host = rustTriple(arg.host ?? std.triple.host());
	const target = arg.target ? rustTriple(arg.target) : host;
	const cross = host !== target;
	const linux = std.triple.os(host) === "linux";
	const options = {
		...std.sdk.argObject(arg.sdk),
		...(arg.unwrapped ? { embedWrapper: false, proxyLinker: true } : {}),
	};
	const native = await tg.build(std.sdk, options, { host, target: host });
	const sdk = cross
		? await tg.build(std.sdk, options, { host, target })
		: native;
	const sdks = cross ? [native, sdk] : [native];
	const nativeDriver = linkerDriver(native, host, host, options.toolchain);
	const drivers = await tg.resolve({
		native: nativeDriver,
		target: cross
			? linkerDriver(sdk, host, target, options.toolchain)
			: nativeDriver,
	});
	const linker = await linkerEnvironment(
		host,
		target,
		sdk,
		drivers,
		arg.unwrapped,
	);
	const rust = await compiler({
		...std.args.optional("channel", arg.channel),
		development: true,
		host,
		targets: [target, ...(arg.targets ?? [])],
	});
	const env = await std.env.arg(...sdks, rust, linker);

	// Bind Cargo's tools and defaults once. Only the proxy and unwrapped cross builds need the shell.
	const proxy = arg.proxy === false ? undefined : await buildProxy();
	const direct = await directLinkerWrapper(host, target);
	const crossTarget = arg.unwrapped && cross ? target : "";
	if (proxy) {
		env.SOURCE_DATE_EPOCH = await tg.Mutation.setIfUnset("946684800");
		env.TGRUSTC_SANDBOX_SDK = sdk;
		env.TGRUSTC_SANDBOX_TOOLCHAIN = rust;
		env.TGRUSTC_HOST_CARGO = await tg.Mutation.setIfUnset("1");
	} else if (direct) {
		env.RUSTC_WRAPPER = await tg.Mutation.setIfUnset(direct);
	}
	const cargo =
		proxy || crossTarget
			? std.wrap(std.wrap.defaultShell({ includeUtils: false }), {
					args: [
						cargoScript,
						tg`${rust}/bin/cargo`,
						proxy ? tg`${proxy}/bin/tgrustc` : "",
						direct ?? "",
						crossTarget,
					],
					env,
				})
			: std.wrap(rust.get("bin/cargo").then(tg.File.expect), { env });

	// Give plain rustc the SDK linker without changing the compiler Cargo passes to its wrappers.
	const rustc = linux
		? await wrapRustc(rust, sdks, host, target, drivers)
		: undefined;
	return {
		rust: await tg.directory(rust, {
			"bin/cargo": cargo,
			...(rustc ? { "bin/rustc": rustc } : {}),
		}),
		sdks,
	};
}

type Driver = string | tg.Template | tg.File;
type Drivers = { native: Driver; target: Driver };

/** Bind an explicit Linux selection to its own SDK, even when another SDK comes first on PATH. */
async function linkerDriver(
	sdk: tg.Directory,
	host: string,
	target: string,
	toolchain: std.sdk.ArgObject["toolchain"],
): Promise<Driver> {
	const cross = host !== target;
	// Keep the default names so existing Cargo fingerprints and overrides still work.
	if (
		toolchain == null ||
		std.triple.os(host) !== "linux" ||
		std.triple.os(target) !== "linux"
	) {
		if (cross) return `${target}-cc`;
		return std.triple.os(host) === "darwin" ? "clang" : "gcc";
	}

	const name = cross ? `${target}-cc` : "cc";
	const driver = await sdk.tryGet(`bin/${name}`);
	tg.assert(
		driver instanceof tg.File,
		`missing SDK driver ${name} for Rust target ${target}`,
	);
	const path = await tg`${sdk}/bin/${name}`;
	if (std.triple.environment(target) !== "gnu") return path;

	// Rust's GNU/Linux standard library links -lgcc_s even when Clang uses compiler-rt.
	// Cross drivers use the target's own GNU runtime. Native LLVM can borrow just
	// the unwinder from the host SDK already used to install the prebuilt compiler.
	const root = cross ? `${target}/` : "";
	let runtime;
	for (const dir of ["lib", "lib64"]) {
		const base = `${root}${dir}/libgcc_s.so`;
		runtime = await sdk.tryGet(`${base}.1`);
		if (!(runtime instanceof tg.File)) continue;
		if ((await sdk.tryGet(base)) instanceof tg.File) return path;
		break;
	}
	if (!runtime && !cross && toolchain === "llvm") {
		const hostSdk = await tg.build(std.sdk, { host });
		runtime = await hostSdk.tryGet("lib/libgcc_s.so.1");
	}
	tg.assert(
		runtime instanceof tg.File,
		`Rust target ${target} requires libgcc_s.so.1 in its SDK`,
	);
	// The GNU libgcc_s.so linker script also asks for static libgcc. Link the
	// shared object directly so Clang keeps its own builtins and startup files.
	const libraries = tg.directory({
		"libgcc_s.so": tg.symlink("libgcc_s.so.1"),
		"libgcc_s.so.1": runtime,
	});
	return std.wrap(tg.symlink(path), {
		args: [tg`-L${libraries}`],
		interpreter: null,
		merge: false,
	});
}

/** Read the target for direct invocations of rustc, including Cargo with the proxy disabled. */
function rustcTarget(host: string) {
	return `target=${host}
previous=
for arg in "$@"; do
	case "$arg" in
		--target=*) target="\${arg#*=}" ;;
		*) if [ "$previous" = --target ]; then target="$arg"; fi ;;
	esac
	previous="$arg"
done`;
}

/** Prepend the SDK linker for configured Linux targets so that a later linker argument takes precedence. */
async function wrapRustc(
	rust: tg.Directory,
	sdks: tg.Directory[],
	host: string,
	target: string,
	drivers: Drivers,
) {
	const linker = lldFilterScript("TANGRAM_RUSTC_LINKER");
	const cross =
		host !== target && std.triple.os(target) === "linux"
			? tg`${target}) export TANGRAM_RUSTC_LINKER="${drivers.target}" ;;`
			: "";
	return std.wrap(std.wrap.defaultShell({ includeUtils: false }), {
		env: std.env.arg(...sdks),
		args: [
			"-c",
			tg`
${rustcTarget(host)}
case "$target" in
	${host}) export TANGRAM_RUSTC_LINKER="${drivers.native}" ;;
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
	drivers: Drivers,
	unwrapped?: ToolchainArg["unwrapped"],
) {
	const os = std.triple.os(rustHost);
	const crossCompiling = target !== rustHost;

	// On Linux targets other than x86_64, stable rustc needs a linker script to drop -fuse-ld=lld.
	const lldFilter =
		std.triple.os(target) === "linux" && std.triple.arch(target) !== "x86_64"
			? await lldFilterScript("TANGRAM_CARGO_TARGET_LINKER")
			: undefined;
	const key = `CARGO_TARGET_${tripleToEnvVar(target, true)}_LINKER`;
	const env: Record<string, tg.Template.Arg> = {
		[key]: lldFilter ?? drivers.target,
		RUST_TARGET: target,
		CARGO_REGISTRIES_CRATES_IO_PROTOCOL: "sparse",
	};
	if (lldFilter) env["TANGRAM_CARGO_TARGET_LINKER"] = drivers.target;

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
		if (os === "linux") {
			const hostKey = `CARGO_TARGET_${tripleToEnvVar(rustHost, true)}_LINKER`;
			if (std.triple.arch(rustHost) !== "x86_64") {
				env[hostKey] = await lldFilterScript("TANGRAM_CARGO_HOST_LINKER");
				env["TANGRAM_CARGO_HOST_LINKER"] = drivers.native;
			} else if (typeof drivers.native !== "string") {
				env[hostKey] = drivers.native;
			}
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
	const driver =
		typeof drivers.target === "string"
			? await sdk.get(`bin/${drivers.target}`).then(tg.File.expect)
			: drivers.target instanceof tg.Template
				? await tg.symlink(drivers.target)
				: drivers.target;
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

/** Keep the SDK linker when the caller disables tgrustc on x86_64 GNU/Linux. */
function directLinkerWrapper(host: string, target: string) {
	const gnu = "x86_64-unknown-linux-gnu";
	if (host !== gnu && target !== gnu) return undefined;
	// Bash preserves Cargo's environment variables with hyphens in their names.
	return tg.file(
		`#!/usr/bin/env bash
${rustcTarget(host)}
if [ "$target" = ${gnu} ]; then
	case "$*" in
		*linker-features=*|*linker_features=*) ;;
		*) set -- "$@" -C linker-features=-lld ;;
	esac
fi
exec "$@"
`,
		{ executable: true },
	);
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
