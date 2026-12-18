import {
	buildScript,
	defaultTarget,
	type Options,
	quote,
} from "./build_script.tg.ts";
import { compiler } from "./compiler.tg.ts";
import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };
import openssl from "openssl" with { source: "../openssl.tg.ts" };
import pkgconf from "pkgconf" with { source: "../pkgconf.tg.ts" };
import * as proxy_ from "./proxy.tg.ts";
import {
	env as developmentEnv,
	rustTriple,
	self,
	type ToolchainArg,
} from "./tangram.ts";

export type { Features } from "./build_script.tg.ts";

/** Fields shared between sandboxed `build()` and unsandboxed `run()`. */
type CommonArg = {
	/** The machine performing the compilation. */
	build?: string;

	/** Select stable, beta, nightly, or a dated channel. */
	channel?: string;

	/** Dependencies configuration. When provided, deps are resolved to env automatically. */
	deps?: std.deps.ConfigArg;

	/** Dependency argument overrides. Keys must match deps config keys. */
	dependencies?: std.packages.ResolvedDependencyArgs;

	/** Environment variables to set during the build. In a host build through the proxy, a compilation receives a variable of the caller's shell only if rustc reports that the compilation reads it, the linker reads it, such as `LIBRARY_PATH`, or Cargo sets it from the `[env]` table of its configuration or a build script's `cargo::rustc-env`, so a procedural macro that reads another with `std::env::var` sees it as unset unless it is declared here. Declare a variable here to give it to every compilation, as in a sandboxed build. `PATH` is the exception: a compilation keeps only the entries of `PATH` in Tangram. */
	env?: std.env.Arg;

	/** Machine that will run the compilation. */
	host?: string;

	/** Parent of the directory containing the Cargo.toml relative to the source dir if not at the expected location. */
	manifestSubdir?: string;

	/** Sandboxed builds through the proxy default to 256 jobs so Tangram can schedule the compilations. */
	parallelJobs?: number;

	/** Additional script to run prior to the build. */
	pre?: tg.Template.Arg;

	/** Use the rustc proxy for compilations and build scripts by default. Set this to false to run Cargo without the proxy. */
	proxy?: boolean;

	/** SDK configuration to use during the build. */
	sdk?: std.sdk.Arg;

	/** Source directory. */
	source?: tg.Directory;

	/** Environment to propagate to all dependencies in the subtree. */
	subtreeEnv?: std.env.Arg;

	/** SDK configuration to propagate to all dependencies in the subtree. */
	subtreeSdk?: std.sdk.Arg;

	/** Target triple for the build. */
	target?: string;

	/** The names of the variables, declared in `env` or from the caller's shell, that the build's code reads only with `env!` or `option_env!`, which rustc reports in a compilation's dependency information. Through the proxy, a compilation or a build script runs without the listed variables, and runs again with the ones that it reads, which rustc reports for a compilation and a build script reports with `cargo::rerun-if-env-changed`, so that a change to a value compiles again only the crates that read it. A procedural macro or a build script that reads a listed variable with `std::env::var` without reporting it sees it as unset. `PATH` reaches every compilation even if it is listed. Do not list a variable that rustc, the linker, or Cargo reads without reporting it, such as `MACOSX_DEPLOYMENT_TARGET`. */
	trackedEnv?: Array<string>;

	/** Should the default features get disabled? Default: false. */
	disableDefaultFeatures?: boolean;

	/** Features to enable during the build. */
	features?: Array<string>;

	/** Export native executables without Tangram wrappers or artifact dependencies. Host builds keep Cargo's outputs in the target directory. Use `std.unwrap` to export those executables. */
	unwrapped?: boolean | std.sdk.UnwrappedArg;

	/** Whether to use cargo vendor instead of the Tangram-native vendoring. */
	useCargoVendor?: boolean;
};

export type LegacyArg = CommonArg & {
	/** By default, cargo builds compile "out-of-tree", creating build artifacts in a mutable working directory but referring to an immutable source. Enabling `buildInTree` will instead first copy the source directory into the working build directory. Default: false. */
	buildInTree?: boolean;

	/** Capture cargo stderr to a file in the output, followed by the stderr that Cargo captured from each build script. Useful for inspection in tests. Default: false. */
	captureStderr?: boolean;

	/** If the build requires network access, provide a checksum or the string "any" to accept any result. */
	checksum?: tg.Checksum;

	/** Experimental. Include Cargo's target directory in the output as `target`, without the data of incremental compilation, so that a later build can start from it with `warmTargetDir`. The directory records the source and the environment of the build. The build compiles a copy of the source, as `buildInTree` does. Default: false. */
	keepTargetDir?: boolean;

	/** The sandbox memory bounds in bytes. A number sets the maximum. Defaults to a 4 GiB maximum. */
	memory?: number | tg.Sandbox.Resource | null;

	/** Should this build have network access? Must set a checksum to enable. Default: false. */
	network?: boolean;

	/** Workspace members to select with `--package`. When empty, cargo's own default member selection applies. */
	packages?: Array<string>;

	/** Should the build environment include pkg-config? Default: true. */
	pkgConfig?: boolean;

	/** The cargo build profile to use. Default: "release". */
	profile?: string;

	/** The flag that selects the cargo profile. Subcommands such as `nextest run` claim `--profile` for a profile of their own and accept the cargo profile as `--cargo-profile`. Default: "--profile". */
	profileFlag?: string;

	/** A name for the build process. */
	processName?: string;

	/** The cargo subcommand to invoke. May include subcommand-specific arguments, which are placed before the standard ones. Only the build subcommand copies the executables, and the static libraries of `staticlib` crates, into the output. Default: "build". */
	subcommand?: string;

	/** Use a temporary target directory and copy the executables into the output. Use `RunArg` to select a target directory outside Tangram. */
	scratchTargetDir?: false;

	/** Whether to generate a cargo timing report. Adds `--timings` to the cargo build command and includes the `cargo-timings/` directory in the output. Default: false. */
	timings?: boolean;

	/** Whether to enable verbose logging. */
	verbose?: boolean;

	/** Experimental. Start from the `target` directory in the output of an earlier build with `keepTargetDir`, so that Cargo compiles only the units that the changes to the source affect. The build gives each file that differs from the earlier source a modification time after that of every file in the target directory, and every other file of the source a time before it. The build starts from an empty target directory when its environment differs from that of the earlier build. The build compiles a copy of the source, as `buildInTree` does. On macOS, copying the directory out of the store can take longer than the compilation that it saves. */
	warmTargetDir?: tg.Directory;
};

/** The result of arg() - an LegacyArg with build, host, and source guaranteed to be resolved. */
export type LegacyResolvedArg = Omit<LegacyArg, "build" | "host" | "source"> & {
	build: string;
	host: string;
	source: tg.Directory;
};

/** The args for running Cargo on the host, with dependencies compiled through Tangram by default. */
export type RunArg = CommonArg &
	Pick<LegacyArg, "packages" | "profile" | "subcommand"> & {
		/** Cargo.lock file for vendoring (alternative to providing full source). An unwrapped build requires the full source instead. */
		cargoLock?: tg.File;

		/** When proxy is true, whether workspace members should be compiled directly via passthrough. An unwrapped build compiles workspace members through the proxy and does not support passthrough. Defaults to true when `targetDir` is set and false otherwise. */
		passthrough?: boolean;

		/** Keep the target directory of the workspace and compile the workspace incrementally in it, without a sandbox. `true` uses the directory that Cargo would choose, and a path uses that directory. By default, Cargo compiles every crate and runs every build script through the proxy, and writes to `target/tangram` in the workspace, unless the caller sets `CARGO_TARGET_DIR`. Both use Tangram's toolchain and SDK. */
		targetDir?: true | string;
	};

/** The resolved args for creating a command, with the build and host machines resolved. */
export type ResolvedRunArg = Omit<RunArg, "build" | "host"> & {
	build: string;
	host: string;
};

/** Resolve run args to a mutable arg object with the build and host machines and the host target directory. */
export async function runArg(
	...args: tg.Args<RunArg>
): Promise<ResolvedRunArg> {
	const { targetDir, ...rest } = await mergeArgs(...args);
	return { ...rest, ...(targetDir ? { targetDir } : {}) };
}

/** The fields of both `LegacyArg` and `RunArg`, which `build` merges before it selects a mode from `targetDir`. */
type MergedArg = LegacyArg &
	Omit<RunArg, "targetDir"> & { targetDir?: boolean | string };

/** Merge cargo args and resolve the build and host machines. */
async function mergeArgs(...args: tg.Args<MergedArg>) {
	const collect = await tg.Args.apply<
		MergedArg,
		tg.ValueOrMaybeMutationMap<MergedArg>,
		MergedArg
	>({
		args,
		map: async (arg) => arg,
		reduce: {
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			features: "append",
			sdk: (a, b) => std.sdk.mergeArg(a, b),
			subtreeEnv: (a, b) => std.env.arg(a ?? null, b ?? null),
			subtreeSdk: (a, b) => std.sdk.mergeArg(a, b),
			trackedEnv: "append",
		},
	});

	const { build: build_, host: host_, ...rest } = collect;

	const host = host_ ?? std.triple.host();
	const build = build_ ?? host;

	return {
		build,
		host,
		...rest,
	};
}

/** Resolve the source and the environment of a sandboxed or unwrapped build. */
async function requireSource(
	merged: Awaited<ReturnType<typeof mergeArgs>>,
): Promise<LegacyResolvedArg> {
	const { source, targetDir: _, ...rest } = merged;
	tg.assert(source !== undefined, "source must be defined");
	if (rest.env) rest.env = await std.env.arg(rest.env);
	return { source, ...rest };
}

/** Create a command to run Cargo on the host. The command uses Tangram's toolchain and SDK, and compiles every crate through the rustc proxy like `build` does, unless `targetDir` selects incremental compilation of the workspace. */
export async function run(...args: tg.Args<RunArg>): Promise<tg.Command> {
	const resolved = await runArg(...args);
	if (resolved.unwrapped) {
		const output = await legacyBuild({
			...resolved,
			targetDir: resolved.targetDir ?? true,
		});
		tg.assert(output instanceof tg.Command);
		return output;
	}
	return runCommand(resolved);
}

/** Create a command for `tg run -b`, which runs Cargo on the host and forwards trailing arguments. */
async function runCommand(resolved: ResolvedRunArg): Promise<tg.Command> {
	const {
		cargoLock,
		channel: channel_,
		disableDefaultFeatures = false,
		features = [],
		host,
		manifestSubdir,
		parallelJobs,
		pre,
		proxy = true,
		source,
		target: target_,
		targetDir,
		trackedEnv = [],
		useCargoVendor = false,
	} = resolved;
	const shareTarget = targetDir !== undefined;
	const passthrough = resolved.passthrough ?? shareTarget;
	const rustHost = rustTriple(host);
	const target = target_ ? rustTriple(target_) : rustHost;
	const crossCompiling = target !== rustHost;

	const detectedChannel = source
		? await readToolchainChannel(source)
		: undefined;
	const effectiveChannel = channel_ ?? detectedChannel ?? "stable";

	// Collect the name of each variable that the script exports, so that the record of the caller's environment leaves it out.
	const exported: Array<string> = [];

	let vendorSetup: string | tg.Template = "";
	if (cargoLock || useCargoVendor) {
		let cargoConfig: tg.Template;
		if (useCargoVendor) {
			tg.assert(source, "source is required when useCargoVendor is true");
			const manifests = await tg.build(extractCargoManifests, source);
			cargoConfig = await tg.build(vendoredSources, {
				source: manifests,
				useCargoVendor: true,
				...(manifestSubdir !== undefined ? { manifestSubdir } : {}),
			});
		} else {
			let lockFile: tg.File;
			if (cargoLock) {
				lockFile = cargoLock;
			} else {
				tg.assert(source, "source or cargoLock must be provided for vendoring");
				const sourcePath = manifestSubdir
					? await source.get(manifestSubdir).then(tg.Directory.expect)
					: source;
				lockFile = await sourcePath.get("Cargo.lock").then(tg.File.expect);
			}
			const vendoredDir = await tg.build(vendorDependencies, lockFile);
			cargoConfig = await tg`
[source.crates-io]
replace-with = "vendored-sources"

[source.vendored-sources]
directory = "${vendoredDir}"`;
		}
		vendorSetup = await tg`export CARGO_HOME="$(mktemp -d)"
mkdir -p "$CARGO_HOME"
cat > "$CARGO_HOME/config.toml" << 'VENDORCFG'
${cargoConfig}
VENDORCFG`;
		exported.push("CARGO_HOME");
	}

	const exports: Record<string, string> = {
		TGRUSTC_HOST_CARGO: "1",
		RUST_TARGET: target,
		CARGO_REGISTRIES_CRATES_IO_PROTOCOL: "sparse",
	};

	// Use the environment rather than `--target-dir` because the trailing arguments can select a subcommand that rejects the flag.
	if (typeof targetDir === "string") {
		exports["CARGO_TARGET_DIR"] = targetDir;
	}

	if (parallelJobs !== undefined) {
		exports["CARGO_BUILD_JOBS"] = `${parallelJobs}`;
	}

	if (trackedEnv.length > 0) {
		exports["TGRUSTC_TRACKED_ENV"] = trackedEnvValue(trackedEnv);
	}

	exported.push(...Object.keys(exports));

	const tools = await developmentTools({
		channel: effectiveChannel,
		host,
		proxy,
		...std.args.optional("sdk", resolved.sdk),
		target,
	});
	const { proxyDir } = tools;
	const proxySetup = await tg`${workspaceSetup(tools.rust)}
${shareTarget ? "" : 'export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$project_dir/target/tangram}"'}
${proxyScript(tools, passthrough)}`;
	exported.push("CARGO_TARGET_DIR", ...proxyVariables);

	const featureFlags: Array<string> = [];
	if (disableDefaultFeatures) {
		featureFlags.push("--no-default-features");
	}
	if (features.length > 0) {
		featureFlags.push(`--features "${features.join(",")}"`);
	}

	const insertedFlags = featureFlags.join(" ");
	const execLine = insertedFlags
		? `exec cargo "$1" ${insertedFlags} "\${@:2}"`
		: `exec cargo "$@"`;

	const depsEnv = await std.deps.env(resolved.deps, resolved, { utils: false });
	const env = await std.env.compose(tools.env, depsEnv);
	const names = Object.keys(env);
	exported.push(...names);

	// Give the build scripts that Cargo runs on the host a fixed source date, unless the caller sets one, so that a C compiler expands `__DATE__` and `__TIME__` to the same text in every build. A library that a build script compiles, such as mimalloc, otherwise differs between builds, and so does the key of each compilation that links it.
	const sourceDateSetup = exported.includes("SOURCE_DATE_EPOCH")
		? ""
		: `export SOURCE_DATE_EPOCH="\${SOURCE_DATE_EPOCH:-${sourceDateEpoch}}"`;
	exported.push("SOURCE_DATE_EPOCH");

	// Leave out of `exported` the variables that `pre` exports, because `pre` is arbitrary shell. The proxy takes a variable that `pre` exports with the caller's value for the caller's, and leaves it out of each compilation that does not name it in its dependency information.
	const preSetup = pre ? await tg`${pre}` : "";
	// When TGRUSTC_CARGO_RUN_ENV_LOG is set, dump the post-setup environment
	// to that path. Set the variable to the same value across two `tg run`
	// invocations to capture both for diffing — each run uses a suffix of
	// `$$.<nanos>` so the two captures land in distinct files even when the
	// base path matches. Diff the two to find tangram-resolved paths (or
	// other env vars) that drift between runs and invalidate cargo's
	// fingerprints.
	const envCapture = `
if [ -n "\${TGRUSTC_CARGO_RUN_ENV_LOG:-}" ]; then
	_cap_dir=$(dirname "$TGRUSTC_CARGO_RUN_ENV_LOG")
	_cap_base=$(basename "$TGRUSTC_CARGO_RUN_ENV_LOG")
	mkdir -p "$_cap_dir"
	_cap_path="$_cap_dir/$_cap_base.$$.$(date +%s%N)"
	{
		echo "# pid=$$ pwd=$PWD"
		echo "# rustc=$(command -v rustc 2>/dev/null || echo MISSING)"
		echo "# cargo=$(command -v cargo 2>/dev/null || echo MISSING)"
		echo "# rustc -vV:"
		rustc -vV 2>&1 | sed 's/^/#   /'
		echo
		env | LC_ALL=C sort
	} > "$_cap_path"
	echo "tgrustc: cargo.run env captured to $_cap_path" >&2
fi
`;
	const script = tg`#!/usr/bin/env bash
set -euo pipefail
${proxyDir !== undefined ? await callerEnvScript(proxyDir, exported) : ""}
${sourceDateSetup}
${vendorSetup}
${proxySetup}
${preSetup}
${envCapture}
${execLine}
`;

	return tg.command({
		args: ["-c", script, "--"],
		env: exports,
		executable: std.wrap(std.wrap.defaultShell({ includeUtils: false }), {
			env,
		}),
	});
}

/** The value of `SOURCE_DATE_EPOCH` in a host build whose caller sets none, which is the value in every std shell: midnight UTC on January 1, 2000, in seconds. */
const sourceDateEpoch = 946684800;

/** The modification times, in seconds since the epoch, that a build with a warm target directory gives the unchanged files of the source, the files of the target directory, and the changed files of the source. Cargo compiles a unit again when a file that it read is newer than the unit's dependency information. */
const warmSourceTime = 946684800;
const warmTargetTime = warmSourceTime + 86400;
const warmChangedTime = warmTargetTime + 86400;

/** Format a time in seconds since the epoch for `touch -d`, whose BSD and GNU versions both accept an ISO 8601 time. */
function touchTime(seconds: number) {
	return new Date(seconds * 1000).toISOString();
}

export type Arg = Omit<LegacyArg, "source" | "dependencies"> &
	ToolchainArg &
	Omit<Options, "vendorConfig"> &
	std.args.Execution & {
		/** A directory is an immutable snapshot. A path selects a live workspace. */
		source?: tg.Directory | string;
		/** Compile workspace members and run build scripts locally. */
		passthrough?: boolean;
		dependencies?: std.args.DependencyArgs;
		phases?: std.phases.Arg | Array<std.phases.Arg>;
		debug?: boolean;
	};

export type ResolvedArg = Arg & {
	build: string;
	host: string;
	source: tg.Directory | string;
};

export async function arg(...args: tg.Args<Arg>): Promise<ResolvedArg> {
	// Keep mutations and hooks intact until the build script supplies the phase bodies.
	type Merged = Omit<Arg, "phases"> & { phases: Array<std.phases.Arg> };
	const merged = await tg.Args.apply<Arg, Merged, Merged>({
		args,
		map: (arg) =>
			({
				...arg,
				phases: Array.isArray(arg.phases)
					? arg.phases
					: arg.phases
						? [arg.phases]
						: [],
			}) as Merged,
		reduce: {
			dependencies: "merge",
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			features: "append",
			phases: "append",
			sdk: (a, b) => std.sdk.mergeArg(a, b),
			subtreeEnv: (a, b) => std.env.compose(a ?? null, b ?? null),
			subtreeSdk: (a, b) => std.sdk.mergeArg(a, b),
			trackedEnv: "append",
		},
	});
	const { source, targetDir } = merged;
	tg.assert(source, "provide a source directory or a live workspace path");
	const host = merged.host ?? std.triple.host();
	const persistent = targetDir === true || typeof targetDir === "string";
	tg.assert(targetDir !== "", "the target directory path cannot be empty");
	const needsHost = typeof source === "string" || persistent;
	tg.assert(
		!needsHost || !merged.sandbox,
		"a live source or a persistent target directory requires sandbox: false",
	);
	tg.assert(
		!persistent || !(merged.keepTargetDir || merged.warmTargetDir),
		"target snapshots require a private target directory",
	);
	tg.assert(
		(!needsHost && merged.sandbox !== false) ||
			!(merged.unwrapped && merged.passthrough),
		"an unwrapped host build does not support passthrough",
	);
	return {
		...merged,
		build: merged.build ?? host,
		host,
		source,
		sandbox: merged.sandbox ?? !needsHost,
	};
}

function absolute(path: string, base: string) {
	return path.startsWith("/") ? path : tg.path.join(base, path);
}

async function projectChannel(source: string | tg.Directory) {
	if (source instanceof tg.Directory) return readToolchainChannel(source);
	const path = tg.path.join(source, "rust-toolchain.toml");
	if (!(await tg.host.exists(path))) return undefined;
	const text = tg.encoding.utf8.decode(await tg.host.readFile(path));
	return channelFromToml(text);
}

/** Run the Cargo build script and check in only its installed output. */
export async function build(...args: tg.Args<Arg>): Promise<tg.Directory> {
	const resolved = await arg(...args);
	const {
		bootstrap,
		build,
		captureStderr,
		host,
		keepTargetDir,
		manifestSubdir,
		network,
		sandbox,
		timings,
		trackedEnv,
		unwrapped,
		warmTargetDir,
	} = resolved;
	const source =
		typeof resolved.source === "string"
			? absolute(resolved.source, tg.process.cwd)
			: resolved.source;
	const live = typeof source === "string";
	const targetDir =
		typeof resolved.targetDir === "string"
			? absolute(resolved.targetDir, live ? source : tg.process.cwd)
			: resolved.targetDir;
	const rustHost = rustTriple(build);
	const target = rustTriple(resolved.target ?? host);
	const os = std.triple.os(rustHost);
	const warm = keepTargetDir || warmTargetDir !== undefined;
	const copy = warm || resolved.buildInTree;
	tg.assert(
		!copy || !targetDir,
		"a persistent target requires the original source",
	);
	if (
		os === "linux" &&
		std.triple.os(target) === "darwin" &&
		!unwrapped &&
		!bootstrap
	)
		throw new Error("a macOS build on Linux requires unwrapped output");

	const additions = await std.deps.env(resolved.deps, resolved, {
		utils: false,
	});
	const envs: tg.Args<std.env.Arg> = [];
	if (!bootstrap) {
		const channel = resolved.channel ?? (await projectChannel(source));
		const sdk = await std.sdk.mergeArg(resolved.subtreeSdk, resolved.sdk);
		envs.push(
			developmentEnv({
				...resolved,
				host: rustHost,
				target,
				...std.args.optional("channel", channel),
				...std.args.optional("sdk", sdk),
			}),
		);
		if (resolved.pkgConfig !== false)
			envs.push(tg.build(pkgconf, { host: build }));
		if (network) {
			const cert = tg`${std.caCertificates()}/cacert.pem`;
			envs.push({ SSL_CERT_FILE: cert, CARGO_HTTP_CAINFO: cert });
		}
	}
	envs.push(additions);
	const tools = await std.env.compose(...envs);
	const settings: tg.Args<std.env.Arg> = [];
	if (sandbox) {
		settings.push({ TGRUSTC_ISOLATED: "1" });
		if (!live && resolved.proxy !== false && (!bootstrap || resolved.env))
			settings.push({
				TGRUSTC_RUNNER_WORKSPACE: tg.build(filterRunnerWorkspace, source),
			});
	} else {
		settings.push({ TGRUSTC_BUILD_ENV: Object.keys(tools).join(" ") });
	}
	if (resolved.passthrough !== undefined)
		settings.push({ TGRUSTC_PASSTHROUGH: resolved.passthrough ? "1" : "0" });
	if (trackedEnv?.length)
		settings.push({ TGRUSTC_TRACKED_ENV: trackedEnvValue(trackedEnv) });
	if (resolved.parallelJobs !== undefined)
		settings.push({ CARGO_BUILD_JOBS: String(resolved.parallelJobs) });
	if (resolved.verbose)
		settings.push({
			CARGO_TERM_VERBOSE: "true",
			RUSTFLAGS: tg.Mutation.suffix("-v", " "),
		});
	const env = await std.env.compose(tools, ...settings);

	// Keep Cargo's own registry and configuration when sharing compilation state.
	let vendor: tg.Template | null = null;
	if ((!live && !targetDir) || resolved.useCargoVendor) {
		const config = await vendoredSources({
			source:
				resolved.useCargoVendor && !live
					? await tg.build(extractCargoManifests, source)
					: source,
			...std.args.optional("manifestSubdir", manifestSubdir),
			...std.args.optional("useCargoVendor", resolved.useCargoVendor),
			...std.args.optional("bootstrap", bootstrap),
			...std.args.optional("sandbox", sandbox),
			env: tools,
		});
		vendor = await tg`export CARGO_HOME="$work/cargo"
mkdir -p "$CARGO_HOME"
cat > "$CARGO_HOME/config.toml" <<'CONFIG'
${config}
CONFIG`;
	}

	const { target: _, targetDir: __, ...options } = resolved;
	const phases = buildScript({
		...options,
		// A project can override registry sources from CARGO_HOME. Give the vendored configuration command-line precedence.
		vendorConfig: vendor !== null,
		...std.args.optional("targetDir", targetDir),
		...(target !== rustHost ? { target } : {}),
	});
	const snapshot =
		live && warm
			? await std
					.run(
						std.sh({
							bootstrap: !!bootstrap,
						})`cp -R ${quote(source)} "$TANGRAM_OUTPUT"`,
					)
					.env(tools)
					.then(tg.Directory.expect)
			: source;
	const path = typeof snapshot === "string" ? quote(snapshot) : snapshot;
	const prepareSource = copy
		? tg`mkdir "$work/source"
cp -R ${path}/. "$work/source"
chmod -R u+w "$work/source"
export TGRUSTC_SOURCE_DIR="$work/source"`
		: tg`export TGRUSTC_SOURCE_DIR=${path}`;
	const prepareSourceTimes = warm
		? tg`find "$TGRUSTC_SOURCE_DIR" -exec touch -h -d ${touchTime(warmSourceTime)} {} +`
		: null;
	const pre = resolved.pre;
	// Identify the environment and the script that runs before Cargo in a build that keeps or reuses a target directory, because Cargo does not track every input that they provide, such as the linker that it runs by name Leave out the workspace that the proxy gives to build scripts, which changes with the source.
	const environment = warm
		? (
				await tg.command({
					args: [await tg`${pre ?? ""}`],
					env: await std.env.compose(env, {
						TGRUSTC_RUNNER_WORKSPACE: tg.Mutation.unset(),
					}),
					executable: { path: "/bin/sh" },
				})
			).id
		: undefined;

	// Start from the earlier target directory when the earlier build had the same environment. Give its files a modification time after that of every unchanged file of the source and before that of every changed file.
	let restoreTarget: tg.Template | null = null;
	if (warmTargetDir !== undefined) {
		const previousEnvironment = await warmTargetDir
			.get(".tangram-environment")
			.then(tg.File.expect)
			.then((file) => file.text);
		if (previousEnvironment === environment) {
			const previousSource = await warmTargetDir
				.get(".tangram-source")
				.then(tg.Directory.expect);
			const targetDirectory = await tg.directory(warmTargetDir, {
				".tangram-environment": null,
				".tangram-source": null,
			});
			tg.assert(snapshot instanceof tg.Directory);
			const changed = await changedSourcePaths(previousSource, snapshot);
			// Copy the extended attributes that record the dependencies of each file, which the BSD `cp` copies by default, and do not preserve hard links, because Cargo writes some files in place. Do not preserve ownership, which a sandbox on Linux cannot set.
			const copyFlags =
				os === "darwin" ? "-R" : "-a --no-preserve=links,ownership";
			const touchChanged =
				changed.length > 0
					? tg`(cd "$TGRUSTC_SOURCE_DIR" && xargs -d '\\n' touch -h -d ${touchTime(warmChangedTime)} -- < ${tg.file(`${changed.join("\n")}\n`)})`
					: null;
			restoreTarget = await tg.Template.join(
				"\n",
				tg`cp ${copyFlags} ${targetDirectory}/. "$CARGO_TARGET_DIR"`,
				tg`chmod -R u+w "$CARGO_TARGET_DIR"`,
				tg`find "$CARGO_TARGET_DIR" -exec touch -h -d ${touchTime(warmTargetTime)} {} +`,
				touchChanged,
			);
		} else {
			console.log(
				"the environment differs from that of the warm target directory, so the build starts from an empty target directory",
			);
		}
	}

	const prepare = tg.Template.join(
		"\n",
		phases.prepare,
		vendor,
		prepareSource,
		prepareSourceTimes,
		restoreTarget,
		pre ?? null,
		tg`cd "$TGRUSTC_SOURCE_DIR"/${quote(manifestSubdir ?? ".")}`,
		defaultTarget(resolved, live),
	);
	const install = tg.Template.join(
		"\n",
		phases.install,
		captureStderr && !targetDir
			? tg`find "$CARGO_TARGET_DIR" -type f -name stderr ${restoreTarget !== null ? `-newermt @${warmTargetTime} ` : ""}-exec cat {} + >> "${tg.output}/cargo-stderr.log"`
			: null,
		timings
			? 'if [ -d "$CARGO_TARGET_DIR/cargo-timings" ]; then cp -R "$CARGO_TARGET_DIR/cargo-timings" "$TANGRAM_OUTPUT/"; fi'
			: null,
		keepTargetDir
			? 'find "$CARGO_TARGET_DIR" -type d -name incremental -prune -exec rm -rf {} +\nmv "$CARGO_TARGET_DIR" "$TANGRAM_OUTPUT/target"'
			: null,
	);
	let output = await std.phases
		.run({
			...std.args.optional("bootstrap", bootstrap),
			...std.args.optional("sandbox", sandbox),
			...std.args.optional("debug", resolved.debug),
			cd: false,
			env,
			network: network ?? false,
			memory:
				resolved.memory === undefined
					? { max: 4 * 1024 ** 3 }
					: resolved.memory,
			checksum: resolved.checksum ?? null,
			processName: resolved.processName ?? null,
			phases: await std.phases.arg(
				{ prepare, build: phases.build, install },
				resolved.phases ?? null,
			),
		})
		.then(tg.Directory.expect);
	if (keepTargetDir) {
		tg.assert(environment && snapshot instanceof tg.Directory);
		const directory = await output.get("target").then(tg.Directory.expect);
		output = await tg.directory(output, {
			target: tg.directory(directory, {
				".tangram-environment": tg.file(environment),
				".tangram-source": snapshot,
			}),
		});
	}
	return unwrapped
		? std.directory.unwrapped(
				output,
				target,
				typeof unwrapped === "object" ? unwrapped : undefined,
			)
		: output;
}

async function legacyBuild(merged: Awaited<ReturnType<typeof mergeArgs>>) {
	const { targetDir } = merged;
	const runOnHost = targetDir === true || typeof targetDir === "string";
	if (runOnHost && !merged.unwrapped) {
		return runCommand({ ...merged, targetDir });
	}
	if (runOnHost) {
		tg.assert(
			merged.cargoLock === undefined,
			"an unwrapped host build does not support the cargoLock argument",
		);
		tg.assert(
			!merged.passthrough,
			"an unwrapped host build does not support passthrough",
		);
	}
	const resolved = await requireSource(merged);
	const depsEnv = resolved.deps
		? await std.deps.env(resolved.deps, resolved)
		: resolved.env;

	const {
		buildInTree = false,
		captureStderr = false,
		channel: channel_,
		checksum,
		disableDefaultFeatures = false,
		env: env_,
		features = [],
		host,
		keepTargetDir = false,
		manifestSubdir,
		memory = { max: 4 * 1024 ** 3 },
		network = false,
		packages = [],
		parallelJobs,
		pkgConfig = true,
		pre,
		processName,
		profile = "release",
		profileFlag = "--profile",
		proxy = true,
		sdk: sdk_ = {},
		source,
		subcommand = "build",
		target: target_,
		timings = false,
		trackedEnv = [],
		unwrapped = false,
		useCargoVendor = false,
		verbose = false,
		warmTargetDir,
	} = { ...resolved, env: depsEnv };
	const rustHost = rustTriple(host);
	const os = std.triple.os(rustHost);
	const target = target_ ? rustTriple(target_) : rustHost;

	const crossCompiling = target !== rustHost;
	const linuxToDarwin = os === "linux" && std.triple.os(target) === "darwin";

	// Compile a copy of the source when the build keeps its target directory or starts from an earlier one, so that the build can set the modification time of each file.
	const warm = keepTargetDir || warmTargetDir !== undefined;
	const inTree = buildInTree || warm;

	tg.assert(
		!runOnHost || !captureStderr,
		"host builds stream their diagnostics directly",
	);
	tg.assert(
		!runOnHost || !warm,
		"a host build keeps its target directory outside of Tangram",
	);
	if (linuxToDarwin && !unwrapped) {
		throw new Error(
			"a build for a macOS target on a Linux build machine must be unwrapped, because wrapping Mach-O outputs on a Linux build machine is not supported",
		);
	}
	const unwrappedOptions = unwrapped
		? await std.sdk.unwrapped({
				...(typeof unwrapped === "object" ? unwrapped : {}),
				host: rustHost,
				target,
			})
		: undefined;

	// Forces GCC on Linux — rustc expects libgcc_s. A cargo build always needs a
	// toolchain, so an `sdk: "none"` argument contributes no arguments rather
	// than suppressing the SDK.
	const sdkArgs: Array<std.sdk.ArgObject> = [{ host: rustHost, target }];
	const sdkArgObject = std.sdk.argObject(sdk_);
	if (sdkArgObject !== undefined) {
		sdkArgs.push(sdkArgObject);
	}
	// A macOS target on a Linux build machine uses the LLVM cross toolchain without proxies, because the GNU toolchain cannot target macOS and the outputs are not wrapped. Copy the arguments before the GCC override below, which applies only to the native SDK in this case.
	const crossSdkArgs: Array<std.sdk.ArgObject> | undefined = linuxToDarwin
		? [
				...sdkArgs,
				{
					proxyCompiler: false,
					proxyLinker: false,
					proxyStrip: false,
					toolchain: "llvm",
				},
			]
		: undefined;
	if (
		os === "linux" &&
		sdkArgs.filter((arg) => arg?.toolchain === "llvm").length > 0
	) {
		sdkArgs.push({ toolchain: "gnu" });
	}
	if (unwrapped) {
		sdkArgs.push({ embedWrapper: false, proxyLinker: true });
	}

	const envs: tg.Args<std.env.Arg> = [];

	// Add a native SDK for build scripts and proc macros when cross-compiling, because a cross SDK provides only the target's prefixed tools.
	if (crossCompiling) {
		const nativeSdk = await tg.build(std.sdk, ...sdkArgs, {
			target: rustHost,
		});
		envs.push(nativeSdk);
	}
	const sdk = await tg.build(std.sdk, ...(crossSdkArgs ?? sdkArgs));
	envs.push(sdk);
	const channel =
		channel_ ??
		(runOnHost ? ((await readToolchainChannel(source)) ?? "stable") : "stable");
	const rustArtifact = await compiler({
		channel,
		host: rustHost,
		targets: [target],
	});
	envs.push(rustArtifact);
	if (pkgConfig) {
		envs.push(await tg.build(pkgconf, { host }));
	}

	// Extract only manifests so source changes don't re-vendor.
	let cargoConfig: tg.Template;
	if (useCargoVendor) {
		const manifests = await tg.build(extractCargoManifests, source);
		cargoConfig = await tg.build(vendoredSources, {
			source: manifests,
			useCargoVendor: true,
			...(manifestSubdir !== undefined ? { manifestSubdir } : {}),
		});
	} else {
		const sourcePath = manifestSubdir
			? await source.get(manifestSubdir).then(tg.Directory.expect)
			: source;
		const cargoLock = await sourcePath.get("Cargo.lock").then(tg.File.expect);
		const vendoredDir = await tg.build(vendorDependencies, cargoLock);
		cargoConfig = await tg`
[source.crates-io]
replace-with = "vendored-sources"

[source.vendored-sources]
directory = "${vendoredDir}"`;
	}

	const proxyDir = proxy ? proxy_.proxy() : undefined;

	// Compile build scripts outside the project through the proxy, which links each one to run in the runner's sandbox and leaves a launcher in its place, so that Cargo runs every such build script through the runner.
	if (proxy && proxyDir !== undefined) {
		envs.push({ TGRUSTC_PROXY_BUILD_SCRIPTS: tg`${proxyDir}/bin/tgrustc` });
	}

	// In a proxied host build, copy cached outputs so that the user owns them, and turn off incremental compilation, because a compilation in a sandbox cannot use the incremental directory, whose path in the target directory would vary its key.
	if (proxy && runOnHost) {
		envs.push({
			CARGO_INCREMENTAL: "0",
			TGRUSTC_COPY_OUTPUTS: "1",
			TGRUSTC_HOST_CARGO: "1",
		});
	}

	// Keep host builds in Cargo's chosen target directory and preserve the user's Cargo configuration.
	const preparePathCommands = runOnHost
		? [
				tg`cargo_config_path="$(mktemp)"\ntrap 'rm -f "$cargo_config_path"' EXIT\necho '${cargoConfig}' > "$cargo_config_path"`,
			]
		: [
				tg`mkdir -p "$PWD/target" "${tg.output}/bin"`,
				tg`SCRATCH_TARGET_DIR="$(realpath "$PWD/target")"`,
				tg`export CARGO_HOME="$(mktemp -d)"`,
				tg`cargo_config_path="$PWD/config.toml"\necho '${cargoConfig}' > "$cargo_config_path"`,
			];
	const preparePaths = tg.Template.join("\n", ...preparePathCommands);

	const prepareSource = runOnHost
		? tg`export TGRUSTC_SOURCE_DIR="$(pwd -P)"\nexport TGRUSTC_RUNNER_WORKSPACE="$TGRUSTC_SOURCE_DIR"`
		: inTree
			? tg`cp -R ${source}/. $PWD/work\nchmod -R u+w $PWD/work\nexport TGRUSTC_SOURCE_DIR="$PWD/work"`
			: tg`export TGRUSTC_SOURCE_DIR=$(realpath ${source})`;

	// Discover the project configuration from the manifest directory.
	const enterSource = tg`cd "$TGRUSTC_SOURCE_DIR/${manifestSubdir ?? "."}"`;

	const manifestPathArg = manifestSubdir
		? `${manifestSubdir}/Cargo.toml`
		: `"Cargo.toml"`;
	const cargoArgs = [
		`${profileFlag} ${profile}`,
		...(runOnHost ? [] : [`--target-dir "$SCRATCH_TARGET_DIR"`]),
		`--manifest-path "$TGRUSTC_SOURCE_DIR/${manifestPathArg}"`,
		`--features "${features.join(",")}"`,
		"--target $RUST_TARGET",
	];
	for (const name of packages) {
		cargoArgs.push(`--package ${name}`);
	}
	if (!network) {
		cargoArgs.push("--offline", "--frozen");
	}
	if (disableDefaultFeatures) {
		cargoArgs.push("--no-default-features");
	}
	if (timings) {
		cargoArgs.push("--timings");
	}

	const cargoArgString = tg.Template.join(" ", ...cargoArgs);

	// Give the generated configuration precedence over the project configuration.
	const configArg = '--config "$cargo_config_path"';

	// Keep the intermediate outputs of a host build for each target in a build directory of their own. Cargo's fingerprint of a crate for the build machine includes the linker, which differs between the targets, so Cargo would otherwise build every crate again after the target changes. The final outputs stay in the target directory. Set the directory in the generated configuration rather than in the environment, which a nested Cargo would inherit. A Cargo that does not report a build directory does not support one.
	const prepareBuildDir = runOnHost
		? tg`cargo_build_dir="$(cargo metadata --format-version 1 --no-deps ${network ? "" : "--frozen"} | sed -En 's/.*"build_directory":"(([^"\\\\]|\\\\.)*)".*/\\1/p')"
if [ -n "$cargo_build_dir" ]; then
	printf '\\n[build]\\nbuild-dir = "%s/unwrapped/%s"\\n' "$cargo_build_dir" "$RUST_TARGET" >> "$cargo_config_path"
fi`
		: null;

	// Redirect + replay (not process substitution) to avoid tee being killed
	// before flushing on Linux.
	const buildCommand = captureStderr
		? tg`cargo ${configArg} ${subcommand} ${cargoArgString} 2>"${tg.output}/cargo-stderr.log"; cat "${tg.output}/cargo-stderr.log" >&2`
		: tg`cargo ${configArg} ${subcommand} ${cargoArgString} ${runOnHost ? '"$@"' : ""}`;

	// Copy the executables with their dependency metadata, and the static libraries of `staticlib` crates, before the temporary target directory is discarded. Only a build copies them, because other subcommands, such as test runs, build executables only for their own use.
	const profileDir = profile === "dev" ? "debug" : profile;
	const subcommandName = subcommand.trim().split(/\s+/)[0];
	const install =
		!runOnHost && subcommandName === "build"
			? tg`
		for executable in "$SCRATCH_TARGET_DIR/${target}/${profileDir}"/*; do
			if [ -f "$executable" ] && [ -x "$executable" ]; then
				cp -aL "$executable" "${tg.output}/bin/"
			fi
		done
		for library in "$SCRATCH_TARGET_DIR/${target}/${profileDir}"/*.a; do
			if [ -f "$library" ]; then
				mkdir -p "${tg.output}/lib"
				cp -aL "$library" "${tg.output}/lib/"
			fi
		done
	`
			: null;

	// Give every file of a copied source the same modification time in each build that keeps or reuses a target directory, because Cargo runs a build script that does not name the files that it reads again when the most recent time in its package changes.
	const prepareSourceTimes = warm
		? tg`find "$TGRUSTC_SOURCE_DIR" -exec touch -h -d ${touchTime(warmSourceTime)} {} +`
		: null;

	// Move the target directory to the output without the data of incremental compilation.
	const keepTarget = keepTargetDir
		? tg`find "$SCRATCH_TARGET_DIR" -type d -name incremental -prune -exec rm -rf {} +\nmv "$SCRATCH_TARGET_DIR" "${tg.output}/target"`
		: null;

	const {
		env: linkerEnv,
		targetLinkerName,
		lldFilter,
	} = await linkerEnvironment(rustHost, target, proxyDir);
	envs.push(linkerEnv);

	if (network) {
		const certFile = tg`${std.caCertificates()}/cacert.pem`;
		const networkEnv = {
			SSL_CERT_FILE: certFile,
			CARGO_HTTP_CAINFO: certFile,
		};
		envs.push(networkEnv);
	} else {
		// Keep nested Cargo invocations, such as those in build scripts, from retrying the network.
		envs.push({ CARGO_NET_OFFLINE: "true" });
	}

	if (proxyDir) {
		envs.push({
			TGRUSTC_SANDBOX_TOOLCHAIN: rustArtifact,
			TGRUSTC_SANDBOX_SDK: sdk,
		});
	}

	if (trackedEnv.length > 0) {
		envs.push({ TGRUSTC_TRACKED_ENV: trackedEnvValue(trackedEnv) });
	}

	// Filter the workspace once for all of its build scripts. An in-tree build compiles a copy of the source, and each of its build scripts sees its own crate from the copy and every other crate from the source. The build scripts of a host build read the workspace itself, which can change after this command is created.
	if (proxy && !runOnHost) {
		const runnerWorkspace = await tg
			.build(filterRunnerWorkspace, source)
			.then(tg.Directory.expect);
		envs.push({ TGRUSTC_RUNNER_WORKSPACE: runnerWorkspace });
	}

	{
		const effectiveJobs =
			parallelJobs ?? (proxy && !runOnHost ? 256 : undefined);
		if (effectiveJobs !== undefined) {
			const jobsEnv = {
				CARGO_BUILD_JOBS: `${effectiveJobs}`,
			};
			envs.push(jobsEnv);
		}
	}

	if (verbose) {
		const verbosityEnv = {
			RUSTFLAGS: tg.Mutation.suffix("-v", " "),
			CARGO_TERM_VERBOSE: "true",
		};
		envs.push(verbosityEnv);
	}

	let env = await std.env.arg(...envs, env_ ?? null);
	if (unwrappedOptions) {
		// Find the target's GCC runtime libraries in a cross SDK, because the wrapped compiler cannot find them relative to its own path.
		const runtimeLibraryPaths: Array<tg.Directory> = [];
		if (crossCompiling && !linuxToDarwin) {
			const entry = await sdk.tryGet(target);
			const targetDirectory =
				entry instanceof tg.Symlink ? await entry.resolve() : entry;
			if (targetDirectory instanceof tg.Directory) {
				for (const name of ["lib64", "lib"]) {
					const directory = await targetDirectory.tryGet(name);
					if (directory instanceof tg.Directory) {
						runtimeLibraryPaths.push(directory);
					}
				}
			}
		}
		// Keep Cargo's Rust flags and wrap build-time executables until export. A cross build links with the SDK's compiler for the target, and searches the deployment libc before the SDK's runtime libraries. A macOS target on a Linux build machine keeps the linker set above by name, because there are no flags to add and the cross driver shim finds its configuration relative to its own path.
		const linker = linuxToDarwin
			? undefined
			: await std.wrap(
					await sdk.get(`bin/${targetLinkerName}`).then(tg.File.expect),
					{
						args: [
							...unwrappedOptions.args,
							...unwrappedOptions.libraryPaths.map((path) => tg`-L${path}`),
							...runtimeLibraryPaths.map((path) => tg`-L${path}`),
						],
					},
				);
		// Compile C and C++ against the deployment libc's headers, as the cc crate and build scripts that run a compiler read these flags. A cross build sets only the target's flags, so that C compiled for the build machine keeps its own headers.
		const compileFlags = tg.Template.join(" ", ...unwrappedOptions.compileArgs);
		const flagSuffix = crossCompiling ? `_${tripleToEnvVar(target)}` : "";
		const linkerEnv =
			linker === undefined
				? {}
				: lldFilter
					? {
							[`CARGO_TARGET_${tripleToEnvVar(target, true)}_LINKER`]:
								lldFilter,
							TANGRAM_CARGO_TARGET_LINKER: linker,
						}
					: {
							[`CARGO_TARGET_${tripleToEnvVar(target, true)}_LINKER`]: linker,
						};
		env = await std.env.arg(env, {
			...linkerEnv,
			[`CFLAGS${flagSuffix}`]: tg.Mutation.suffix(compileFlags, " "),
			[`CXXFLAGS${flagSuffix}`]: tg.Mutation.suffix(compileFlags, " "),
		});
	}

	// Identify the environment and the script that runs before Cargo in a build that keeps or reuses a target directory, because Cargo does not track every input that they provide, such as the linker that it runs by name Leave out the workspace that the proxy gives to build scripts, which changes with the source.
	const environment = warm
		? (
				await tg.command({
					args: [await tg`${pre ?? ""}`],
					env: await std.env.arg(env, {
						TGRUSTC_RUNNER_WORKSPACE: tg.Mutation.unset(),
					}),
					executable: { path: "/bin/sh" },
				})
			).id
		: undefined;

	// Start from the earlier target directory when the earlier build had the same environment. Give its files a modification time after that of every unchanged file of the source and before that of every changed file.
	let restoreTarget: tg.Template | null = null;
	if (warmTargetDir !== undefined) {
		const previousEnvironment = await warmTargetDir
			.get(".tangram-environment")
			.then(tg.File.expect)
			.then((file) => file.text);
		if (previousEnvironment === environment) {
			const previousSource = await warmTargetDir
				.get(".tangram-source")
				.then(tg.Directory.expect);
			const targetDirectory = await tg.directory(warmTargetDir, {
				".tangram-environment": null,
				".tangram-source": null,
			});
			const changed = await changedSourcePaths(previousSource, source);
			// Copy the extended attributes that record the dependencies of each file, which the BSD `cp` copies by default, and do not preserve hard links, because Cargo writes some files in place. Do not preserve ownership, which a sandbox on Linux cannot set.
			const copyFlags =
				os === "darwin" ? "-R" : "-a --no-preserve=links,ownership";
			const touchChanged =
				changed.length > 0
					? tg`(cd "$TGRUSTC_SOURCE_DIR" && xargs -d '\\n' touch -h -d ${touchTime(warmChangedTime)} -- < ${tg.file(`${changed.join("\n")}\n`)})`
					: null;
			restoreTarget = await tg.Template.join(
				"\n",
				tg`cp ${copyFlags} ${targetDirectory}/. "$SCRATCH_TARGET_DIR"`,
				tg`chmod -R u+w "$SCRATCH_TARGET_DIR"`,
				tg`find "$SCRATCH_TARGET_DIR" -exec touch -h -d ${touchTime(warmTargetTime)} {} +`,
				touchChanged,
			);
		} else {
			console.log(
				"the environment differs from that of the warm target directory, so the build starts from an empty target directory",
			);
		}
	}

	const buildScript = tg.Template.join(
		"\n",
		preparePaths,
		prepareSource,
		prepareSourceTimes,
		restoreTarget,
		pre ?? null,
		enterSource,
		prepareBuildDir,
		buildCommand,
		// Append the stderr that Cargo captured from each build script, which holds the runner's statistics. A build that starts from an earlier target directory appends only the stderr of the build scripts that ran again.
		captureStderr
			? tg`find "$SCRATCH_TARGET_DIR" -type f -name stderr ${restoreTarget !== null ? `-newermt @${warmTargetTime} ` : ""}-exec cat {} + >> "${tg.output}/cargo-stderr.log"`
			: null,
		install,
		timings && !runOnHost
			? tg`if [ -d "$SCRATCH_TARGET_DIR/cargo-timings" ]; then cp -R "$SCRATCH_TARGET_DIR/cargo-timings" "${tg.output}/cargo-timings"; fi`
			: null,
		keepTarget,
	);

	if (runOnHost) {
		if (typeof targetDir === "string") {
			env = await std.env.arg(env, { CARGO_TARGET_DIR: targetDir });
		}
		const callerEnv =
			proxyDir !== undefined
				? await callerEnvScript(proxyDir, Object.keys(env), manifestSubdir)
				: "";
		return tg.command({
			args: ["-c", tg`set -euo pipefail\n${callerEnv}\n${buildScript}`, "--"],
			env,
			executable: { path: "/bin/bash" },
		});
	}

	let builder = std.build`${buildScript}`
		.checksum(checksum ?? null)
		.network(network)
		.env(env)
		.sandbox({ memory });
	if (processName !== undefined) {
		builder = builder.named(processName);
	}
	const artifact = await builder.then(tg.Directory.expect);

	const installedBins = await artifact.get("bin").then(tg.Directory.expect);

	const bins: Record<string, tg.Artifact> = {};
	for await (const [name, artifact] of installedBins) {
		const resolved =
			artifact instanceof tg.Symlink ? await artifact.resolve() : artifact;
		if (resolved instanceof tg.File && (await resolved.executable)) {
			bins[name] = unwrapped
				? await std.unwrap(
						resolved,
						target,
						typeof unwrapped === "object" ? unwrapped : undefined,
					)
				: resolved;
		}
	}

	let binDir = await tg.directory({});
	for (const [name, artifact] of Object.entries(bins)) {
		binDir = await tg.directory(binDir, {
			[name]: artifact,
		});
	}

	const result: Record<string, tg.Artifact> = { bin: binDir };

	// Include the static libraries when the build produced any.
	const installedLibs = await artifact
		.tryGet("lib")
		.then((a) => (a instanceof tg.Directory ? a : undefined));
	if (installedLibs) {
		result["lib"] = installedLibs;
	}
	if (captureStderr) {
		const stderrLog = await artifact
			.tryGet("cargo-stderr.log")
			.then((a) => (a instanceof tg.File ? a : undefined));
		if (stderrLog) {
			result["cargo-stderr.log"] = stderrLog;
		}
	}

	if (timings) {
		const timingsDir = await artifact
			.tryGet("cargo-timings")
			.then((a) => (a instanceof tg.Directory ? a : undefined));
		if (timingsDir) {
			result["cargo-timings"] = timingsDir;
		}
	}

	// Record the source and the environment of the build with its target directory.
	if (keepTargetDir) {
		tg.assert(environment !== undefined);
		const targetDirectory = await artifact
			.get("target")
			.then(tg.Directory.expect);
		result["target"] = await tg.directory(targetDirectory, {
			".tangram-environment": tg.file(environment),
			".tangram-source": source,
		});
	}

	return tg.directory(result);
}

export type VendoredSourcesArg = std.args.Execution & {
	env?: std.env.Arg;
	rustTarget?: string;
	manifestSubdir?: string;
	source: tg.Directory | string;
	useCargoVendor?: boolean;
};

export async function vendoredSources(
	arg: VendoredSourcesArg,
): Promise<tg.Template> {
	const { rustTarget, manifestSubdir, source, useCargoVendor = false } = arg;
	if (useCargoVendor) {
		const vendorResult = await cargoVendor(arg);
		const vendoredSources = await vendorResult
			.get("tg_vendor_dir")
			.then(tg.Directory.expect);
		const config = await vendorResult.get("config").then(tg.File.expect);

		const text = await config.text;
		const match = /tg_vendor_dir/g.exec(text);
		if (!match && text.trim() === "") return tg.template();
		tg.assert(match);
		return tg`${text.substring(
			0,
			match.index,
		)}${vendoredSources}${text.substring(match.index + match[0].length)}`;
	} else {
		tg.assert(source instanceof tg.Directory);
		const sourcePath = manifestSubdir
			? await source.get(manifestSubdir).then(tg.Directory.expect)
			: source;
		const cargoLock = sourcePath.get("Cargo.lock").then(tg.File.expect);
		const vendoredSources = await tg.build(vendorDependencies, cargoLock);
		return tg`
[source.crates-io]
replace-with = "vendored-sources"

[source.vendored-sources]
directory = "${vendoredSources}"`;
	}
}

export type CargoVendorArg = std.args.Execution & {
	env?: std.env.Arg;
	rustTarget?: string;
	manifestSubdir?: string;
	source: tg.Directory | string;
};

/** Extract only Cargo manifest files (Cargo.toml and Cargo.lock) from a source directory. */
export async function extractCargoManifests(
	source: tg.Directory,
): Promise<tg.Directory> {
	// Satisfies cargo's target validation.
	const placeholderFile = tg.file(
		"// Placeholder for cargo manifest validation\n",
	);

	async function extractManifests(
		dir: tg.Directory,
		path: string,
	): Promise<tg.Directory> {
		let result = await tg.directory();
		let hasCargoToml = false;

		for await (const [name, artifact] of dir) {
			const fullPath = path ? `${path}/${name}` : name;
			if (artifact instanceof tg.Directory) {
				// node_modules never contains Cargo manifests and can be huge.
				if (name === "node_modules") continue;
				const subManifests = await extractManifests(artifact, fullPath);
				const entries = await subManifests.entries;
				if (Object.keys(entries).length > 0) {
					result = await tg.directory(result, { [name]: subManifests });
				}
			} else if (
				artifact instanceof tg.File &&
				(name === "Cargo.toml" || name === "Cargo.lock")
			) {
				result = await tg.directory(result, { [name]: artifact });
				if (name === "Cargo.toml") {
					hasCargoToml = true;
				}
			}
		}

		if (hasCargoToml) {
			result = await tg.directory(result, {
				src: {
					"lib.rs": placeholderFile,
					"main.rs": placeholderFile,
				},
			});
		}

		return result;
	}

	return extractManifests(source, "");
}

/** Replace every Rust source file in a source directory with an empty placeholder. A workspace member's build script runs against this tree with its own crate grafted back in, so editing another crate's Rust code does not change the build script's inputs. */
export async function filterRunnerWorkspace(
	source: tg.Directory,
): Promise<tg.Directory> {
	const placeholder = await tg.file("");

	async function filter(dir: tg.Directory): Promise<tg.Directory> {
		const entries = await dir.entries;
		const filtered = await Promise.all(
			Object.entries(entries).map(async ([name, artifact]) => {
				// node_modules never contains Rust sources that a build script reads and can be huge.
				if (artifact instanceof tg.Directory && name !== "node_modules") {
					return [name, await filter(artifact)] as const;
				}
				if (artifact instanceof tg.File && name.endsWith(".rs")) {
					return [name, placeholder] as const;
				}
				return [name, artifact] as const;
			}),
		);
		return tg.directory(Object.fromEntries(filtered));
	}

	return filter(source);
}

/** Find the paths of the files in a source that differ from an earlier source. A removal from a directory adds the manifest of the package that contains the directory, so that Cargo runs the package's build script again when the script does not name the files that it reads. */
async function changedSourcePaths(
	previous: tg.Directory,
	current: tg.Directory,
): Promise<Array<string>> {
	const paths: Array<string> = [];
	const compare = async (
		previous: tg.Directory | undefined,
		current: tg.Directory,
		path: string,
		manifest: string | undefined,
	): Promise<void> => {
		const previousEntries =
			previous !== undefined ? await previous.entries : {};
		const currentEntries = await current.entries;
		const join = (name: string) => (path === "" ? name : `${path}/${name}`);
		if (currentEntries["Cargo.toml"] instanceof tg.File) {
			manifest = join("Cargo.toml");
		}
		await Promise.all(
			Object.entries(currentEntries).map(async ([name, artifact]) => {
				const previousArtifact = previousEntries[name];
				if (previousArtifact?.id === artifact.id) {
					return;
				}
				if (artifact instanceof tg.Directory) {
					const previousDirectory =
						previousArtifact instanceof tg.Directory
							? previousArtifact
							: undefined;
					await compare(previousDirectory, artifact, join(name), manifest);
				} else {
					paths.push(join(name));
				}
			}),
		);
		const removed = Object.keys(previousEntries).some(
			(name) => !(name in currentEntries),
		);
		if (removed && manifest !== undefined) {
			paths.push(manifest);
		}
	};
	await compare(previous, current, "", undefined);

	return [...new Set(paths)].sort();
}

/** Run `cargo vendor` to download dependencies. */
export async function cargoVendor(
	unresolvedArg: tg.Unresolved<CargoVendorArg>,
): Promise<tg.Directory> {
	const arg = await tg.resolve(unresolvedArg);
	const { bootstrap, env, manifestSubdir, source, sandbox } = arg;
	const path = typeof source === "string" ? quote(source) : source;
	const script = tg`
		${sandbox === false ? "" : 'export HOME="$PWD" CARGO_HOME="$PWD"'}
		mkdir -p "$TANGRAM_OUTPUT/tg_vendor_dir"
		cd "$TANGRAM_OUTPUT"
		cargo vendor --versioned-dirs --locked --manifest-path ${path}/${quote(manifestSubdir ?? ".")}/Cargo.toml tg_vendor_dir > config
	`;
	const execute = sandbox === false ? std.run : std.build;
	let builder = execute(std.sh({ bootstrap: !!bootstrap })`${script}`).env(
		env ?? (bootstrap ? {} : developmentEnv({ proxy: false })),
	);
	if (sandbox !== false) builder = builder.checksum("sha256:any").network(true);
	if (!bootstrap)
		builder = builder.env({
			CARGO_HTTP_CAINFO: tg`${std.caCertificates()}/cacert.pem`,
		});
	return builder.then(tg.Directory.expect);
}

/** Implementation of `cargo vendor` in tg typescript. */
export async function vendorDependencies(cargoLockArg: tg.Unresolved<tg.File>) {
	const cargoLock = await tg.resolve(cargoLockArg);
	type CargoLock = {
		package: Array<{
			name: string;
			version: string;
			source?: string;
			dependencies?: Array<string>;
			checksum?: string;
		}>;
	};

	const cargoLockToml = tg.encoding.toml.decode(
		await cargoLock.text,
	) as CargoLock;
	const downloads = cargoLockToml.package
		.filter((pkg) => {
			return pkg.source?.startsWith("registry+") ?? false;
		})
		.map(async (pkg) => {
			tg.assert(pkg.source);
			tg.assert(pkg.checksum);
			const checksum: tg.Checksum = `sha256:${pkg.checksum}`;
			const url = `https://static.crates.io/crates/${pkg.name}/${pkg.name}-${pkg.version}.crate`;
			const artifact = await std.download
				.extractArchive({
					checksum,
					url,
				})
				.then(tg.Directory.expect);
			const child = await artifact
				.get(`${pkg.name}-${pkg.version}`)
				.then(tg.Directory.expect);
			return tg.directory({
				[`${pkg.name}-${pkg.version}`]: vendorPackage(child, checksum),
			});
		});

	return tg.directory(...downloads);
}

/** Strip extraneous files from a downloaded crate and generate .cargo-checksum.json. */
export async function vendorPackage(
	pkg: tg.Directory,
	checksum: tg.Checksum,
): Promise<tg.Directory> {
	type CargoChecksum = {
		files: Record<string, string>;
		package: string;
	};

	pkg = await tg.directory(pkg, {
		[".cargo_vcs_info.json"]: null,
		[".gitignore"]: null,
		["Cargo.toml.orig"]: null,
	});

	const cargoChecksum: CargoChecksum = {
		files: {},
		package: checksum.replace("sha256:", ""),
	};

	const stack: Array<[string, tg.Directory]> = [["", pkg]];
	while (!(stack.length === 0)) {
		const [path, dir] = stack.pop() as [string, tg.Directory];
		for (let [subpath, artifact] of Object.entries(await dir.entries)) {
			subpath = `${path}${subpath}`;
			if (artifact instanceof tg.Directory) {
				stack.push([`${subpath}/`, artifact]);
			} else if (artifact instanceof tg.File) {
				const bytes = await artifact.bytes;
				const checksum = await tg.checksum(bytes, "sha256");
				cargoChecksum.files[subpath] = checksum.replace("sha256:", "");
			} else {
				throw new Error("Found symlink in downloaded cargo artifact.");
			}
		}
	}

	return tg.directory(pkg, {
		[".cargo-checksum.json"]: tg.file(JSON.stringify(cargoChecksum)),
	});
}

/** Read the toolchain channel from rust-toolchain.toml if present in a source directory. */
async function readToolchainChannel(
	dir: tg.Directory,
): Promise<string | undefined> {
	const file = await dir
		.tryGet("rust-toolchain.toml")
		.then((a) => (a instanceof tg.File ? a : undefined));
	if (!file) return undefined;
	return channelFromToml(await file.text);
}

function channelFromToml(text: string) {
	const toml = tg.encoding.toml.decode(text) as {
		toolchain?: { channel?: string };
	};
	const channel = toml.toolchain?.channel;
	// Numeric project pins use the stable release supplied by this package.
	return channel && /^\d+\.\d+(?:\.\d+)?$/.test(channel) ? "stable" : channel;
}

/** A script that exports the record of the caller's environment in `TGRUSTC_CALLER_ENV` before a host build's script sets any variable or runs `pre`. The proxy prints the record, which holds the name and a digest of the value of each variable, other than the named variables, which the build sets, the variables in the `[env]` tables of the Cargo configuration that Cargo reads in the directory where it runs, which is `directory` relative to the caller's when it is given, and the record of an enclosing build. The proxy leaves the variables that keep the caller's values out of each compilation. When the proxy prints no record, because it fails or the record is too long, the script exports none, and each compilation keeps every variable. The script assigns the record to `TGRUSTC_CALLER_ENV` directly, so that it changes no other variable of the caller's. */
function callerEnvScript(
	proxyDir: tg.Unresolved<tg.Directory>,
	names: Array<string>,
	directory?: string,
) {
	const args = names.map((name) => ` ${shellQuote(name)}`).join("");
	const enter =
		directory === undefined ? "" : `cd ${shellQuote(`./${directory}`)} && `;
	return tg`if TGRUSTC_CALLER_ENV="$(${enter}"${proxyDir}/bin/tgrustc" caller-env${args} \${TGRUSTC_BUILD_ENV:-} 2>/dev/null)" && [ -n "$TGRUSTC_CALLER_ENV" ]; then
	export TGRUSTC_CALLER_ENV
else
	unset TGRUSTC_CALLER_ENV
fi`;
}

/** The value of `TGRUSTC_TRACKED_ENV`, which gives the proxy the names of the tracked variables, sorted and separated by spaces. */
function trackedEnvValue(names: Array<string>) {
	for (const name of names) {
		tg.assert(
			/^[^\s=]+$/.test(name),
			`the name of a tracked variable must not be empty or hold whitespace or "=": ${JSON.stringify(name)}`,
		);
	}
	return [...new Set(names)].sort().join(" ");
}

/** Quote a string as one word of a shell script. */
function shellQuote(value: string) {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Find the workspace when Cargo runs, including from a member directory or through a symlink, and set `project_dir` to its directory. Keep the path as Cargo spells it, because the proxy compares it with the manifest directories that Cargo passes. */
function workspaceSetup(rust: tg.Directory) {
	return tg`manifest_args=()
previous=
for arg in "$@"; do
	if [ "$arg" = -- ]; then
		break
	elif [ "$previous" = --manifest-path ]; then
		manifest_args=(--manifest-path "$arg")
	elif [ "\${arg#--manifest-path=}" != "$arg" ]; then
		manifest_args=("$arg")
	fi
	previous="$arg"
done
project_dir="$PWD"
if manifest="$("${rust}/bin/cargo" locate-project --workspace --message-format plain \${manifest_args[@]+"\${manifest_args[@]}"} 2>/dev/null)"; then
	project_dir="\${manifest%/*}"
fi`;
}

/** The variables that `proxyScript` exports. */
const proxyVariables = [
	"CARGO_INCREMENTAL",
	"RUSTC_WRAPPER",
	"TGRUSTC_COPY_OUTPUTS",
	"TGRUSTC_HOST_CARGO",
	"TGRUSTC_PASSTHROUGH_PROJECT_DIR",
	"TGRUSTC_PROXY_BUILD_SCRIPTS",
	"TGRUSTC_RUNNER_WORKSPACE",
	"TGRUSTC_SANDBOX_SDK",
	"TGRUSTC_SANDBOX_TOOLCHAIN",
	"TGRUSTC_SOURCE_DIR",
];

type DevelopmentTools = Awaited<ReturnType<typeof developmentTools>>;

/** Compile crates through the proxy for the workspace in `project_dir`. With `passthrough`, compile the workspace and run every build script directly, so that Cargo can compile the workspace incrementally. Otherwise, turn off incremental compilation, because a compilation in a sandbox cannot use the incremental directory. */
function proxyScript(tools: DevelopmentTools, passthrough?: boolean) {
	const { proxyDir, rust, rustcWrapper, sdk } = tools;
	if (!proxyDir || !rustcWrapper) return "";
	const mode =
		passthrough === undefined
			? "${TGRUSTC_PASSTHROUGH:-0}"
			: passthrough
				? "1"
				: "0";
	return tg`if [ "${mode}" = 1 ]; then
	export TGRUSTC_PASSTHROUGH_PROJECT_DIR="$(cd "$project_dir" && pwd -P)"
	unset TGRUSTC_PROXY_BUILD_SCRIPTS
else
	unset TGRUSTC_PASSTHROUGH_PROJECT_DIR
	export CARGO_INCREMENTAL=0
	export TGRUSTC_PROXY_BUILD_SCRIPTS="${proxyDir}/bin/tgrustc"
	export TGRUSTC_RUNNER_WORKSPACE="\${TGRUSTC_RUNNER_WORKSPACE:-$project_dir}"
fi
export RUSTC_WRAPPER="${rustcWrapper}"
if [ "\${TGRUSTC_ISOLATED:-0}" != 1 ]; then
	export TGRUSTC_COPY_OUTPUTS=1
	export TGRUSTC_HOST_CARGO=1
else
	export CARGO_BUILD_JOBS="\${CARGO_BUILD_JOBS-256}"
fi
export TGRUSTC_SANDBOX_SDK="${sdk}"
export TGRUSTC_SANDBOX_TOOLCHAIN="${rust}"
export TGRUSTC_SOURCE_DIR="$project_dir"`;
}

/** Get the toolchain, the SDK, and the proxy to run Cargo outside of a sandboxed build, with the environment that selects the SDK's linker. */
async function developmentTools(arg: ToolchainArg) {
	const host = rustTriple(arg.host ?? std.triple.host());
	const target = arg.target ? rustTriple(arg.target) : host;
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
	if (std.triple.os(host) === "linux" && options.toolchain === "llvm") {
		// Rust expects libgcc_s on Linux.
		options.toolchain = "gnu";
	}
	const native = await tg.build(std.sdk, options, { host, target: host });
	const sdk =
		host === target
			? native
			: await tg.build(
					std.sdk,
					options,
					{ host, target },
					std.triple.os(host) === "linux" && std.triple.os(target) === "darwin"
						? {
								toolchain: "llvm",
								proxyCompiler: false,
								proxyLinker: false,
								proxyStrip: false,
							}
						: {},
				);
	const sdks = host === target ? [native] : [native, sdk];
	const proxyDir = arg.proxy === false ? undefined : await proxy_.proxy();
	const linker = await linkerEnvironment(host, target, proxyDir);

	// Let the caller override the linker and disable the proxy with an empty RUSTC_WRAPPER.
	let rustcWrapper: tg.Template | undefined;
	const defaults: std.env.EnvObject = {};
	if (host !== target) {
		defaults["CARGO_BUILD_TARGET"] = await tg.Mutation.setIfUnset(target);
	}
	for await (const [name, value] of std.env.envVars(linker.env)) {
		if (proxyDir && name === "RUSTC_WRAPPER") {
			rustcWrapper = value;
		} else if (value !== undefined) {
			defaults[name] = await tg.Mutation.setIfUnset(value);
		}
	}
	let env = await std.env.arg(...sdks, rust, defaults);
	const { targetLinkerName, lldFilter } = linker;
	const crossCompiling = host !== target;
	const linuxToDarwin =
		std.triple.os(host) === "linux" && std.triple.os(target) === "darwin";
	const unwrappedOptions = arg.unwrapped
		? await std.sdk.unwrapped({
				...(typeof arg.unwrapped === "object" ? arg.unwrapped : {}),
				host,
				target,
			})
		: undefined;
	if (unwrappedOptions) {
		// Find the target's GCC runtime libraries in a cross SDK, because the wrapped compiler cannot find them relative to its own path.
		const runtimeLibraryPaths: Array<tg.Directory> = [];
		if (crossCompiling && !linuxToDarwin) {
			const entry = await sdk.tryGet(target);
			const targetDirectory =
				entry instanceof tg.Symlink ? await entry.resolve() : entry;
			if (targetDirectory instanceof tg.Directory) {
				for (const name of ["lib64", "lib"]) {
					const directory = await targetDirectory.tryGet(name);
					if (directory instanceof tg.Directory) {
						runtimeLibraryPaths.push(directory);
					}
				}
			}
		}
		// Keep Cargo's Rust flags and wrap build-time executables until export. A cross build links with the SDK's compiler for the target, and searches the deployment libc before the SDK's runtime libraries. A macOS target on a Linux build machine keeps the linker set above by name, because there are no flags to add and the cross driver shim finds its configuration relative to its own path.
		const linker = linuxToDarwin
			? undefined
			: await std.wrap(
					await sdk.get(`bin/${targetLinkerName}`).then(tg.File.expect),
					{
						args: [
							...unwrappedOptions.args,
							...unwrappedOptions.libraryPaths.map((path) => tg`-L${path}`),
							...runtimeLibraryPaths.map((path) => tg`-L${path}`),
						],
					},
				);
		// Compile C and C++ against the deployment libc's headers, as the cc crate and build scripts that run a compiler read these flags. A cross build sets only the target's flags, so that C compiled for the build machine keeps its own headers.
		const compileFlags = tg.Template.join(" ", ...unwrappedOptions.compileArgs);
		const flagSuffix = crossCompiling ? `_${tripleToEnvVar(target)}` : "";
		const linkerEnv =
			linker === undefined
				? {}
				: lldFilter
					? {
							[`CARGO_TARGET_${tripleToEnvVar(target, true)}_LINKER`]:
								lldFilter,
							TANGRAM_CARGO_TARGET_LINKER: linker,
						}
					: {
							[`CARGO_TARGET_${tripleToEnvVar(target, true)}_LINKER`]: linker,
						};
		env = await std.env.compose(env, {
			...linkerEnv,
			[`CFLAGS${flagSuffix}`]: tg.Mutation.suffix(compileFlags, " "),
			[`CXXFLAGS${flagSuffix}`]: tg.Mutation.suffix(compileFlags, " "),
		});
	}

	return { env, host, proxyDir, rust, rustcWrapper, sdk, sdks, target };
}

/** Configure Cargo for direct use from a shell, including builds outside a Tangram sandbox. */
export async function development(arg: ToolchainArg) {
	const tools = await developmentTools(arg);
	const { env, host, proxyDir, rust, sdks, target } = tools;

	const setup = proxyDir
		? await tg`
if [ -z "\${RUSTC_WRAPPER+set}" ]; then
	if [ "\${TGRUSTC_ISOLATED:-0}" != 1 ]; then
		${callerEnvScript(proxyDir, Object.keys(env))}
	fi
	export SOURCE_DATE_EPOCH="\${SOURCE_DATE_EPOCH:-${String(sourceDateEpoch)}}"
	${workspaceSetup(rust)}
	${proxyScript(tools)}
fi
`
		: "";
	// An empty RUSTC_WRAPPER disables the proxy. Keep the SDK linker flags
	// that proxy: false uses, including when the caller supplies a linker.
	const direct = await linkerFeaturesWrapper(host, target, false);
	const fallback = direct
		? tg`if [ -z "\${RUSTC_WRAPPER:-}" ]; then
	export RUSTC_WRAPPER="${direct}"
fi`
		: "";
	const shell = std.wrap.defaultShell({ includeUtils: false });
	const cargo = await std.wrap(shell, {
		args: [
			"-c",
			tg`${setup}
${fallback}
exec "${rust}/bin/cargo" "$@"`,
			"cargo",
		],
		env,
	});

	// Give plain rustc the SDK linker without changing the compiler Cargo passes to its wrappers.
	const rustc =
		std.triple.os(host) === "linux"
			? await developmentRustc(rust, sdks, host, target)
			: undefined;
	return {
		rust: await tg.directory(rust, {
			"bin/cargo": cargo,
			...(rustc ? { "bin/rustc": rustc } : {}),
		}),
		sdks,
	};
}

/** Prepend the SDK linker for configured Linux targets so that a later linker argument takes precedence. */
async function developmentRustc(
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
	proxyDir?: tg.Unresolved<tg.Directory>,
) {
	const os = std.triple.os(rustHost);
	const crossCompiling = target !== rustHost;
	const compilerName = os === "darwin" ? "clang" : "gcc";
	const targetLinkerName = crossCompiling ? `${target}-cc` : compilerName;
	const proxy = proxyDir ? await tg`${proxyDir}/bin/tgrustc` : undefined;

	// On Linux targets other than x86_64, stable rustc needs a linker script to drop -fuse-ld=lld.
	const lldFilter =
		std.triple.os(target) === "linux" && std.triple.arch(target) !== "x86_64"
			? await lldFilterScript("TANGRAM_CARGO_TARGET_LINKER")
			: undefined;
	const env: std.env.EnvObject = {
		[`CARGO_TARGET_${tripleToEnvVar(target, true)}_LINKER`]:
			lldFilter ?? targetLinkerName,
		RUST_TARGET: target,
		CARGO_REGISTRIES_CRATES_IO_PROTOCOL: "sparse",
	};
	if (proxy) env["RUSTC_WRAPPER"] = proxy;
	if (lldFilter) env["TANGRAM_CARGO_TARGET_LINKER"] = targetLinkerName;

	// Build scripts on a Linux host cannot use xcrun to find the macOS SDK.
	if (std.triple.os(target) === "darwin") {
		env["MACOSX_DEPLOYMENT_TARGET"] = std.sdk.macOsDeploymentTarget;
		env["SDKROOT"] =
			await tg`${std.bootstrap.macOsSdk(undefined, rustHost)}/MacOSX.sdk`;
	}

	if (crossCompiling) {
		for (const [name, tool] of Object.entries({
			AR: "ar",
			CC: "cc",
			CXX: "c++",
		})) {
			const value = await tg.Mutation.setIfUnset(`${target}-${tool}`);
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

	const wrapper = linkerFeaturesWrapper(rustHost, target, proxy !== undefined);
	if (wrapper) {
		env["RUSTC_WRAPPER"] = await wrapper;
		if (proxy) env["TANGRAM_CARGO_RUSTC_PROXY"] = proxy;
	}

	return { env, targetLinkerName, lldFilter };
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

function tripleToEnvVar(triple: string, upcase?: boolean) {
	const allCaps = upcase ?? false;
	let result = triple.replace(/-/g, "_");
	if (allCaps) {
		result = result.toUpperCase();
	}
	return result;
}

import tests from "./tests" with { type: "directory" };

export async function test() {
	const tests = [];

	tests.push(testProjectChannel());
	tests.push(testTargetSelection());
	tests.push(testDependencyOverrides());
	tests.push(testConfig());
	tests.push(testDevelopmentOverrides());
	tests.push(testDevelopmentWorkspace());
	tests.push(testRunTargetDir());
	tests.push(testInTreeOutsideImport());
	tests.push(testInTreeSiblingFile());
	tests.push(testNestedCargoOffline());
	tests.push(testUnwrapped());
	tests.push(testUnwrappedProxy());
	tests.push(testUnwrappedHost());
	tests.push(testHostEnv());
	tests.push(testHostScriptQuoting());
	tests.push(testUnwrappedHostTargets());
	tests.push(testUnwrappedBuildScript());
	tests.push(testUnwrappedCross());
	tests.push(testUnwrappedCrossProxy());
	tests.push(testStaticLibrary());
	tests.push(testTestSubcommand());
	tests.push(testUnproxiedWorkspace());
	tests.push(testUnproxiedWorkspaceCross());
	tests.push(testVendorDependencies());
	tests.push(testWarmTargetDir());
	await Promise.all(tests);

	return true;
}

/** A workspace with two members, and a dependency outside of the workspace. */
function developmentWorkspace() {
	const manifest = (name: string, dependencies = "") =>
		tg.file(
			`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${dependencies}`,
		);
	return tg.directory({
		"dependency/Cargo.toml": manifest("dependency"),
		"dependency/src/lib.rs": tg.file("pub fn one() -> u32 {\n    1\n}\n"),
		"workspace/Cargo.toml": tg.file(
			'[workspace]\nmembers = ["app", "member"]\nresolver = "2"\n',
		),
		"workspace/app/Cargo.toml": manifest(
			"app",
			'dependency = { path = "../../dependency" }\nmember = { path = "../member" }\n',
		),
		"workspace/app/src/main.rs": tg.file(
			'fn main() {\n    println!("{}", dependency::one() + member::two());\n}\n',
		),
		"workspace/member/Cargo.toml": manifest("member"),
		"workspace/member/src/lib.rs": tg.file("pub fn two() -> u32 {\n    2\n}\n"),
	});
}

/** The development environment compiles every crate through the proxy, Clippy checks the workspace directly, and both succeed wherever Cargo runs. */
export async function testDevelopmentWorkspace() {
	const binary = await std.build`
		cp -R ${developmentWorkspace()} source
		chmod -R u+w source
		ln -s source link
		root="$PWD"
		export CARGO_HOME="$root/cargo-home"
		export CARGO_TARGET_DIR="$root/target"
		check() {
			directory="$1"
			shift
			for subcommand in clippy build; do
				rm -rf "$CARGO_TARGET_DIR"
				(cd "$directory" && cargo "$subcommand" --offline "$@") 2> log || { cat log; exit 1; }
				cat log
				grep -q 'proxy_complete crate_name=dependency' log
				if [ "$subcommand" = build ]; then
					grep -q 'proxy_complete crate_name=member' log
					grep -q 'proxy_complete crate_name=app' log
				else
					test "$(grep -c proxy_complete log)" = 1
				fi
			done
		}
		(cd source/workspace && cargo fmt --all --check)
		check "$root/source/workspace"
		check "$root/source/workspace/app"
		check "$root/link/workspace"
		check "$root/link/workspace/app"
		check "$root" --manifest-path source/workspace/app/Cargo.toml
		check "$root" --manifest-path=link/workspace/Cargo.toml
		test "$("$CARGO_TARGET_DIR/debug/app")" = 3
		cp "$CARGO_TARGET_DIR/debug/app" "${tg.output}"
	`
		.env(developmentEnv())
		.then(tg.File.expect);
	tg.assert(
		await std.wrap.Manifest.tryRead(binary),
		"Cargo did not produce a wrapped executable",
	);
	return binary;
}

/** By default, `run` compiles every crate through the proxy with Tangram's toolchain and writes a wrapped executable to `target/tangram`. With `targetDir`, it compiles the workspace directly into Cargo's target directory and keeps the data of incremental compilation. Neither uses the caller's toolchain. */
export async function testRunTargetDir() {
	const source = developmentWorkspace();
	const isolated = await hostInvocation(await run());
	const shared = await hostInvocation(await run({ targetDir: true }));
	const output = await std.build`
		cp -R ${source} source
		chmod -R u+w source
		export CARGO_HOME="$PWD/cargo-home"
		mkdir "${tg.output}"
		mkdir caller
		for tool in cargo rustc cc gcc clang; do
			printf '#!/bin/sh\necho "used the toolchain of the caller" >&2\nexit 1\n' > "caller/$tool"
			chmod +x "caller/$tool"
		done
		export PATH="$PWD/caller:$PATH"
		cd source/workspace/app

		env ${isolated.variables} ${isolated.shell} -c "$ISOLATED" -- build --offline 2> log || { cat log; exit 1; }
		cat log
		for crate in dependency member app; do
			grep -q "proxy_complete crate_name=$crate" log
		done
		test ! -e ../target/debug
		test "$(../target/tangram/debug/app)" = 3
		cp ../target/tangram/debug/app "${tg.output}/isolated"

		cd ..
		env ${shared.variables} ${shared.shell} -c "$SHARED" -- build --offline 2> log || { cat log; exit 1; }
		cat log
		grep -q 'proxy_complete crate_name=dependency' log
		test "$(grep -c proxy_complete log)" = 1
		test "$(target/debug/app)" = 3
		test -n "$(ls target/debug/incremental)"
		cp target/debug/app "${tg.output}/shared"
	`
		.env({
			ISOLATED: isolated.script,
			SHARED: shared.script,
		})
		.then(tg.Directory.expect);
	for (const name of ["isolated", "shared"]) {
		const binary = await output.get(name).then(tg.File.expect);
		tg.assert(
			await std.wrap.Manifest.tryRead(binary),
			`the ${name} run did not produce a wrapped executable`,
		);
	}
	return true;
}

/** The caller can replace the linker and turn off the proxy of the development environment, and `build` keeps its own configuration when its environment includes the development Cargo. */
export async function testDevelopmentOverrides() {
	const linker = `CARGO_TARGET_${tripleToEnvVar(rustTriple(std.triple.host()), true)}_LINKER`;
	await std.build`
		cp -R ${developmentWorkspace()} source
		chmod -R u+w source
		root="$PWD"
		export CARGO_HOME="$root/cargo-home"
		cat > linker <<EOF
#!/bin/sh
echo linked >> "$root/linked"
exec cc "\\$@"
EOF
		chmod +x linker
		cd source/workspace
		RUSTC_WRAPPER= ${linker}="$root/linker" cargo build --offline
		test -s "$root/linked"
		test "$(target/debug/app)" = 3
		rm -rf target
		RUSTC_WRAPPER= cargo check --offline 2> log || { cat log; exit 1; }
		cat log
		if grep -q proxy_complete log; then exit 1; fi

		printf '%s\\n' '#!/bin/sh' 'echo called >> "$CARGO_HOME/wrapped"' 'exec "$@"' > "$root/wrapper"
		chmod +x "$root/wrapper"
		RUSTC_WRAPPER="$root/wrapper" cargo check --offline --target-dir other
		test -s "$CARGO_HOME/wrapped"
		echo passed > ${tg.output}
	`.env(developmentEnv());

	const source = await tests.get("hello-world").then(tg.Directory.expect);
	for (const proxy of [false, true]) {
		const output = await build({
			captureStderr: true,
			env: std.env.arg(self()),
			proxy,
			source,
		});
		const log = await output
			.get("cargo-stderr.log")
			.then(tg.File.expect)
			.then((file) => file.text);
		tg.assert(
			log.includes("proxy_complete") === proxy,
			`expected the build to honor proxy: ${proxy}`,
		);
	}
	return true;
}

export async function testUnwrapped(arg?: { proxy?: boolean }) {
	const fixture = await tests.get("hello-file-dep").then(tg.Directory.expect);
	const config = await fixture.get("data/config.txt").then(tg.File.expect);
	const outputs: Record<string, tg.Directory> = {};
	const proxy = arg?.proxy ?? false;
	for (const key of [
		"RUSTFLAGS",
		"CARGO_ENCODED_RUSTFLAGS",
		"build",
		`target.${rustTriple(std.triple.host())}`,
		"target.'cfg(all())'",
	]) {
		const fromEnv = key === "RUSTFLAGS" || key === "CARGO_ENCODED_RUSTFLAGS";
		const source = await tg.directory(fixture, {
			".cargo/config.toml": tg.file(
				fromEnv
					? '[build]\nrustflags = ["--cfg=ignored_config"]\n'
					: `[${key}]\nrustflags = ["--cfg=unwrapped_test"]\n`,
			),
			"src/main.rs": tg.file`
				#[cfg(not(unwrapped_test))]
				compile_error!("the caller's Rust flags must be preserved");
				fn main() {
					print!("{}", include_str!(concat!(env!("OUT_DIR"), "/config_embedded.txt")));
				}
			`,
		});
		const arg = {
			channel: "stable",
			env: fromEnv ? { [key]: "--cfg=unwrapped_test" } : {},
			proxy,
			source,
			unwrapped: { glibcVersion: "2.39" as const },
		};
		const output = await build(arg);
		outputs[key] = output;
		const executable = await output
			.get("bin/hello-file-dep")
			.then(tg.File.expect);
		tg.assert((await std.wrap.Manifest.read(executable)) === undefined);
		tg.assert(Object.keys(await executable.dependencies).length === 0);
		const stdout = await $`${std.wrap(executable)} > ${tg.output}`.then(
			tg.File.expect,
		);
		tg.assert((await stdout.text) === (await config.text));
	}

	return tg.directory(outputs);
}

export async function testUnwrappedProxy() {
	return testUnwrapped({ proxy: true });
}

/** A command that runs a Cargo subcommand for an unwrapped host build of a workspace, which the test runs repeatedly. */
export async function unwrappedHostCommand(
	subcommand = "build",
	target?: string,
) {
	const command = await run({
		channel: "stable",
		profile: "dev",
		source: tests.get("unwrapped-host").then(tg.Directory.expect),
		subcommand,
		...std.args.optional("target", target),
		targetDir: true,
		unwrapped: { glibcVersion: "2.39" },
	});
	return tg.Command.expect(command);
}

/** An unwrapped host build reuses its target directory. Cargo considers every unit fresh when nothing changed, rebuilds what a change affects, and compiles nothing and runs no build script again in another target directory, also when the caller's variables and the host entries of its `PATH` change. A build script sees a variable of the caller's shell only if it reports reading it. A test runs the current build of an executable. */
export async function testUnwrappedHost() {
	const command = await unwrappedHostCommand();
	const args = await command.args;
	const env = Object.fromEntries(
		Object.entries(await command.env).map(([name, { value }]) => [
			name,
			typeof value === "string" ? value : tg.Template.expect(value),
		]),
	);
	const script = tg.Template.expect(args[1]?.value);
	const testArgs = await (await unwrappedHostCommand("test")).args;
	const testScript = tg.Template.expect(testArgs[1]?.value);
	const source = tests.get("unwrapped-host").then(tg.Directory.expect);
	const target = rustTriple(std.triple.host());
	const output = await std.build`
		cp -R ${source} work
		chmod -R u+w work
		cd work
		export HOME="$PWD"
		export CALLER_VARIABLE=original
		export CALLER_REPORTED_VARIABLE=reported

		build() {
			log="${tg.output}/$1"
			if ! bash -c "$HOST_BUILD_SCRIPT" -- -v > "$log" 2>&1; then
				cat "$log" >&2
				exit 1
			fi
			"\${CARGO_TARGET_DIR:-target/reused directory}/${target}/debug/app" >> "$log"
		}

		run_test() {
			log="${tg.output}/$1"
			if ! bash -c "$HOST_TEST_SCRIPT" -- --test program -- --nocapture > "$log" 2>&1; then
				cat "$log" >&2
				exit 1
			fi
		}

		mkdir -p "${tg.output}"
		build initial

		# Require the build script to have read the caller's variable that it reports. Cargo keeps what a build script writes to its stderr in a file beside its output directory.
		if ! find "$PWD/target" -name stderr -exec grep -h 'caller_reported_variable' {} + | grep -qx 'caller_reported_variable=reported'; then
			echo "expected the build script to read the caller's variable that it reports" >&2
			exit 1
		fi

		# Build again in a new target directory from a shell whose variable and PATH changed, and require every compilation of a crate to be cached before any later step. A probe of the compiler writes no dependency information, so it keeps the caller's variables.
		CALLER_VARIABLE=changed PATH="$PATH:/changed" CARGO_TARGET_DIR="$PWD/target/caller" build caller
		compilations="$(grep 'proxy_complete' "${tg.output}/caller" | grep -Ev ' crate_name=(___|unknown) ' || true)"
		if [ -z "$compilations" ] || printf '%s\n' "$compilations" | grep -q 'cached=false'; then
			echo "expected every compilation of a crate to be cached after the caller's environment changed" >&2
			cat "${tg.output}/caller" >&2
			exit 1
		fi
		echo "every compilation of a crate was cached after the caller's environment changed" >&2

		# Require every run of a build script to be cached too.
		runs="$(find "$PWD/target/caller" -name stderr -exec grep -h 'runner_complete' {} + || true)"
		if [ -z "$runs" ] || printf '%s\n' "$runs" | grep -q 'cached=false'; then
			echo "expected every run of a build script to be cached after the caller's environment changed" >&2
			printf '%s\n' "$runs" >&2
			exit 1
		fi

		build unchanged
		echo resame > shared/same.txt
		build same
		echo relinked > shared/linked.txt
		build linked
		echo reread > shared/read.txt
		build read
		sed -i s/original/edited/ packages/message/src/lib.rs
		build source
		echo reincluded > shared/included.txt
		build included
		sed -i s/generated/regenerated/ packages/codegen/src/lib.rs
		build dependency
		build unchanged-again
		CARGO_TARGET_DIR="$PWD/target/new" build new-target
		run_test test
		sed -i 's/{}, {GENERATED}/{}; {GENERATED}/' packages/app/src/main.rs
		run_test test-edited
	`
		.env(env, { HOST_BUILD_SCRIPT: script, HOST_TEST_SCRIPT: testScript })
		.then(tg.Directory.expect);

	const log = async (name: string) =>
		await output
			.get(name)
			.then(tg.File.expect)
			.then((file) => file.text);
	for (const [name, message] of [
		["initial", "original, generated read read linked, included"],
		["caller", "original, generated read read linked, included"],
		["same", "original, generated read resame linked, included"],
		["linked", "original, generated read resame relinked, included"],
		["read", "original, generated reread resame relinked, included"],
		["source", "edited, generated reread resame relinked, included"],
		["included", "edited, generated reread resame relinked, reincluded"],
		["dependency", "edited, regenerated reread resame relinked, reincluded"],
		["new-target", "edited, regenerated reread resame relinked, reincluded"],
	] as const) {
		const text = await log(name);
		tg.assert(text.trim().endsWith(message), `unexpected output: ${text}`);
	}
	for (const name of ["unchanged", "unchanged-again"]) {
		const text = await log(name);
		const fresh = text.match(/^ *Fresh /gm)?.length;
		tg.assert(
			fresh === 3 && !/^ *(Compiling|Dirty) /m.test(text),
			`expected every unit to be fresh: ${text}`,
		);
	}
	const text = await log("new-target");
	tg.assert(
		text.includes("cached=true") && !text.includes("cached=false"),
		`expected every compilation to be cached: ${text}`,
	);
	for (const [name, separator] of [
		["test", ","],
		["test-edited", ";"],
	] as const) {
		const message = `edited${separator} regenerated reread resame relinked, reincluded`;
		const text = await log(name);
		tg.assert(text.includes(message), `unexpected output: ${text}`);
	}

	return output;
}

/** Use the command's wrapped Bash or the sandbox's Bash in place of /bin/bash. */
export async function hostInvocation(command: tg.Command) {
	const script = tg.Template.expect((await command.args)[1]?.value);
	const variables = Object.entries(await command.env).map(
		([name, { value }]) =>
			tg`"${name}=${typeof value === "string" ? value : tg.Template.expect(value)}"`,
	);
	return {
		script,
		shell: (await command.executable).artifact ?? "bash",
		variables: tg.Template.join(" ", ...variables),
	};
}

/** Run a workspace build script outside of a sandbox with the requested changes to the caller's environment. */
export async function testHostEnv() {
	const source = await tests.get("hello-codegen").then(tg.Directory.expect);
	const tools = await tg.directory({
		"bin/cargo-env-tool": tg.file("#!/bin/sh\necho dependency\n", {
			executable: true,
		}),
		include: tg.directory(),
		lib: tg.directory(),
	});
	const deps = await std.deps({ tools: { build: pkgconf, kind: "full" } });
	const literal = "a 'quote' \"$HOME\" $(exit 1) `pwd`";
	const command = await run(
		{
			deps,
			dependencies: { tools },
			env: {
				"CFLAGS_aarch64-unknown-linux-gnu": tg.Mutation.suffix("-DEXTRA", " "),
				DEFAULT: tg.Mutation.setIfUnset("default"),
				EMPTY: tg.Mutation.setIfUnset("default"),
				EXISTING: tg.Mutation.setIfUnset("default"),
				LITERAL: literal,
				ORDER: tg.Mutation.prefix("first", ":"),
				SOURCE_DATE_EPOCH: "456",
			},
			source,
			targetDir: true,
		},
		{
			env: {
				ORDER: tg.Mutation.suffix("last", " "),
				PATH: tg.Mutation.suffix("/extra", ":"),
				RUSTFLAGS: tg.Mutation.suffix("--cfg after", " "),
			},
			pre: `test "$(printenv CFLAGS_aarch64-unknown-linux-gnu)" = "-O2 -DEXTRA"
				test "$ORDER" = "last:first:middle"
				test "$DEFAULT" = default
				test "$EMPTY" = ""
				test "$EXISTING" = caller
				test "$LITERAL" = "$EXPECTED_LITERAL"
				test "$SOURCE_DATE_EPOCH" = 456
				test "$RUSTFLAGS" = "--cfg before --cfg after"
				test "$(cargo-env-tool)" = dependency
				[[ "$PATH" = "/extra:$TOOLS/bin:"*":$CALLER_PATH" ]]
				[[ "$CPATH" = "$TOOLS/include"* ]]
				[[ "$LIBRARY_PATH" = "$TOOLS/lib:"*"$CALLER_LIBS" ]]`,
		},
	);
	const { script, shell, variables } = await hostInvocation(command);
	const output = await std.build`
		cp -R ${source} work
		chmod -R u+w work
		cd work
		export HOME="$PWD"
		export CALLER_PATH="$PATH" CALLER_LIBS="\${LIBRARY_PATH:-/caller}"
		export LIBRARY_PATH="$CALLER_LIBS"
		unset DEFAULT CPATH
		env CFLAGS_aarch64-unknown-linux-gnu=-O2 EMPTY="" EXISTING=caller SOURCE_DATE_EPOCH=123 ORDER=middle RUSTFLAGS="--cfg before" ${variables} ${shell} -c "$SCRIPT" -- build --offline
		./target/debug/hello-codegen > ${tg.output}
	`
		.env({
			EXPECTED_LITERAL: literal,
			SCRIPT: script,
			TOOLS: tools,
		})
		.then(tg.File.expect);
	tg.assert((await output.text).trim() === "generated at build time");
	return output;
}

/** The scripts of host builds stay valid shell when a declared variable's name is not a shell variable's, such as a name with a hyphen or a single quote, which a shell cannot export. Each declared variable reaches Cargo with its declared value over a conflicting value in the caller's environment, when the caller's environment and then the command's are given to the script, as `tg run` gives them, and the record of the caller's environment leaves the declared variables out. */
export async function testHostScriptQuoting() {
	const source = tests.get("unwrapped-host").then(tg.Directory.expect);
	const env = {
		"CC_aarch64-unknown-linux-gnu": "declared",
		"OWNER'S_SETTING": "declared",
		OTHER_SETTING: "declared",
	};
	const runCommand = await run({
		env,
		pre: 'export PATH="$FAKE_CARGO:$PATH"',
		source,
		targetDir: true,
	});
	const unwrappedCommand = tg.Command.expect(
		await run({
			channel: "stable",
			env,
			source,
			targetDir: true,
			unwrapped: { glibcVersion: "2.39" },
		}),
	);

	const runInvocation = await hostInvocation(runCommand);
	const unwrappedInvocation = await hostInvocation(unwrappedCommand);

	// Read the environment that Cargo receives with the build machine's `env` on macOS, because the wrapped `env` of the sandbox's utilities leaves out a variable whose name holds a single quote.
	const darwin = std.triple.os(std.triple.host()) === "darwin";
	const printer = darwin ? "/usr/bin/env" : "env";
	const output = await std.build`
		mkdir -p "${tg.output}" bin work
		cp -R ${source}/. work
		chmod -R u+w work
		cd work
		printf '%s' "$RUN_SCRIPT" > "${tg.output}/run.sh"
		printf '%s' "$UNWRAPPED_SCRIPT" > "${tg.output}/unwrapped.sh"
		bash -n "${tg.output}/run.sh"
		bash -n "${tg.output}/unwrapped.sh"

		# Replace Cargo with a program that reports the declared variables, and run each script from a caller whose environment holds a conflicting value of each one.
		declared='^(CC_aarch64-unknown-linux-gnu|OWNER.S_SETTING|OTHER_SETTING)='
		printf '%s\n' "#!$(command -v bash)" "${printer} | grep -E '$declared' | sort" 'echo "record=\${TGRUSTC_CALLER_ENV:+set}"' 'printf "%s\\n" "\${TGRUSTC_CALLER_ENV:-}" | tr " " "\\n" | grep -cE "^(CC_aarch64-unknown-linux-gnu|OWNER.S_SETTING|OTHER_SETTING)=" | sed "s/^/declared in the record=/"' > ../bin/cargo
		chmod +x ../bin/cargo
		set -- "CC_aarch64-unknown-linux-gnu=caller" "OWNER'S_SETTING=caller" OTHER_SETTING=caller
		env "$@" ${runInvocation.variables} FAKE_CARGO="$(cd ../bin && pwd)" ${runInvocation.shell} -c "$RUN_SCRIPT" -- build > "${tg.output}/run.txt"
		env "$@" ${unwrappedInvocation.variables} PATH="$(cd ../bin && pwd):$PATH" bash -c "$UNWRAPPED_SCRIPT" -- > "${tg.output}/unwrapped.txt"
	`
		.env({
			RUN_SCRIPT: runInvocation.script,
			UNWRAPPED_SCRIPT: unwrappedInvocation.script,
		})
		.then(tg.Directory.expect);
	const expected = [
		"CC_aarch64-unknown-linux-gnu=declared",
		"OTHER_SETTING=declared",
		...(darwin ? ["OWNER'S_SETTING=declared"] : []),
		"record=set",
		"declared in the record=0",
		"",
	].join("\n");
	for (const name of ["run.txt", "unwrapped.txt"]) {
		const text = await output
			.get(name)
			.then(tg.File.expect)
			.then((file) => file.text);
		tg.assert(text === expected, `unexpected output in ${name}: ${text}`);
	}
	return output;
}

/** Unwrapped host builds for two targets share a target directory. Cargo considers every unit fresh when the target changes back. */
export async function testUnwrappedHostTargets() {
	const host = std.sdk.canonicalTriple(std.triple.host());
	const arch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const crossTarget =
		std.triple.os(host) === "linux"
			? `${arch}-unknown-linux-gnu`
			: `${arch}-apple-darwin`;

	const native = await hostInvocation(await unwrappedHostCommand());
	const cross = await hostInvocation(
		await unwrappedHostCommand("build", crossTarget),
	);
	const source = tests.get("unwrapped-host").then(tg.Directory.expect);
	const output = await std.build`
		cp -R ${source} work
		chmod -R u+w work
		cd work
		export HOME="$PWD"

		build() {
			log="${tg.output}/$1"
			case "$1" in
				native*) set -- ${native.variables} bash -c "$NATIVE_SCRIPT" ;;
				*) set -- ${cross.variables} bash -c "$CROSS_SCRIPT" ;;
			esac
			if ! env "$@" -- -v > "$log" 2>&1; then
				cat "$log" >&2
				exit 1
			fi
		}

		mkdir -p "${tg.output}"
		build native
		build cross
		build native-again
		build cross-again
		for target in ${rustTriple(host)} ${rustTriple(crossTarget)}; do
			test -x "target/reused directory/$target/debug/app"
		done
	`
		.env({ CROSS_SCRIPT: cross.script, NATIVE_SCRIPT: native.script })
		.then(tg.Directory.expect);
	for (const name of ["native-again", "cross-again"]) {
		const text = await output
			.get(name)
			.then(tg.File.expect)
			.then((file) => file.text);
		const fresh = text.match(/^ *Fresh /gm)?.length;
		tg.assert(
			fresh === 3 && !/^ *(Compiling|Dirty) /m.test(text),
			`expected every unit to be fresh: ${text}`,
		);
	}

	return output;
}

/** Experimental. A build starts from the target directory of an earlier build, with the proxy and without it. */
export async function testWarmTargetDir() {
	await Promise.all([false, true].map((proxy) => warmTargetDirCase(proxy)));
	return true;
}

/** Build a workspace, and build it again from the earlier target directory without a change, after an edit to a library, after an edit to a file that only the library's build script reads, after the edit to the library is undone, to run the tests, and with another environment. Cargo considers every unit fresh when nothing changed, and compiles exactly the units that an edit affects. */
async function warmTargetDirCase(proxy: boolean) {
	// Give the library a build script that reads a file of its package without naming it, so that Cargo runs the build script again when any file of the package changes.
	const fixture = await tests.get("hello-workspace").then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"packages/greeting/build.rs": tg.file`
			fn main() {
				let suffix = std::fs::read_to_string("suffix.txt").unwrap();
				println!("cargo:rustc-env=GREETING_SUFFIX={}", suffix.trim());
			}
		`,
		"packages/greeting/src/lib.rs": tg.file(
			'pub const GREETING: &str = concat!("Hello from a workspace", env!("GREETING_SUFFIX"));\n',
		),
		"packages/greeting/suffix.txt": tg.file("!\n"),
	});
	const editedLibrary = await tg.directory(source, {
		"packages/greeting/src/lib.rs": tg.file(
			'pub const GREETING: &str = concat!("Hello from an edited workspace", env!("GREETING_SUFFIX"));\n',
		),
	});
	const editedSuffix = await tg.directory(source, {
		"packages/greeting/suffix.txt": tg.file("?\n"),
	});
	const arg = {
		captureStderr: true,
		env: { CARGO_TERM_VERBOSE: "true" },
		profile: "dev",
		proxy,
	};

	// Build the workspace and keep its target directory, which holds no data of incremental compilation.
	const first = await build(arg, { keepTargetDir: true, source });
	const target = await first.get("target").then(tg.Directory.expect);
	tg.assert(
		!(await containsDirectory(target, "incremental")),
		"the target directory should not hold the data of incremental compilation",
	);

	// Build the workspace again from the target directory, without a change, after each edit, and after the edit to the library is undone.
	const unchanged = await build(arg, { source, warmTargetDir: target });
	const library = await build(arg, {
		keepTargetDir: true,
		source: editedLibrary,
		warmTargetDir: target,
	});
	const suffix = await build(arg, {
		source: editedSuffix,
		warmTargetDir: target,
	});
	const undone = await build(arg, {
		source,
		warmTargetDir: await library.get("target").then(tg.Directory.expect),
	});

	// Run the tests of the default member from the target directory, which compiles only its test harness.
	const test = await build(arg, {
		source,
		subcommand: "test",
		warmTargetDir: target,
	});

	// Build from the target directory with another environment, which starts from an empty target directory.
	const environment = await build(arg, {
		env: { TANGRAM_WARM_TARGET_DIR_TEST: "1" },
		source,
		warmTargetDir: target,
	});

	// Check the output of each build, the units that Cargo compiled, and the compilations that went through the proxy.
	const all = ["bytes", "cli", "greeting"];
	const edited = ["cli", "greeting"];
	const cases: Array<{
		compiled: Array<string>;
		crates: Array<string>;
		message: string | undefined;
		name: string;
		output: tg.Directory;
	}> = [
		{
			compiled: all,
			crates: ["build_script_build", ...all],
			message: "Hello from a workspace!",
			name: "first",
			output: first,
		},
		{
			compiled: [],
			crates: [],
			message: "Hello from a workspace!",
			name: "unchanged",
			output: unchanged,
		},
		{
			compiled: edited,
			crates: edited,
			message: "Hello from an edited workspace!",
			name: "library",
			output: library,
		},
		{
			compiled: edited,
			crates: edited,
			message: "Hello from a workspace?",
			name: "suffix",
			output: suffix,
		},
		{
			compiled: edited,
			crates: edited,
			message: "Hello from a workspace!",
			name: "undone",
			output: undone,
		},
		{
			compiled: ["cli"],
			crates: ["cli"],
			message: undefined,
			name: "test",
			output: test,
		},
		{
			compiled: all,
			crates: ["build_script_build", ...all],
			message: "Hello from a workspace!",
			name: "environment",
			output: environment,
		},
	];
	const earlierLines = new Set<string>();
	for (const { compiled, crates, message, name, output } of cases) {
		const description = `the ${name} build with proxy=${proxy}`;
		if (message !== undefined) {
			const stdout = await $`${output}/bin/cli > ${tg.output}`.then(
				tg.File.expect,
			);
			const text = (await stdout.text).trim();
			tg.assert(text === message, `${description} printed "${text}"`);
		}
		const log = await output
			.get("cargo-stderr.log")
			.then(tg.File.expect)
			.then((file) => file.text);
		const lines = log.split("\n");

		// Check the packages that Cargo compiled and those that it found fresh.
		const packages = (status: string) =>
			[...log.matchAll(new RegExp(`^ *${status} (\\S+) v`, "gm"))]
				.map((match) => match[1])
				.sort();
		const fresh = all.filter((name) => !compiled.includes(name));
		tg.assert(
			JSON.stringify(packages("Compiling")) === JSON.stringify(compiled) &&
				JSON.stringify(packages("Fresh")) === JSON.stringify(fresh),
			`${description} should compile ${compiled} and find ${fresh} fresh: ${log}`,
		);

		// Check the crates that Cargo ran the compiler or the proxy for, which it reports with `Running`.
		const running = lines
			.filter((line) => /^ *Running `/.test(line))
			.flatMap((line) => /--crate-name (\S+)/.exec(line)?.[1] ?? [])
			.sort();
		tg.assert(
			JSON.stringify(running) === JSON.stringify(crates),
			`${description} should run the compiler for ${crates}, but ran it for ${running}: ${log}`,
		);
		if (name === "unchanged") {
			tg.assert(
				!lines.some((line) => /^ *Running `/.test(line)),
				`${description} should run no command: ${log}`,
			);
		}

		// Check the crates that went through the proxy. Cargo replays the stderr of a fresh unit, so a line that an earlier build printed is a replay.
		if (proxy) {
			const proxied = lines
				.filter(
					(line) =>
						line.startsWith("proxy_complete ") && !earlierLines.has(line),
				)
				.flatMap((line) => /crate_name=(\w+)/.exec(line)?.[1] ?? [])
				.sort();
			tg.assert(
				JSON.stringify(proxied) === JSON.stringify(crates),
				`${description} should compile ${crates} through the proxy, but compiled ${proxied}: ${log}`,
			);
		}
		for (const line of lines) {
			earlierLines.add(line);
		}
	}

	// A build that finds every unit fresh installs the executable of the earlier build with its dependencies.
	const executable = async (output: tg.Directory) =>
		(await output.get("bin/cli").then(tg.File.expect)).id;
	tg.assert(
		(await executable(unchanged)) === (await executable(first)),
		"a build that finds every unit fresh should install the same executable",
	);

	return true;
}

/** Whether a directory contains a directory with a name at any depth. */
async function containsDirectory(
	directory: tg.Directory,
	name: string,
): Promise<boolean> {
	for await (const [entryName, artifact] of directory) {
		if (artifact instanceof tg.Directory) {
			if (entryName === name || (await containsDirectory(artifact, name))) {
				return true;
			}
		}
	}
	return false;
}

export async function testUnwrappedBuildScript() {
	// An unwrapped build script spawns the compiler through fork and exec, as the cc crate does, and unwinds a caught panic.
	const source = tg.directory({
		"Cargo.toml": tg.file`
			[package]
			name = "unwrapped-build-script"
			version = "0.1.0"
			edition = "2021"
		`,
		"Cargo.lock": tg.file`
			version = 4

			[[package]]
			name = "unwrapped-build-script"
			version = "0.1.0"
		`,
		"build.rs": tg.file`
			use std::{os::unix::process::CommandExt as _, process::{Command, Stdio}};
			fn main() {
				let mut command = Command::new("cc");
				command.arg("--version").stdout(Stdio::null());
				unsafe { command.pre_exec(|| Ok(())) };
				assert!(command.status().unwrap().success());
				assert!(std::panic::catch_unwind(|| panic!("caught")).is_err());
			}
		`,
		"src/main.rs": tg.file`fn main() {}`,
	});
	await build({ source, unwrapped: { glibcVersion: "2.39" } });
	return true;
}

export async function testUnwrappedCross(arg?: { proxy?: boolean }) {
	// A cross build compiles C for the target in a build script, against the deployment glibc's headers on Linux, and links the build script for the build machine.
	const host = std.sdk.canonicalTriple(std.triple.host());
	const os = std.triple.os(host);
	const arch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const target =
		os === "linux" ? `${arch}-unknown-linux-gnu` : `${arch}-apple-darwin`;
	const output = await build({
		channel: "stable",
		host,
		proxy: arg?.proxy ?? false,
		source: unwrappedCrossSource(),
		target,
		unwrapped: { glibcVersion: "2.35" },
	});
	const executable = await output
		.get("bin/unwrapped-cross")
		.then(tg.File.expect);
	const metadata = await std.file.executableMetadata(executable);
	tg.assert(
		os === "linux"
			? metadata.format === "elf" && metadata.arch === arch
			: metadata.format === "mach-o" && metadata.arches.includes(arch),
	);

	return output;
}

export async function testUnwrappedCrossProxy() {
	return testUnwrappedCross({ proxy: true });
}

export async function testUnwrappedCrossDarwin(arg?: { proxy?: boolean }) {
	// A Linux build machine builds the unwrapped cross fixture for both macOS architectures with the LLVM cross toolchain.
	const host = std.sdk.canonicalTriple(std.triple.host());
	if (std.triple.os(host) !== "linux") {
		return true;
	}
	const outputs: Record<string, tg.Directory> = {};
	for (const arch of ["aarch64", "x86_64"] as const) {
		const target = `${arch}-apple-darwin`;
		const output = await build({
			channel: "stable",
			host,
			proxy: arg?.proxy ?? false,
			source: unwrappedCrossSource(),
			target,
			unwrapped: true,
		});
		const executable = await output
			.get("bin/unwrapped-cross")
			.then(tg.File.expect);
		const metadata = await std.file.executableMetadata(executable);
		tg.assert(
			metadata.format === "mach-o" && metadata.arches.includes(arch),
			`expected a Mach-O executable for ${arch}`,
		);
		outputs[target] = output;
	}

	return tg.directory(outputs);
}

export async function testUnwrappedCrossDarwinProxy() {
	return testUnwrappedCrossDarwin({ proxy: true });
}

/** A crate whose build script compiles C for the target through the `CC_`, `AR_`, and `CFLAGS_` variables for the target. */
function unwrappedCrossSource() {
	return tg.directory({
		".cargo/config.toml": tg.file`[build]
rustflags = ["--cfg=unwrapped_test"]
`,
		"Cargo.toml": tg.file`
			[package]
			name = "unwrapped-cross"
			version = "0.1.0"
			edition = "2021"
		`,
		"Cargo.lock": tg.file`
			version = 4

			[[package]]
			name = "unwrapped-cross"
			version = "0.1.0"
		`,
		"answer.c": tg.file`
			#include <stdlib.h>
			int answer(void) { return (int)strtol("42", NULL, 10); }
		`,
		"build.rs": tg.file`
			use std::{env, process::Command};
			fn main() {
				let target = env::var("TARGET").unwrap().replace('-', "_");
				let out = env::var("OUT_DIR").unwrap();
				let cc = env::var(format!("CC_{target}")).unwrap();
				let ar = env::var(format!("AR_{target}")).unwrap();
				let flags = env::var(format!("CFLAGS_{target}")).unwrap();
				assert!(!env::var("CFLAGS").unwrap_or_default().contains("--sysroot"));
				let script = format!("{cc} {flags} -c answer.c -o {out}/answer.o && {ar} rcs {out}/libanswer.a {out}/answer.o");
				assert!(Command::new("sh").arg("-c").arg(script).status().unwrap().success());
				println!("cargo:rustc-link-search=native={out}");
				println!("cargo:rustc-link-lib=static=answer");
			}
		`,
		"src/main.rs": tg.file`
			#[cfg(not(unwrapped_test))]
			compile_error!("the caller's Rust flags must be preserved");
			unsafe extern "C" {
				fn answer() -> i32;
			}
			fn main() {
				println!("{}", unsafe { answer() });
			}
		`,
	});
}

export async function testNestedCargoOffline() {
	// A build script runs Cargo, as shadow-rs does, and the nested invocation fails promptly without network access instead of retrying the network.
	const source = tg.directory({
		"Cargo.toml": tg.file`
			[package]
			name = "nested-cargo-offline"
			version = "0.1.0"
			edition = "2021"

			[dependencies]
			itoa = "1"
		`,
		"Cargo.lock": tg.file`
			version = 4

			[[package]]
			name = "itoa"
			version = "1.0.14"
			source = "registry+https://github.com/rust-lang/crates.io-index"
			checksum = "d75a2a4b1b190afb6f5425f10f6a8f959d2ea0b9c2b1d79553551850539e4674"

			[[package]]
			name = "nested-cargo-offline"
			version = "0.1.0"
			dependencies = [
			 "itoa",
			]
		`,
		"build.rs": tg.file`
			use std::{process::Command, time::{Duration, Instant}};
			fn main() {
				let start = Instant::now();
				Command::new(std::env::var("CARGO").unwrap()).arg("tree").output().unwrap();
				assert!(start.elapsed() < Duration::from_secs(5), "the nested cargo invocation retried the network");
			}
		`,
		"src/main.rs": tg.file`fn main() {}`,
	});
	await build({ source });
	return true;
}

export async function testStaticLibrary() {
	// A build of a crate with a static library and an executable installs both, and a C program links the library.
	const source = tg.directory({
		"Cargo.toml": tg.file`
			[package]
			name = "static-library"
			version = "0.1.0"
			edition = "2021"

			[lib]
			crate-type = ["staticlib"]
		`,
		"Cargo.lock": tg.file`
			version = 4

			[[package]]
			name = "static-library"
			version = "0.1.0"
		`,
		"src/lib.rs": tg.file`
			#[unsafe(no_mangle)]
			pub extern "C" fn answer() -> i32 {
				42
			}
		`,
		"src/main.rs": tg.file`fn main() {}`,
	});
	const output = await build({ source });
	const library = await output
		.get("lib/libstatic_library.a")
		.then(tg.File.expect);
	const executable = await output.tryGet("bin/static-library");
	tg.assert(
		executable instanceof tg.File,
		"the build should still install the executable",
	);
	const program = tg.file`
		#include <stdio.h>
		int answer(void);
		int main(void) {
			printf("%d", answer());
			return 0;
		}
	`;
	const stdout = await $`
		cc -x c ${program} -x none ${library} -o program
		./program > ${tg.output}
	`
		.env(std.sdk())
		.then(tg.File.expect);
	tg.assert((await stdout.text) === "42");

	// A build without a static library has no library directory.
	const plain = await build({
		source: tg.directory(source, {
			"Cargo.toml": tg.file`
				[package]
				name = "static-library"
				version = "0.1.0"
				edition = "2021"
			`,
		}),
	});
	const libraries = await plain.tryGet("lib");
	tg.assert(
		!(libraries instanceof tg.Directory),
		"a build without a static library should not have a library directory",
	);

	return true;
}

export async function testTestSubcommand() {
	// A test run builds the crate's executable for its integration test and leaves it out of the output.
	const source = tg.directory({
		"Cargo.toml": tg.file`
			[package]
			name = "test-subcommand"
			version = "0.1.0"
			edition = "2021"
		`,
		"Cargo.lock": tg.file`
			version = 4

			[[package]]
			name = "test-subcommand"
			version = "0.1.0"
		`,
		"src/main.rs": tg.file`fn main() {}`,
		"tests/run.rs": tg.file`
			#[test]
			fn run() {
				let executable = env!("CARGO_BIN_EXE_test-subcommand");
				assert!(std::process::Command::new(executable).status().unwrap().success());
			}
		`,
	});
	const output = await build({ source, subcommand: "test" });
	const executable = await output.tryGet("bin/test-subcommand");
	tg.assert(
		executable === null,
		"the test run should not install the executable",
	);
	return true;
}

export async function testConfig() {
	const fixture = await tests.get("cargo-config").then(tg.Directory.expect);
	const nested = await tg.directory({
		".cargo": fixture.get(".cargo"),
		project: tg.directory(fixture, {
			".cargo/config.toml": tg.file(`
[env]
TANGRAM_CONFIG_MESSAGE = { value = "message.txt", relative = true }
`),
			"message.txt": tg.file("nested\n"),
		}),
	});
	const sources = [
		{ manifestSubdir: undefined, message: "configured", source: fixture },
		{ manifestSubdir: "project", message: "nested", source: nested },
	];

	// Exercise the project configuration with immutable and copied sources.
	for (const buildInTree of [false, true]) {
		for (const { manifestSubdir, message, source } of sources) {
			const arg = {
				buildInTree,
				env: { TANGRAM_CONFIG_OVERRIDE: "environment" },
				...std.args.optional("manifestSubdir", manifestSubdir),
				profile: "configured",
				source,
			};
			const output = await build(arg);
			const stdout = await $`
				${output}/bin/cargo-config > ${tg.output}
			`.then(tg.File.expect);
			const text = await stdout.text;
			tg.assert(
				text.trim() === `${message} environment 128`,
				`unexpected output: ${text}`,
			);
		}
	}

	return true;
}

/** A proxied build of a copy of the source compiles a source whose root module imports a path outside of the source, which the copy does not hold. */
export async function testInTreeOutsideImport() {
	const fixture = await tests.get("hello-workspace").then(tg.Directory.expect);
	const outside = await tg.file("export default 1;\n");
	const source = await tg.directory(fixture, {
		"tangram.ts": tg.file({
			contents:
				'import value from "../outside.tg.ts";\nexport default value;\n',
			dependencies: { "../outside.tg.ts": outside },
		}),
	});
	const output = await build({ buildInTree: true, proxy: true, source });
	tg.File.assert(await output.get("bin/cli"));

	return true;
}

/** A proxied build of a copy of the source runs a build script that reads a file from outside of its crate. */
export async function testInTreeSiblingFile() {
	const fixture = await tests.get("hello-workspace").then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"packages/greeting/build.rs": tg.file`
			fn main() {
				let greeting = std::fs::read_to_string("../../greeting.txt").unwrap();
				println!("cargo:rustc-env=GREETING={}", greeting.trim());
			}
		`,
		"packages/greeting/src/lib.rs": tg.file(
			'pub const GREETING: &str = env!("GREETING");\n',
		),
		"greeting.txt": tg.file("Hello from the workspace root!\n"),
	});
	const output = await build({ buildInTree: true, proxy: true, source });
	const stdout = await $`${output}/bin/cli > ${tg.output}`.then(tg.File.expect);
	const text = (await stdout.text).trim();
	tg.assert(
		text === "Hello from the workspace root!",
		`unexpected output: ${text}`,
	);

	return true;
}

export async function testUnproxiedWorkspace() {
	const helloWorkspace = await build({
		source: tests.get("hello-workspace").then(tg.Directory.expect),
		captureStderr: true,
		env: {
			TANGRAM_LINKER_TRACING: "tgld=trace",
		},
		pre: "set -x",
		proxy: false,
		timings: true,
		verbose: true,
	});
	tg.File.assert(await helloWorkspace.get("cargo-stderr.log"));
	tg.Directory.assert(await helloWorkspace.get("cargo-timings"));

	const helloOutput = await $`
		${helloWorkspace}/bin/cli >> ${tg.output}
	`.then(tg.File.expect);
	const helloText = await helloOutput.text;
	tg.assert(helloText.trim() === "Hello from a workspace!");

	const helloOpenssl = build({
		source: tests.get("hello-openssl").then(tg.Directory.expect),
		env: std.env.arg(openssl(), pkgconf(), {
			TANGRAM_LINKER_TRACING: "tgld=trace",
		}),
		proxy: false,
	});

	const openSslOutput = await $`
		${helloOpenssl}/bin/hello-openssl >> ${tg.output}
	`.then(tg.File.expect);
	const openSslText = await openSslOutput.text;
	tg.assert(
		openSslText.trim() === "Hello, from a crate that links against libssl!",
	);
	return true;
}

export async function testUnproxiedWorkspaceCross() {
	// Cross-compile for the other architecture of the host's operating system.
	const host = std.sdk.canonicalTriple(std.triple.host());
	const arch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const target =
		std.triple.os(host) === "linux"
			? `${arch}-unknown-linux-gnu`
			: `${arch}-apple-darwin`;
	const helloWorkspace = build({
		host,
		target,
		source: tests.get("hello-workspace").then(tg.Directory.expect),
		env: {
			TANGRAM_LINKER_TRACING: "tgld=trace",
		},
		pre: "set -x",
		proxy: false,
		verbose: true,
	});
	return helloWorkspace;
}

// Compare the results of cargo vendor and vendorDependencies.
export async function testVendorDependencies() {
	const sourceDirectory = await tests
		.get("hello-openssl")
		.then(tg.Directory.expect);
	const cargoLock = await sourceDirectory
		.get("Cargo.lock")
		.then(tg.File.expect);
	const tgVendored = vendorDependencies(cargoLock);
	const cargoVendored = vendoredSources({
		source: sourceDirectory,
		useCargoVendor: true,
	});
	console.log("tgVendored", (await tgVendored).id);
	console.log("cargoVendored", await cargoVendored);
	return true;
}

/** Honor named channels and use the package's stable compiler for numeric project pins. */
export async function testProjectChannel() {
	for (const channel of [
		"1.90",
		"1.95.0",
		"1.97.1",
		"stable",
		"beta",
		"nightly",
		"nightly-2026-10-12",
	]) {
		const source = await tg.directory({
			"rust-toolchain.toml": tg.file(`[toolchain]\nchannel = "${channel}"\n`),
		});
		const expected = channel.startsWith("1.") ? "stable" : channel;
		tg.assert((await projectChannel(source)) === expected);
	}
	tg.assert((await projectChannel(await tg.directory())) === undefined);
	return true;
}

/** Merge the dependency overrides by name unless the caller replaces or clears the entire map. */
export async function testDependencyOverrides() {
	const source = await tg.directory();
	const base = { source, dependencies: { pcre2: false, openssl: true } };
	const merged = await arg(base, { dependencies: { openssl: "host" } });
	tg.assert(merged.dependencies?.pcre2 === false);
	tg.assert(merged.dependencies.openssl === "host");

	const replaced = await arg(base, {
		dependencies: tg.Mutation.set({ openssl: false }),
	});
	tg.assert(replaced.dependencies?.openssl === false);
	tg.assert(replaced.dependencies.pcre2 === undefined);
	const cleared = await arg(base, { dependencies: tg.Mutation.unset() });
	tg.assert(cleared.dependencies === undefined);
}

/** Validate source and target ownership before installing a toolchain. */
export async function testTargetSelection() {
	const snapshot = await tg.directory();
	for (const bootstrap of [true, false]) {
		for (const source of [snapshot, "."]) {
			for (const targetDir of [false, true, "target/custom"]) {
				const options = { source, targetDir, bootstrap };
				const isolated = source === snapshot && targetDir === false;
				tg.assert((await arg(options)).sandbox === isolated);
				tg.assert((await arg(options, { sandbox: false })).sandbox === false);
				if (!isolated) {
					let rejected = false;
					try {
						await arg(options, { sandbox: true });
					} catch {
						rejected = true;
					}
					tg.assert(rejected);
				}
			}
		}
	}
}
