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

export type Arg = ToolchainArg & {
	config?: tg.File.Arg;
};

export function rustTriple(triple: string): string {
	return std.sdk.canonicalTriple(triple);
}

export async function tools(...args: tg.Args<ToolchainArg>) {
	const env = await cargoEnvironment(...args);
	if (env.TGRUSTC_TOOL_INPUTS) await bindHostInputs(env);
	return env;
}

/** Package builds add their own dependencies before binding host inputs. */
export async function cargoEnvironment(...args: tg.Args<ToolchainArg>) {
	const { rust, sdks, inputs } = await configure(false, ...args);
	return std.env.compose(
		...sdks,
		rust,
		inputs.length
			? { TGRUSTC_TOOL_INPUTS: tg.Template.join(":", ...inputs) }
			: null,
	);
}

/** Configure the compilers and SDKs shared by the toolchain and the standalone Rust directory. */
export async function configure(standalone: boolean, ...args: tg.Args<Arg>) {
	const arg = await tg.Args.apply<Arg, tg.ValueOrMaybeMutationMap<Arg>, Arg>({
		args,
		map: (arg) => arg,
		reduce: { sdk: std.sdk.mergeArg, targets: "append" },
	});
	const host = rustTriple(arg.host ?? std.triple.host());
	const target = arg.target ? rustTriple(arg.target) : host;
	const cross = host !== target;
	const linux = std.triple.os(host) === "linux";
	const rust = await compiler({
		...std.args.optional("channel", arg.channel),
		development: true,
		host,
		targets: [target, ...(arg.targets ?? [])],
	});
	const options = {
		...std.sdk.argObject(arg.sdk),
		...(arg.unwrapped ? { embedWrapper: false, proxyLinker: true } : {}),
	};
	const native = await tg.build(std.sdk, options, { host, target: host });
	const sdk = cross
		? await tg.build(std.sdk, options, { host, target })
		: native;
	const sdks = cross ? [native, sdk] : [native];
	const nativeLinker = await hostLinker(host, native, options.toolchain);
	const linker = await linkerEnvironment(
		host,
		target,
		sdk,
		nativeLinker,
		arg.unwrapped,
	);

	// Bind Cargo's tools and defaults once. Only the proxy and unwrapped cross builds need the shell.
	const proxy = arg.proxy === false ? undefined : await buildProxy();
	const cargoTools =
		proxy && linux
			? await tg.directory(rust, { "bin/rustdoc": wrapRustdoc(rust, proxy) })
			: rust;
	const env = await std.env.arg(...sdks, cargoTools, linker);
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
	// Cargo adds rustc's sysroot libraries to the loader path for scripts
	// and tests. The wrapped compiler declares that installation.
	const inputs: Array<tg.Artifact> = [];
	if (proxy) {
		const driver = await rust.get("bin/rustc").then(tg.File.expect);
		const roots = tg.Value.objects([
			env,
			proxy,
			...sdks,
			...(await driver.dependencyObjects),
		]);
		inputs.push(...roots.filter(tg.Artifact.is));
		if (standalone) await bindHostInputs(env, inputs);
	}
	const binary = rust.get("bin/cargo").then(tg.File.expect);
	const cargoArgs =
		arg.config === undefined ? [] : ["--config", tg.file(arg.config)];
	const cargo =
		proxy || crossTarget
			? std.wrap(std.wrap.defaultShell({ includeUtils: false }), {
					args: [
						cargoScript,
						arg.config === undefined
							? tg`${rust}/bin/cargo`
							: std.wrap(binary, { args: cargoArgs, host }),
						proxy ? tg`${proxy}/bin/tgrustc` : "",
						direct ?? "",
						crossTarget,
						// Only a Linux sandbox has a private /tmp in which a test can find Cargo's paths.
						std.triple.os(host) === "linux" ? target : "",
					],
					env,
				})
			: std.wrap(binary, { args: cargoArgs, env });

	// Give plain rustc the SDK linker without changing the compiler Cargo passes to its wrappers.
	const rustc = linux
		? await wrapRustc(rust, sdks, host, target, nativeLinker)
		: undefined;
	return {
		rust: await tg.directory(cargoTools, {
			"bin/cargo": cargo,
			...(rustc ? { "bin/rustc": rustc } : {}),
		}),
		sdks,
		inputs,
	};
}

/** Rust links -lgcc_s on GNU/Linux even when native Clang uses compiler-rt. */
async function hostLinker(
	host: string,
	native: tg.Directory,
	toolchain: std.sdk.ArgObject["toolchain"],
) {
	if (std.triple.os(host) === "darwin") return "clang";
	if (!toolchain || toolchain === "gnu") return "cc";
	if (std.triple.environment(host) !== "gnu") return "cc";

	// The LLVM cross drivers already use their target's GNU runtimes.
	// For native LLVM, borrow just the unwinder from the SDK that installs Rust.
	let runtime = await native.tryGet("lib/libgcc_s.so.1");
	if (runtime && (await native.tryGet("lib/libgcc_s.so"))) return "cc";
	if (!runtime && toolchain === "llvm") {
		const gnu = await tg.build(std.sdk, { host });
		runtime = await gnu.tryGet("lib/libgcc_s.so.1");
	}
	tg.assert(
		runtime instanceof tg.File,
		`Rust target ${host} requires libgcc_s.so.1 in its SDK`,
	);

	// Bypass the GNU linker script, which would also pull in static libgcc.
	const libraries = tg.directory({
		"libgcc_s.so": tg.symlink("libgcc_s.so.1"),
		"libgcc_s.so.1": runtime,
	});
	return std.wrap(tg.symlink(tg`${native}/bin/cc`), {
		args: [tg`-L${libraries}`],
		interpreter: null,
		merge: false,
	});
}

/** Cargo also passes the target runner to rustdoc. Leave temporary doctest executables with rustdoc and preserve any project runner. */
function wrapRustdoc(rust: tg.Directory, proxy: tg.Directory) {
	return std.wrap(tg`
args=()
while [ "$#" -gt 0 ]; do
	if [ "$1" = --test-runtool ] && [ "\${2:-}" = "${proxy}/bin/tgrustc" ] &&
		[ "\${3:-}" = --test-runtool-arg ] && [ "\${4:-}" = test ]; then
		shift 4
		break
	fi
	args+=("$1")
	shift
done
exec "${rust}/bin/rustdoc" "\${args[@]}" "$@"
`);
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
	nativeLinker: string | tg.File,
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
${rustcTarget(host)}
case "$target" in
	${host}) export TANGRAM_RUSTC_LINKER="${nativeLinker}" ;;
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
	nativeLinker: string | tg.File,
	unwrapped?: ToolchainArg["unwrapped"],
) {
	const os = std.triple.os(rustHost);
	const crossCompiling = target !== rustHost;
	const targetLinker = crossCompiling ? `${target}-cc` : nativeLinker;

	// On Linux targets other than x86_64, stable rustc needs a linker script to drop -fuse-ld=lld.
	const lldFilter =
		std.triple.os(target) === "linux" && std.triple.arch(target) !== "x86_64"
			? await lldFilterScript("TANGRAM_CARGO_TARGET_LINKER")
			: undefined;
	const key = `CARGO_TARGET_${tripleToEnvVar(target, true)}_LINKER`;
	const env: Record<string, tg.Template.Arg> = {
		[key]: lldFilter ?? targetLinker,
		RUST_TARGET: target,
		CARGO_REGISTRIES_CRATES_IO_PROTOCOL: "sparse",
	};
	if (lldFilter) env["TANGRAM_CARGO_TARGET_LINKER"] = targetLinker;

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
		const hostKey = `CARGO_TARGET_${tripleToEnvVar(rustHost, true)}_LINKER`;
		if (os === "linux" && std.triple.arch(rustHost) !== "x86_64") {
			env[hostKey] = await lldFilterScript("TANGRAM_CARGO_HOST_LINKER");
			env["TANGRAM_CARGO_HOST_LINKER"] = nativeLinker;
		} else if (nativeLinker instanceof tg.File) {
			env[hostKey] = nativeLinker;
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
		typeof targetLinker === "string"
			? await sdk.get(`bin/${targetLinker}`).then(tg.File.expect)
			: targetLinker;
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

/** An unsandboxed command has no process identity. Give the host proxy a
 * completed result to read, keeping the process locator out of rustc commands. */
export async function bindHostInputs(
	env: std.env.EnvObject,
	...extra: Array<tg.Value>
) {
	const objects = tg.Value.objects([env, ...extra]).filter(tg.Artifact.is);
	const process = await tg.spawn(toolchainInputs, objects).sandbox(true);
	await process.output();
	env.TGRUSTC_TOOLCHAIN_PROCESS = String(process.id);
}

export function toolchainInputs(inputs: Array<tg.Artifact>) {
	return [...new Map(inputs.map((input) => [input.id, input])).values()];
}
