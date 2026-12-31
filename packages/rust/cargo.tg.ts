import pkgconf from "pkgconf" with { source: "../pkgconf.tg.ts" };
import * as std from "std" with { source: "../std" };
import {
	buildScript,
	defaultTarget,
	type Options,
	quote,
} from "./build_script.tg.ts";
import { projectChannel } from "./compiler.tg.ts";
import * as proxy from "./proxy.tg.ts";
import {
	rustTriple,
	bindHostInputs,
	cargoEnvironment,
	type ToolchainArg,
} from "./tools.tg.ts";
import * as vendor from "./vendor.tg.ts";
import * as warm from "./warm.tg.ts";

export type { Features } from "./build_script.tg.ts";

export type Arg = ToolchainArg &
	Omit<Options, "vendorConfig"> &
	std.args.Execution &
	Pick<std.phases.RunArg, "checksum" | "debug" | "memory" | "processName"> &
	warm.Arg & {
		/** A directory supplies a snapshot. A path selects a live workspace. */
		source?: tg.Directory | string;
		build?: string;
		/** Compile a writable copy of the source. */
		buildInTree?: boolean;
		manifestSubdir?: string;
		/** Compile workspace members and run build scripts and tests locally. Sandboxed tests get a writable copy of the workspace by default. */
		passthrough?: boolean;
		/** Fully proxied builds default to 256 jobs. */
		parallelJobs?: number;
		/** Memory bounds in bytes for each proxied compiler, build script or test binary. */
		proxyMemory?: number | tg.Sandbox.Resource | null;
		/** Declare variables here to pass them to every proxied compilation. */
		env?: std.env.Arg;
		deps?: std.deps.ConfigArg;
		dependencies?: std.args.DependencyArgs;
		run?: string;
		subtreeEnv?: std.env.Arg;
		subtreeSdk?: std.sdk.Arg;
		pkgConfig?: boolean;
		useCargoVendor?: boolean;
		phases?: std.phases.Arg | std.phases.Arg[];
		verbose?: boolean;
	};

export type ResolvedArg = Arg & {
	build: string;
	host: string;
	sandbox: boolean;
	source: tg.Directory | string;
};

/** Build with the selected toolchain and package only the artifacts Cargo reports. */
export async function build(...args: tg.Args<Arg>): Promise<tg.Directory> {
	const options = await arg(...args);
	const { unwrapped } = options;
	const host = rustTriple(options.build);
	const target = rustTriple(options.target ?? options.host);
	const { tools, env } = await buildEnv(options, host, target);
	const snapshot =
		options.keepTargetDir || options.warmTargetDir
			? await warm.prepare(options, env)
			: undefined;

	const crossTarget = target === host ? undefined : target;
	const phases = await buildPhases(options, crossTarget, tools, snapshot);
	const output = await std.phases
		.run({
			bootstrap: options.bootstrap ?? false,
			cd: false,
			checksum: options.checksum ?? null,
			debug: options.debug ?? false,
			env,
			memory: options.memory ?? null,
			network: options.network ?? false,
			phases: [phases, options.phases ?? []].flat(),
			processName: options.processName ?? null,
			sandbox: options.sandbox,
		})
		.then(tg.Directory.expect);

	let result = snapshot ? await snapshot.finish(output) : output;
	if (unwrapped)
		result = await std.directory.unwrapped(
			result,
			target,
			typeof unwrapped === "object" ? unwrapped : undefined,
		);
	return std.directory.withRun(result, options.run);
}

/** Resolve paths once, relative to the live workspace or the caller's working directory. */
export async function arg(...args: tg.Args<Arg>): Promise<ResolvedArg> {
	const merged = await tg.Args.apply<Arg, tg.ValueOrMaybeMutationMap<Arg>, Arg>(
		{
			args,
			map: (arg) => arg,
			reduce: {
				dependencies: "merge",
				env: (a, b) => std.env.compose(a ?? null, b ?? null),
				features: "append",
				// Keep the hooks and mutations until the build supplies the phase bodies.
				phases: (a, b) => [a ?? [], b ?? []].flat(),
				sdk: std.sdk.mergeArg,
				subtreeEnv: (a, b) => std.env.compose(a ?? null, b ?? null),
				subtreeSdk: std.sdk.mergeArg,
				targets: "append",
			},
		},
	);
	tg.assert(
		merged.source,
		"provide a source directory or a live workspace path",
	);
	tg.assert(
		merged.targetDir !== "",
		"the target directory path cannot be empty",
	);
	const source =
		typeof merged.source === "string"
			? tg.path.join(tg.process.cwd, merged.source)
			: merged.source;
	const live = typeof source === "string";
	const targetDir =
		typeof merged.targetDir === "string"
			? tg.path.join(live ? source : tg.process.cwd, merged.targetDir)
			: merged.targetDir;
	const needsHost = live || !!targetDir;
	const sandbox = merged.sandbox ?? !needsHost;
	tg.assert(
		!sandbox || !needsHost,
		"a live source or a persistent target directory requires sandbox: false",
	);
	tg.assert(
		!targetDir ||
			!(merged.buildInTree || merged.keepTargetDir || merged.warmTargetDir),
		"a persistent target requires the original source",
	);
	tg.assert(
		sandbox || !(merged.unwrapped && merged.passthrough),
		"an unwrapped host build does not support passthrough",
	);
	// Reserve memory for Cargo even when the runner reduces the maximum under load.
	if (sandbox && merged.memory === undefined)
		merged.memory = { min: 1024 ** 3, max: 4 * 1024 ** 3 };
	if (merged.proxyMemory !== undefined && merged.proxyMemory !== null)
		merged.proxyMemory = tg.Sandbox.Resource.from(merged.proxyMemory);
	const host = merged.host ?? std.triple.host();
	return {
		...merged,
		build: merged.build ?? host,
		host,
		sandbox,
		source,
		...std.args.optional("targetDir", targetDir),
	};
}

async function buildEnv(options: ResolvedArg, host: string, target: string) {
	const managed = options.bootstrap
		? []
		: await managedTools(options, host, target);
	const tools = await std.env.compose(
		...managed,
		std.deps.env(options.deps, options, { utils: false }),
	);
	const settings = await proxy.buildEnv(options);
	if (options.parallelJobs !== undefined)
		settings.CARGO_BUILD_JOBS = String(options.parallelJobs);
	if (options.verbose) {
		settings.CARGO_TERM_VERBOSE = "true";
		settings.RUSTFLAGS = await tg.Mutation.suffix("-v", " ");
	}
	const env = await std.env.mergeArgObjects(tools, settings);
	if (!options.sandbox && env.TGRUSTC_TOOL_INPUTS) {
		await bindHostInputs(env, await std.env.defaultUtils());
	}
	return { tools, env };
}

async function managedTools(arg: ResolvedArg, host: string, target: string) {
	if (
		std.triple.os(host) === "linux" &&
		std.triple.os(target) === "darwin" &&
		!arg.unwrapped
	) {
		throw new Error("a macOS build on Linux requires unwrapped output");
	}
	const channel = arg.channel ?? (await projectChannel(arg.source));
	const sdk = await std.sdk.mergeArg(arg.subtreeSdk, arg.sdk);
	const rust = cargoEnvironment({
		...arg,
		host,
		target,
		...std.args.optional("channel", channel),
		...std.args.optional("sdk", sdk),
	});
	const cert = arg.network ? tg`${std.caCertificates()}/cacert.pem` : null;
	return [
		std.env.arg(rust),
		arg.pkgConfig === false ? null : tg.build(pkgconf, { host: arg.build }),
		cert ? { SSL_CERT_FILE: cert, CARGO_HTTP_CAINFO: cert } : null,
	] satisfies tg.Args<std.env.Arg>;
}

async function buildPhases(
	options: ResolvedArg,
	target: string | undefined,
	tools: std.env.EnvObject,
	snapshot?: Awaited<ReturnType<typeof warm.prepare>>,
) {
	const config = await vendor.prepare(options, tools);
	const { target: _, ...scriptOptions } = options;
	const script = buildScript({
		...scriptOptions,
		...std.args.optional("target", target),
		vendorConfig: config !== null,
	});
	const writableTests =
		options.sandbox && options.subcommand === "test" && options.passthrough;
	return {
		prepare: tg.Template.join(
			"\n",
			script.prepare,
			config,
			prepareSource(
				snapshot?.source ?? options.source,
				!!snapshot || (options.buildInTree ?? writableTests),
			),
			snapshot?.prepare ?? null,
			tg`cd "$TGRUSTC_SOURCE_DIR"/${quote(options.manifestSubdir ?? ".")}`,
			defaultTarget(options, typeof options.source === "string"),
		),
		build: script.build,
		install: tg.Template.join(
			"\n",
			script.install,
			options.captureStderr && !options.targetDir
				? tg`if [ -d "$CARGO_TARGET_DIR" ]; then
	find "$CARGO_TARGET_DIR" -type f -name stderr ${snapshot?.stderrFilter ?? ""}-exec cat {} + >> "${tg.output}/cargo-stderr.log"
fi`
				: null,
			snapshot?.install ?? null,
		),
	};
}

function prepareSource(source: tg.Directory | string, copy = false) {
	const path = typeof source === "string" ? quote(source) : source;
	if (!copy) return tg`export TGRUSTC_SOURCE_DIR=${path}`;
	return tg`mkdir "$work/source"
cp -R ${path}/. "$work/source"
chmod -R u+w "$work/source"
export TGRUSTC_SOURCE_DIR="$work/source"`;
}

export {
	test,
	testConfig,
	testDependencyOverrides,
	testDevelopmentOverrides,
	testDevelopmentWorkspace,
	testHostEnv,
	testInTreeOutsideImport,
	testInTreeSiblingFile,
	testNestedCargoOffline,
	testProjectChannel,
	testStaticLibrary,
	testTargetSelection,
	testUnproxiedWorkspace,
	testUnproxiedWorkspaceCross,
	testUnwrapped,
	testUnwrappedBuildScript,
	testUnwrappedCross,
	testUnwrappedCrossDarwin,
	testUnwrappedCrossDarwinProxy,
	testUnwrappedCrossProxy,
	testUnwrappedHost,
	testUnwrappedHostTargets,
	testUnwrappedProxy,
	testVendorDependencies,
	testWarmEnvironment,
	testWarmSearchPath,
	testWarmTargetDir,
	testWarmTargetSymlink,
} from "./cargo_test.tg.ts";
