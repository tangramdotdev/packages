import * as bootstrap from "../bootstrap.tg.ts";
import * as std from "../tangram.ts";
import * as sdk from "../sdk.tg.ts";
import {
	manifestDependencies,
	manifestValueDependencies,
	wrap,
} from "../wrap.tg.ts";
import * as injection from "../wrap/injection.tg.ts";
import * as workspace from "../wrap/workspace.tg.ts";
import * as gnu from "./gnu.tg.ts";
import * as llvmToolchain from "./llvm.tg.ts";

/** This module is responsible for proxying compiler toolchains. It provides a linker proxy which produces Tangram-wrapped executables and ensure libraries reference all their needed dependencies, and a compiler proxy which schedules Tangram builds for each invocation. */

export type Arg = {
	/** The target triple of the build machine. */
	build?: string | null;
	/** Should the compiler get proxied? Default: false. */
	compiler?: boolean;
	/** Should the ld proxy embed wrappers? Default: false.  */
	embedWrapper?: boolean;
	/** Should the linker get proxied? Default: true. */
	linker?: boolean;
	/** Optional linker to use. If omitted, the linker provided by the toolchain matching the requested arguments will be used. */
	linkerExe?: tg.File | tg.Symlink | tg.Template | null;
	/** The name that `-fuse-ld` selects the linker by, such as `mold`. A GCC toolchain then also provides the selected linker as `ld.<name>`, so that a build that selects the linker by name, such as with the rustflags in a user's Cargo configuration, uses the proxy. */
	linkerName?: string;
	/** The triple of the computer the toolchain being proxied produces binaries for. */
	host?: string | null;
	/** Should `install_name_tool` get proxied when both the build and host machines run macOS? Default: true. */
	installNameTool?: boolean;
	/** Should `strip` get proxied? Default: true.  */
	strip?: boolean;
	/** Optional strip command to use. If omitted, will use the strip located with the toolchain. */
	stripExe?: tg.File | tg.Symlink | tg.Template | null;
	/** The build toolchain to be proxied. */
	toolchain: tg.Directory;
};

/** Add a proxy to an env that provides a toolchain. */
export async function env(...args: tg.Args<Arg>): Promise<tg.Directory> {
	const arg = await tg.Args.apply<Arg, tg.ValueOrMaybeMutationMap<Arg>, Arg>({
		args,
		map: async (a) => a,
		reduce: { toolchain: "set" },
	});

	const host = arg.host ?? std.triple.host();
	const build = arg.build ?? host;
	const os = std.triple.os(host);

	const proxyCompiler = arg.compiler ?? false;
	const proxyLinker = arg.linker ?? true;
	const proxyStrip = arg.strip ?? true;
	const proxyInstallNameTool =
		(arg.installNameTool ?? true) &&
		os === "darwin" &&
		std.triple.os(build) === "darwin";
	const buildToolchainDir = arg.toolchain;
	const buildToolchain = await std.env.compose(buildToolchainDir);

	if (
		std.triple.os(build) === "linux" &&
		os === "darwin" &&
		(proxyCompiler || proxyLinker || proxyStrip)
	) {
		return tg.unimplemented(
			"Wrapping Mach-O outputs on a Linux build machine is not supported. Disable the compiler, linker, and strip proxies to produce unwrapped outputs.",
		);
	}

	const configureLinker = proxyLinker || arg.linkerExe != null;
	if (
		!proxyCompiler &&
		!configureLinker &&
		!proxyStrip &&
		!proxyInstallNameTool
	) {
		return buildToolchainDir;
	}

	const { cc, cxx, fortran, directory, flavor, ld, ldso, libDir, strip } =
		await std.sdk.toolchainComponents({
			env: buildToolchain,
			host: build,
			target: host,
		});

	const originalBinDir = tg.Directory.expect(
		await buildToolchainDir.get("bin"),
	);
	const replacements: Record<string, tg.Unresolved<tg.Artifact | null>> = {};

	if (configureLinker) {
		const isCross = build !== host;
		const prefix = isCross ? `${host}-` : ``;

		// Select the linker independently of whether its outputs are wrapped.
		const linker =
			arg.linkerExe ??
			(os === "linux" && flavor === "llvm"
				? await tg`${directory}/bin/ld.lld`
				: ld);
		const selected = proxyLinker
			? await ldProxy({
					buildToolchain: buildToolchainDir,
					build,
					...(arg?.embedWrapper !== undefined
						? { embedWrapper: arg.embedWrapper }
						: {}),
					linker,
					...(ldso !== undefined
						? { interpreter: ldso, interpreterLibraryPath: libDir }
						: {}),
					host,
				})
			: await tg.symlink(linker);

		// Route the compiler drivers through the selected linker.
		switch (flavor) {
			case "gnu": {
				const linkerDir = tg.directory({
					ld: selected,
					...(arg.linkerName !== undefined
						? { [`ld.${arg.linkerName}`]: tg.symlink("ld") }
						: {}),
				});
				const { ccArgs, cxxArgs, fortranArgs } = await gnu.gcc.wrapArgs({
					host: build,
					target: host,
					toolchainDir: directory,
				});
				// GCC searches -B directories in order. Put the selected linker before any inherited ones.
				const linkerArgs = tg.Mutation.prepend<tg.Template.Arg[]>([
					tg`-B${linkerDir}`,
				]);
				const wrapCompiler = (
					compiler: tg.Symlink,
					args: tg.Args<tg.Template.Arg>,
				) =>
					std.wrap(
						compiler,
						{ args, buildToolchain: buildToolchainDir, host: build },
						{ args: linkerArgs },
					);
				replacements[`${prefix}gcc`] = wrapCompiler(cc, ccArgs);
				replacements[`${prefix}g++`] = wrapCompiler(cxx, cxxArgs);
				if (fortran) {
					replacements[`${prefix}gfortran`] = wrapCompiler(
						fortran,
						fortranArgs,
					);
				}
				if (arg.linkerExe != null) {
					replacements[`${prefix}ld`] = selected;
				}
				replacements[`${prefix}cc`] = tg.symlink(`${prefix}gcc`);
				replacements[`${prefix}c++`] = tg.symlink(`${prefix}g++`);
				if (!isCross) {
					replacements[`${host}-cc`] = tg.symlink("gcc");
					replacements[`${host}-c++`] = tg.symlink("g++");
					replacements[`${host}-gcc`] = tg.symlink("gcc");
					replacements[`${host}-g++`] = tg.symlink("g++");
					if (fortran) {
						replacements[`${host}-gfortran`] = tg.symlink("gfortran");
					}
				}
				break;
			}
			case "llvm": {
				const { clangArgs, clangxxArgs, env } = await llvmToolchain.wrapArgs({
					host: build,
					target: host,
					toolchainDir: directory,
				});
				// A Clang configuration keeps link-only options out of compile-only diagnostics.
				const ldConfig =
					isCross || os === "linux"
						? await tg.directory({
								"clang.cfg": tg.file("--ld-path=<CFGDIR>/ld\n"),
								ld: selected,
							})
						: undefined;
				const wrapCompiler = async (
					compiler: tg.Symlink,
					args: tg.Args<tg.Template.Arg>,
				) => {
					// Only native macOS needs the raw compiler to avoid reentering the wrapper.
					const executable = ldConfig
						? compiler
						: tg.File.expect(await cc.resolve());
					return std.wrap(executable, {
						args: [
							...args,
							...(ldConfig !== undefined
								? [tg`--config=${ldConfig}/clang.cfg`]
								: []),
						],
						buildToolchain: buildToolchainDir,
						env,
						host: build,
						...(ldConfig ? { interpreter: null } : {}),
						// On Linux, do not wrap in place.
						merge: os === "darwin",
					});
				};
				replacements[`${prefix}clang`] = wrapCompiler(cc, clangArgs);
				replacements[`${prefix}clang++`] = wrapCompiler(cxx, clangxxArgs);
				replacements[`${prefix}cc`] = tg.symlink(`${prefix}clang`);
				replacements[`${prefix}c++`] = tg.symlink(`${prefix}clang++`);
				replacements[`${prefix}ld`] = selected;
			}
		}
	}

	if (proxyCompiler) {
		const ccProxyDir = await ccProxy({
			build,
			host,
		});
		const ccProxyBinDir = tg.Directory.expect(await ccProxyDir.get("bin"));
		for await (const [name, artifact] of ccProxyBinDir) {
			replacements[name] = artifact;
		}
	}

	if (proxyStrip) {
		const stripProxyArtifact = await stripProxy({
			build,
			buildToolchain,
			host,
			// LLVM selects the strip driver by the executable name.
			stripCommand: arg.stripExe ?? tg`${tg.directory({ strip })}/strip`,
			...(os === "darwin" ? { runtimeLibraryPath: tg`${directory}/lib` } : {}),
		});
		replacements.strip = stripProxyArtifact;
	}

	if (proxyInstallNameTool) {
		const installNameToolCommand = await std.env.tryWhich({
			env: buildToolchain,
			name: "install_name_tool",
		});
		if (installNameToolCommand !== undefined) {
			replacements.install_name_tool = await installNameToolProxy({
				build,
				buildToolchain,
				host,
				installNameToolCommand,
				runtimeLibraryPath: tg`${directory}/lib`,
			});
		}
	}

	// Build a thin bin directory overlay.
	const thinBinEntries: Record<string, tg.Unresolved<tg.Artifact | null>> = {
		...replacements,
	};
	const originalBinEntries = await originalBinDir.entries;
	for (const [name, entry] of Object.entries(originalBinEntries)) {
		if (name in thinBinEntries) continue;
		if (entry instanceof tg.Symlink) {
			thinBinEntries[name] = entry;
		} else {
			thinBinEntries[name] = tg.symlink(tg`${buildToolchainDir}/bin/${name}`);
		}
	}
	const binDir = await tg.directory(thinBinEntries);

	// Compose the result.
	const overlayEntries: Record<string, tg.Unresolved<tg.Artifact>> = {
		bin: binDir,
	};
	const toolchainEntries = await buildToolchainDir.entries;
	for (const name of Object.keys(toolchainEntries)) {
		if (name !== "bin") {
			overlayEntries[name] = tg.symlink(tg`${buildToolchainDir}/${name}`);
		}
	}
	return tg.directory(overlayEntries);
}

export default env;

type CcProxyArg = {
	build?: string;
	host?: string;
};

async function ccProxy(arg: CcProxyArg) {
	const host = arg.host ?? std.triple.host();
	const build = arg.build ?? host;
	const tgcc = workspace.ccProxy({
		build,
		host,
	});

	const isCross = build !== host;
	const prefix = isCross ? `${host}-` : ``;

	return tg.directory({
		[`bin/${prefix}cc`]: tgcc,
		[`bin/${prefix}gcc`]: tgcc,
		[`bin/${prefix}c++`]: tgcc,
		[`bin/${prefix}g++`]: tgcc,
	});
}

type LdProxyArg = {
	buildToolchain: tg.Directory;
	build?: string;
	embedWrapper?: boolean;
	interpreter?: tg.File;
	interpreterArgs?: Array<tg.Template.Arg>;
	interpreterLibraryPath?: tg.Directory;
	linker: tg.File | tg.Symlink | tg.Template;
	mandatoryLibraryPaths?: Array<tg.Directory>;
	host?: string;
};

async function ldProxy(arg: LdProxyArg) {
	// Prepare the Tangram tools.
	const host = arg.host ?? std.triple.host();
	const build = arg.build ?? host;
	const buildToolchain = arg.buildToolchain;
	const embedWrapper =
		std.triple.os(build) === "linux" ? (arg.embedWrapper ?? true) : false;

	// Get the embedded wrapper artifacts.
	const wrapperExe = await workspace.wrapper({ host, build });
	let objcopy = undefined;

	// Find objcopy. Resolve symlinks to get the actual file.
	const binDir = await buildToolchain.get("bin").then(tg.Directory.expect);
	for (let [name, artifact] of Object.entries(await binDir.entries)) {
		if (name.endsWith("objcopy")) {
			// If it's a symlink, resolve it to get the actual file.
			if (artifact instanceof tg.Symlink) {
				const resolved = await binDir.get(name);
				if (resolved instanceof tg.File) {
					objcopy = resolved;
				}
			} else if (artifact instanceof tg.File) {
				objcopy = artifact;
			}
		}
	}

	// The linker proxy is built for the build machine.
	const buildLinkerProxy = await workspace.ldProxy({
		build,
		host: build,
	});

	// The injection library is built for the host machine.
	const hostInjectionLibrary = await tg
		.build(injection.injection, {
			buildToolchain,
			build,
			host,
		})
		.named("injection");

	// Only Mach-O outputs get codesigned. The binary runs on the build machine.
	const codesign =
		std.triple.os(host) === "darwin"
			? await workspace.rcodesign(build)
			: undefined;
	if (codesign !== undefined) {
		await codesign.store();
	}

	// Quote each argument while retaining artifact components in the environment template.
	const interpreterArgs = arg.interpreterArgs
		? await interpreterArgsTemplate(arg.interpreterArgs)
		: undefined;

	// Find the gconv modules in a glibc library directory.
	const gconv = await arg.interpreterLibraryPath?.tryGet("gconv");

	// These paths are used to construct the output of a link.
	const runtime = {
		...(gconv instanceof tg.Directory
			? { TANGRAM_LINKER_GCONV_PATH: tg.Mutation.setIfUnset(gconv) }
			: {}),
		TANGRAM_LINKER_INJECTION_PATH: tg.Mutation.set(hostInjectionLibrary),
		...(interpreterArgs
			? {
					TANGRAM_LINKER_INTERPRETER_ARGS:
						tg.Mutation.setIfUnset(interpreterArgs),
				}
			: {}),
		...(arg.interpreterLibraryPath
			? {
					TANGRAM_LINKER_INTERPRETER_LIBRARY_PATH: tg.Mutation.setIfUnset(
						arg.interpreterLibraryPath,
					),
				}
			: {}),
		TANGRAM_LINKER_INTERPRETER_PATH: tg.Mutation.setIfUnset<tg.File | "none">(
			arg.interpreter ?? "none",
		),
	};
	const env = {
		...runtime,
		TANGRAM_LINKER_COMMAND_PATH: tg.Mutation.setIfUnset<
			tg.File | tg.Symlink | tg.Template
		>(arg.linker),
		// Pass artifacts, not IDs, so that they are recorded as dependencies.
		TANGRAM_CODESIGN_PATH: codesign
			? tg.Mutation.set(codesign)
			: (tg.Mutation.unset() as tg.Mutation<tg.File>),
		TANGRAM_WRAPPER_EXE_PATH: tg.Mutation.set(wrapperExe),
		TANGRAM_OBJCOPY_PATH: objcopy
			? tg.Mutation.set(objcopy)
			: (tg.Mutation.unset() as tg.Mutation<tg.File>),
		TANGRAM_LINKER_EMBED_WRAPPER: tg.Mutation.setIfUnset(
			embedWrapper ? "true" : "false",
		),
	};

	// The wrapper renders paths before tgld starts. Keep the actual runtime
	// inputs on the native executable so it can select them even on the host.
	// Bootstrap toolchains expose the original library directory by symlink.
	const lib = (await buildToolchain.entries).lib;
	const libraryRoot =
		lib instanceof tg.Symlink ? await lib.artifact : undefined;
	const inputs = tg.Value.objects(await tg.resolve(runtime));
	inputs.push(libraryRoot ?? buildToolchain);
	const dependencies = Object.fromEntries(
		inputs.map((object) => [object.id, object]),
	);
	const executable = tg.file(buildLinkerProxy, {
		dependencies,
		executable: true,
	});
	return await std.wrap(executable, {
		buildToolchain,
		env,
		build,
		host: build,
	});
}

async function interpreterArgsTemplate(args: Array<tg.Template.Arg>) {
	return tg.Template.join(
		" ",
		...args.map(async (arg) => {
			const template = await tg.template(arg);
			return tg.template(
				"'",
				...template.components.map((component) =>
					typeof component === "string"
						? component.replaceAll("'", "'\\''")
						: component,
				),
				"'",
			);
		}),
	);
}

type StripProxyArg = {
	build?: string;
	buildToolchain: std.env.Arg;
	host?: string;
	stripCommand: tg.File | tg.Symlink | tg.Template;
	runtimeLibraryPath?: tg.Directory | tg.Template;
};

export async function stripProxy(arg: tg.Unresolved<StripProxyArg>) {
	const { stripCommand, ...rest } = await tg.resolve(arg);
	return await toolProxy("TANGRAM_STRIP", workspace.stripProxy, {
		...rest,
		command: stripCommand,
	});
}

type InstallNameToolProxyArg = {
	build?: string;
	buildToolchain: std.env.Arg;
	host?: string;
	installNameToolCommand: tg.File | tg.Symlink | tg.Template;
	runtimeLibraryPath?: tg.Directory | tg.Template;
};

/** Proxy `install_name_tool` so that editing a wrapper edits its executable, and editing a file keeps its dependencies. */
async function installNameToolProxy(
	arg: tg.Unresolved<InstallNameToolProxyArg>,
) {
	const { installNameToolCommand, ...rest } = await tg.resolve(arg);
	return await toolProxy(
		"TANGRAM_INSTALL_NAME_TOOL",
		workspace.installNameToolProxy,
		{ ...rest, command: installNameToolCommand },
	);
}

type ToolProxyArg = {
	build?: string;
	buildToolchain: std.env.Arg;
	command: tg.File | tg.Symlink | tg.Template;
	host?: string;
	runtimeLibraryPath?: tg.Directory | tg.Template;
};

/** Wrap a proxy that rewrites wrappers and files with a tool, configuring it through environment variables that start with the prefix. */
async function toolProxy(
	prefix: string,
	proxy: (arg: tg.Unresolved<workspace.Arg>) => Promise<tg.File>,
	arg: ToolProxyArg,
) {
	const {
		build: build_,
		buildToolchain,
		command,
		host: host_,
		runtimeLibraryPath,
	} = arg;

	const host = host_ ?? std.triple.host();
	const build = build_ ?? host;

	// Use default wrapper when no custom build or host is provided.
	const hostWrapper =
		build_ === undefined && host_ === undefined
			? await tg.build(std.buildDefaultWrapper).named("default wrapper")
			: await workspace.wrapper({
					build,
					host,
				});
	await hostWrapper.store();

	// The proxy runs on the build machine.
	const proxyExe = await proxy({
		build,
		host: build,
	});

	// Only Mach-O outputs get codesigned. The binary runs on the build machine.
	const codesign =
		std.triple.os(host) === "darwin"
			? await workspace.rcodesign(build)
			: undefined;
	if (codesign !== undefined) {
		await codesign.store();
	}

	const envs: tg.Args<std.env.Arg> = [
		{
			[`${prefix}_COMMAND_PATH`]: tg.Mutation.setIfUnset<
				tg.File | tg.Symlink | tg.Template
			>(command),
			TANGRAM_WRAPPER_EXE_PATH: tg.Mutation.setIfUnset(hostWrapper),
			...(codesign !== undefined
				? { TANGRAM_CODESIGN_PATH: tg.Mutation.setIfUnset(codesign) }
				: {}),
		},
	];
	if (runtimeLibraryPath !== undefined) {
		envs.push({
			[`${prefix}_RUNTIME_LIBRARY_PATH`]: runtimeLibraryPath,
		});
	}

	return await std.wrap(proxyExe, {
		buildToolchain,
		env: std.env.compose(...envs),
	});
}

const ldProxyArtifactEnvVars = (host: string) => [
	...(std.triple.os(host) === "darwin" ? ["TANGRAM_CODESIGN_PATH"] : []),
	"TANGRAM_WRAPPER_EXE_PATH",
	"TANGRAM_LINKER_INJECTION_PATH",
];

/** Get the value the manifest env sets for a name. */
const manifestEnvValue = (
	manifest: wrap.Manifest,
	name: string,
): wrap.Manifest.Value | undefined => {
	const env = manifest.env;
	if (
		env === undefined ||
		(env.kind !== "set" && env.kind !== "set_if_unset" && env.kind !== "merge")
	) {
		return undefined;
	}
	const map = env.value;
	if (
		map === null ||
		typeof map !== "object" ||
		map instanceof Array ||
		map.kind !== "map"
	) {
		return undefined;
	}
	return map.value[name];
};

export async function testLdProxyDependencies() {
	const host = bootstrap.toolchainTriple(std.triple.host());
	const buildToolchain = await bootstrap.sdk();
	const { ld } = await std.sdk.toolchainComponents({
		env: await std.env.compose(buildToolchain),
		host,
		target: host,
	});
	const proxy = await ldProxy({ buildToolchain, linker: ld, host });

	const manifest = await wrap.Manifest.read(proxy);
	tg.assert(
		manifest !== undefined,
		"the linker proxy should be a Tangram wrapper with an embedded manifest",
	);

	// Each env var must carry an artifact, not a bare id string.
	const referents = new Set<tg.Object.Id>();
	for (const name of ldProxyArtifactEnvVars(host)) {
		const value = manifestEnvValue(manifest, name);
		tg.assert(value !== undefined, `the linker proxy env should set ${name}`);
		const artifacts = [];
		for await (const artifact of manifestValueDependencies(value)) {
			await artifact.store();
			artifacts.push(artifact.id);
		}
		tg.assert(
			artifacts.length > 0,
			`${name} does not reference an artifact, so it records no dependency: ${JSON.stringify(value)}`,
		);
		for (const id of artifacts) {
			referents.add(id);
		}
	}
	console.log("linker proxy env referents", [...referents]);

	// Every referent must be recorded as a dependency of the proxy.
	const recorded = new Set<tg.Object.Id>();
	for (const dependency of await proxy.dependencyObjects) {
		await dependency.store();
		recorded.add(dependency.id);
	}
	const missing = [...referents].filter((id) => !recorded.has(id));
	tg.assert(
		missing.length === 0,
		`the linker proxy env references artifacts that are not recorded as dependencies: ${missing.join(", ")}`,
	);
	return true;
}

/** A path in an interpreter argument must select a real input of this link. */
export async function testLinkerPathInputs() {
	if (std.triple.os(std.triple.host()) !== "linux") return;
	const sdk = await bootstrap.sdk();
	const input = await tg.directory({ value: tg.file("linker path input") });
	await input.store();
	const source = await tg.file`int main(void) { return 0; }`;
	const output = await std
		.build(std.shBootstrap`cc -xc ${source} -o ${tg.output}`)
		.env(sdk, { TANGRAM_LINKER_INTERPRETER_ARGS: tg`${input}/value` })
		.then(tg.File.expect);
	tg.assert(
		(await output.dependencyObjects).some((object) => object.id === input.id),
	);

	// The same stored directory mentioned only in text must fail before checkout.
	const error = await std
		.build(std.shBootstrap`
			if cc -xc ${source} -o program 2> ${tg.output}; then exit 1; fi
			test ! -e program
		`)
		.env(sdk, {
			TANGRAM_LINKER_INTERPRETER_ARGS: `/opt/tangram/store/${input.id}/value`,
		})
		.then(tg.File.expect);
	tg.assert((await error.text).includes("linker path is not an input"));

	// Follow a library symlink through its supplied parent directory.
	const library = await makeShared({
		sdk,
		libName: "libvalue",
		source: await tg.file`int value(void) { return 42; }`,
	});
	const parent = await tg.directory({ alias: tg.symlink(tg`${library}/lib`) });
	const program = await std
		.build(std.shBootstrap`
			echo 'int value(void); int main(void) { return value() != 42; }' > main.c
			cc main.c -L${parent}/alias -lvalue -o ${tg.output}
		`)
		.env(sdk)
		.then(tg.File.expect);
	await std.build(std.shBootstrap`${program} && touch ${tg.output}`);

	// Like rustc's sysroot, a compiler can add a search path from its own
	// dependencies even when the executable needs nothing from that directory.
	const driver = await std.wrap(
		std.wrap.defaultShell({ buildToolchain: sdk, includeUtils: false }),
		{
			buildToolchain: sdk,
			args: ["-c", tg`exec cc "$@" -L${library}/lib`, "cc"],
		},
	);
	const unused = await std
		.build(std.shBootstrap`${driver} -xc ${source} -o ${tg.output}`)
		.env(sdk)
		.then(tg.File.expect);
	tg.assert(
		!(await unused.dependencyObjects).some(
			(object) => object.id === library.id,
		),
	);
	const required = await std
		.build(std.shBootstrap`
			echo 'int value(void); int main(void) { return value(); }' > main.c
			if ${driver} main.c -lvalue -o used 2> ${tg.output}; then exit 1; fi
			test ! -e used
			# A library earlier in the search path takes precedence.
			echo 'int value(void) { return 0; }' > value.c
			cc -shared -fPIC value.c -o libvalue.so
			${driver} main.c -L. -lvalue -o app
			./app
		`)
		.env(sdk)
		.then(tg.File.expect);
	tg.assert((await required.text).includes("linker path is not an input"));
	return true;
}

/** Interpreter argument quoting must preserve shell words and artifact references. */
export async function testLdProxyInterpreterArgs() {
	const content = "read through a quoted path\n";
	const directory = await tg.directory({
		"lib with spaces": tg.directory({ "quote'file": tg.file(content) }),
	});
	const literal = "a'b\"c\\d\n$HOME;$(false)";
	const args = await interpreterArgsTemplate([
		"--library-path",
		await tg`${directory}/lib with spaces`,
		"",
		literal,
		await tg`${directory}/lib with spaces/quote'file`,
	]);
	const output = await std
		.build(std.shBootstrap`
			eval "set -- $TANGRAM_LINKER_INTERPRETER_ARGS"
			test "$#" -eq 5
			test "$1" = --library-path
			test -d "$2"
			test -z "$3"
			printf '%s\\n' "$4" > ${tg.output}
			cat "$5" >> ${tg.output}
		`)
		.env(await bootstrap.utils(), { TANGRAM_LINKER_INTERPRETER_ARGS: args })
		.then(tg.File.expect);
	tg.assert((await output.text) === `${literal}\n${content}`);
	return true;
}

/** Each wrapper/proxy consumes only its own controls and preserves all other arguments. */
export async function testProxyArguments() {
	const buildToolchain = await bootstrap.sdk();
	const source = await tg.file`
		#include <stdio.h>
		#include <stdlib.h>
		#include <string.h>
		int main(int argc, char **argv) {
			const char *env = getenv("FLAG_TEST_ENV");
			printf("%s%c", env ? env : "unset", 0);
			for (int i = 1; i < argc; i++) {
				fwrite(argv[i], 1, strlen(argv[i]) + 1, stdout);
			}
			return 0;
		}
	`;
	const recorder = await std
		.build(std.shBootstrap`cc -xc ${source} -o ${tg.output}`)
		.env(buildToolchain, { TANGRAM_LINKER_PASSTHROUGH: true })
		.then(tg.File.expect);
	const wrapper = await std.wrap(recorder, {
		buildToolchain,
		args: ["manifest argument"],
	});
	// The proxies exec their command directly, so it must run without a wrapper
	// or a system musl loader. Keep the dynamic recorder for the wrapper checks.
	const commandRecorder =
		std.triple.os(std.triple.host()) === "linux"
			? await std
					.build(std.shBootstrap`cc -static -xc ${source} -o ${tg.output}`)
					.env(buildToolchain, { TANGRAM_LINKER_PASSTHROUGH: true })
					.then(tg.File.expect)
			: recorder;
	const linker = await std.wrap(await workspace.ldProxy({}), {
		buildToolchain,
		env: {
			TANGRAM_LINKER_COMMAND_PATH: commandRecorder,
			TANGRAM_LINKER_PASSTHROUGH: tg.Mutation.unset(),
		},
	});
	const strip = await std.wrap(await workspace.stripProxy({}), {
		buildToolchain,
		env: {
			TANGRAM_STRIP_COMMAND_PATH: commandRecorder,
			TANGRAM_STRIP_PASSTHROUGH: tg.Mutation.unset(),
		},
	});
	const installNameTool = await std.wrap(
		await workspace.installNameToolProxy({}),
		{
			buildToolchain,
			env: {
				TANGRAM_INSTALL_NAME_TOOL_COMMAND_PATH: commandRecorder,
				TANGRAM_INSTALL_NAME_TOOL_PASSTHROUGH: tg.Mutation.unset(),
			},
		},
	);
	const check = async (
		executable: tg.File,
		args: string[],
		expected: string[],
		expectedEnv = "inherited",
	) => {
		const output = await std
			.build(
				std.shBootstrap`${executable} ${await interpreterArgsTemplate(args)} > ${tg.output}`,
			)
			.env({ FLAG_TEST_ENV: "inherited" })
			.then(tg.File.expect);
		const text = await output.text;
		tg.assert(
			text === [expectedEnv, ...expected, ""].join("\0"),
			`unexpected forwarded arguments: ${JSON.stringify(text)}`,
		);
	};

	const unknown = [
		"--tangram-unknown",
		"value with spaces",
		"",
		"--tg-unknown=value",
		"--tg-passthrough",
		"--tg-passthrough-extra",
		"--tangram-linker-passthrough-extra",
		"--tangram-strip-passthrough-extra=false",
		"--tg-disallow-missing-extra",
		"--tg-embed-wrapper=false",
		"--tg-wrapper-print-manifest-extra",
		"--tangram-suppress-args=false",
		"--tg-wrapper-suppress-env-extra",
		"--tangram-wrapper-arg-value-extra=[]",
		"--tangram-wrapper-env-value-extra=opaque",
		"--tangram-unknown",
		"repeated",
	];
	await check(wrapper, [], ["manifest argument"]);
	await check(wrapper, ["hello"], ["manifest argument", "hello"]);
	await check(wrapper, unknown, ["manifest argument", ...unknown]);
	await check(
		wrapper,
		["--tg-wrapper-suppress-args", ...unknown],
		["manifest argument"],
	);
	await check(
		wrapper,
		["--tg-wrapper-suppress-env", ...unknown],
		["manifest argument", ...unknown],
		"unset",
	);

	const wrapperFlags = [
		"--tg-wrapper-suppress-args",
		"--tg-wrapper-suppress-env",
		"--tg-wrapper-print-manifest",
	];
	const linkerFlags = [
		"--tg-linker-passthrough",
		"--tg-linker-disallow-missing-libraries",
		"--tg-linker-embed-wrapper",
		"--tg-linker-library-search-depth=1",
		"--tg-linker-library-path-strategy=none",
		"--tg-linker-wrapper-args=[]",
		'--tg-linker-wrapper-env=tg.mutation({"kind":"set","value":{}})',
		"--tangram-linker-wrapper-args=[]",
		'--tangram-linker-wrapper-env=tg.mutation({"kind":"unset"})',
	];
	const stripFlags = ["--tangram-strip-passthrough"];
	const installNameToolFlags = ["--tangram-install-name-tool-passthrough"];
	await check(
		wrapper,
		[...linkerFlags, ...stripFlags, ...installNameToolFlags],
		[
			"manifest argument",
			...linkerFlags,
			...stripFlags,
			...installNameToolFlags,
		],
	);
	await check(
		linker,
		[
			...linkerFlags,
			...unknown,
			...stripFlags,
			...installNameToolFlags,
			"-L",
			"library path",
		],
		[...unknown, ...stripFlags, ...installNameToolFlags, "-L", "library path"],
	);
	await check(
		strip,
		[...stripFlags, ...unknown, ...linkerFlags, ...installNameToolFlags],
		[...unknown, ...linkerFlags, ...installNameToolFlags],
	);
	await check(
		installNameTool,
		[...installNameToolFlags, ...unknown, ...linkerFlags, ...stripFlags],
		[...unknown, ...linkerFlags, ...stripFlags],
	);
	const afterDelimiter = [
		"--",
		...wrapperFlags,
		...linkerFlags,
		...stripFlags,
		"--",
		"",
	];
	await check(wrapper, afterDelimiter, [
		"manifest argument",
		...afterDelimiter,
	]);
	await check(linker, afterDelimiter, afterDelimiter);
	await check(strip, [...stripFlags, ...afterDelimiter], afterDelimiter);

	// Passthrough must skip output processing, even when the output is not a binary.
	const passthrough = await std
		.build(std.shBootstrap`
			printf invalid > a.out
			${linker} --tangram-linker-passthrough > ${tg.output}
			if ${linker} --tangram-linker-passthrough-extra > /dev/null 2>&1; then exit 1; fi
		`)
		.then(tg.File.expect);
	tg.assert((await passthrough.text) === "unset\0");

	// After --, a filename matching strip's control must still be processed.
	const stripOperand = await std
		.build(std.shBootstrap`
			cp ${recorder} ./--tangram-strip-passthrough
			${strip} -- --tangram-strip-passthrough > ${tg.output}
		`)
		.env(buildToolchain)
		.then(tg.File.expect);
	tg.assert(
		(await stripOperand.text) === "unset\0--\0--tangram-strip-passthrough\0",
	);

	// Verify the wrapper's diagnostic control, and errors for missing linker values.
	const manifest = await std
		.build(
			std.shBootstrap`${wrapper} --tg-wrapper-print-manifest > ${tg.output}`,
		)
		.then(tg.File.expect);
	tg.assert(tg.encoding.json.decode(await manifest.text) !== undefined);
	for (const flag of ["--tg-linker-wrapper-args", "--tg-linker-wrapper-env"]) {
		const output = await std
			.build(std.shBootstrap`
				if ${linker} ${flag} > /dev/null 2> ${tg.output}; then exit 1; fi
			`)
			.then(tg.File.expect);
		tg.assert((await output.text).includes("an attached value (=VALUE)"));
	}
	await check(
		strip,
		["--tg-strip-passthrough=false", "--tangram-strip-passthrough", ...unknown],
		unknown,
	);
	for (const component of ["linker", "strip", "install-name-tool"]) {
		const executable =
			component === "linker"
				? linker
				: component === "strip"
					? strip
					: installNameTool;
		const error = await std
			.build(std.shBootstrap`
			if ${executable} ${await interpreterArgsTemplate([`--tg-${component}-passthrough= true`, `--tangram-${component}-passthrough=false`])} > /dev/null 2> ${tg.output}; then exit 1; fi
		`)
			.then(tg.File.expect);
		tg.assert((await error.text).includes("expected a boolean"));
	}

	return true;
}

/** Inline linker payloads retain their values, authorization, and executable behavior. */
export async function testLinkerControls() {
	const toolchain = await bootstrap.sdk();
	const source = await tg.file`
		#include <stdio.h>
		#include <stdlib.h>
		#include <string.h>
		int main(int argc, char **argv) {
			const char *example = getenv("EXAMPLE"), *inherited = getenv("INHERITED");
			printf("%s%c%s%c", example ? example : "unset", 0, inherited ? inherited : "unset", 0);
			for (int i = 1; i < argc; i++) fwrite(argv[i], 1, strlen(argv[i]) + 1, stdout);
			if (argc > 2) {
				const char *artifact = getenv("ARTIFACT");
				if (!artifact || strcmp(artifact, argv[2])) return 1;
				FILE *file = fopen(argv[2], "r");
				if (!file) return 1;
				int ch;
				while ((ch = fgetc(file)) != EOF) putchar(ch);
				fclose(file);
			}
		}
	`;
	const directory = await tg.directory({ value: tg.file("artifact contents") });
	await directory.store();
	const argument = await tg.template("hello, world=1");
	const artifactArgument = await tg`${directory}/value`;
	const argsPayload = tg.Value.stringify([argument, artifactArgument]);
	const envPayload = tg.Value.stringify(
		await tg.Mutation.set({
			EXAMPLE: "hello, world=1",
			ARTIFACT: artifactArgument,
		}),
	);
	const proxy = await workspace.ccProxy({});
	const proxyEnv = {
		TGCC_ENABLE: "1",
		TGCC_COMPILER: await tg`${toolchain}/bin/cc`,
	};
	const build = async (
		cli: string[],
		environment: Record<string, string> = {},
		proxied = false,
	) => {
		const flags = await interpreterArgsTemplate(
			cli.flatMap((flag) => ["-Xlinker", flag]),
		);
		// Only the outer command receives the directory through its shell template.
		return std
			.build(std.shBootstrap`
			test -f ${directory}/value
			${proxied ? proxy : "cc"} -xc ${source} -o ${tg.output} ${flags}
		`)
			.env(toolchain, environment, proxied ? proxyEnv : {})
			.then(tg.File.expect);
	};
	const cli = [
		`--tg-linker-wrapper-args=${argsPayload}`,
		`--tg-linker-wrapper-env=${envPayload}`,
	];
	const environment = {
		TANGRAM_LINKER_WRAPPER_ARGS: argsPayload,
		TANGRAM_LINKER_WRAPPER_ENV: envPayload,
	};
	for (const executable of [
		await build(cli),
		await build([], environment),
		await build(cli, {}, true),
		await build([], environment, true),
	]) {
		tg.assert(
			(await executable.dependencyObjects).filter((o) => o.id === directory.id)
				.length === 1,
		);
		const output = await std
			.build(std.shBootstrap`INHERITED=kept ${executable} > ${tg.output}`)
			.then(tg.File.expect);
		const words = (await output.text).split("\0");
		tg.assert(
			words[0] === "hello, world=1" &&
				words[1] === "kept" &&
				words[2] === "hello, world=1",
		);
		tg.assert(
			words[3]?.endsWith(`/${directory.id}/value`) &&
				words[4] === "artifact contents",
		);
	}
	// An inline directory branch can refer to a directory supplied by the command.
	const nested = `tg.directory({"children":[{"directory":${directory.id},"count":1,"last":"value"}]})`;
	const mixed = await build([], {
		TANGRAM_LINKER_WRAPPER_ARGS: argsPayload.replace(directory.id, nested),
		TANGRAM_LINKER_WRAPPER_ENV: envPayload.replace(directory.id, nested),
	});
	await std.assert.stdoutIncludes(mixed, "\0artifact contents");

	// A stored directory mentioned only in the serialized text is unavailable.
	for (const proxied of [false, true]) {
		const error = await std
			.build(std.shBootstrap`
			if ${proxied ? proxy : "cc"} -xc ${source} -o out 2> ${tg.output}; then exit 1; fi
			test ! -e out
		`)
			.env(toolchain, environment, proxied ? proxyEnv : {})
			.then(tg.File.expect);
		tg.assert(
			(await error.text).includes(
				"linker wrapper reference is not a command input",
			),
		);
	}
	for (const mutation of [
		'tg.mutation({"kind":"set","value":{}})',
		'tg.mutation({"kind":"unset"})',
	]) {
		const executable = await build(
			[
				"--tg-linker-wrapper-args=[]",
				`--tangram-linker-wrapper-env=${mutation}`,
			],
			{
				TANGRAM_LINKER_WRAPPER_ARGS: argsPayload,
				TANGRAM_LINKER_WRAPPER_ENV: envPayload,
			},
		);
		const manifest = await wrap.Manifest.read(executable);
		tg.assert(manifest?.args?.length === 0);
		const output = await std
			.build(std.shBootstrap`INHERITED=kept ${executable} > ${tg.output}`)
			.then(tg.File.expect);
		tg.assert(
			(await output.text) ===
				(mutation.includes('"unset"') ? "unset\0unset\0" : "unset\0kept\0"),
		);
	}
	const raw = await std.wrap(await workspace.ldProxy({}), {
		buildToolchain: toolchain,
	});
	for (const control of [
		'--tg-linker-wrapper-args=["SECRET_MARKER"]',
		"--tg-linker-wrapper-args=[] SECRET_MARKER",
		'--tg-linker-wrapper-env=tg.mutation({"kind":"SECRET_MARKER"})',
		'--tg-linker-wrapper-env=tg.mutation({"kind":"set","value":{"SECRET_MARKER":{}}})',
	]) {
		const error = await std
			.build(std.shBootstrap`
			if TANGRAM_LINKER_COMMAND_PATH=/nonexistent ${raw} ${await interpreterArgsTemplate([control, "--tg-linker-wrapper-args=[]"])} > /dev/null 2> ${tg.output}; then exit 1; fi
		`)
			.then(tg.File.expect);
		const text = await error.text;
		tg.assert(
			text.includes("invalid control") &&
				!text.includes("SECRET_MARKER") &&
				!text.includes("failed to run"),
		);
	}
	return true;
}

/** SDK defaults yield to incoming environment and then invocation-local linker controls. */
export async function testSdkControlPrecedence() {
	const host = bootstrap.toolchainTriple();
	const rawToolchain = await bootstrap.sdk.env(host);
	const source = await tg.file`#include <stdio.h>
int main(void) { puts("SDK controls"); }`;
	const linux = std.triple.os(std.triple.host()) === "linux";
	for (const defaultValue of [false, true]) {
		// Build each SDK independently, as the bootstrap SDK does.
		const toolchain = await tg
			.build(env, { toolchain: rawToolchain, host, embedWrapper: defaultValue })
			.named(`SDK embedding default ${defaultValue}`);
		for (const [environment, cli, expected] of [
			[undefined, undefined, linux && defaultValue],
			["false", undefined, false],
			["true", undefined, true],
			["true", "false", false],
			["false", "true", true],
		] as const) {
			// Mach-O embedding does not install the runtime wrapper, so test enabled controls with passthrough on macOS.
			const passthrough = !linux && expected;
			const result = await std
				.build(std.shBootstrap`
				mkdir -p ${tg.output}
				TANGRAM_LINKER_TRACING=tgld=debug ${environment === undefined ? "" : `TANGRAM_LINKER_EMBED_WRAPPER=${environment}`} cc -xc ${source} -o ${tg.output}/program ${cli === undefined ? "" : `-Wl,--tg-linker-embed-wrapper=${cli}`} ${passthrough ? "-Wl,--tg-linker-passthrough" : ""} 2> ${tg.output}/log
			`)
				.env(toolchain)
				.then(tg.Directory.expect);
			const log = await result
				.get("log")
				.then(tg.File.expect)
				.then((file) => file.text);
			const context = `SDK default ${defaultValue}, environment ${environment}, CLI ${cli}`;
			tg.assert(
				log
					.split("\n")
					.some(
						(line) =>
							line.includes("parsed the controls") &&
							line.includes(`embed=${expected}`),
					),
				`expected embedding ${expected} for ${context}`,
			);
			const output = await result.get("program").then(tg.File.expect);
			const manifest = await wrap.Manifest.read(output);
			tg.assert(
				passthrough
					? manifest === undefined
					: manifest !== undefined &&
							(manifest.executable.kind === "address") === expected,
				`unexpected manifest for ${context}: ${manifest?.executable.kind}`,
			);
			await std.assert.stdoutIncludes(output, "SDK controls");
		}
	}
	return true;
}

/** Local source and include paths must remain available inside the compiler sandbox. */
export async function testCompilerLocalPaths() {
	const toolchain = await bootstrap.sdk();
	const proxy = await workspace.ccProxy({});
	const source = await tg.file`#include <answer.h>
int main(void) { return ANSWER != 42; }
`;
	const output = await std
		.build(std.shBootstrap`
			mkdir -p "source with spaces" "z includes" "a includes"
			cp ${source} "source with spaces/main.c"
			ln -s main.c "source with spaces/alias.c"
			printf '#define ANSWER 42\\n' > "z includes/answer.h"
			printf '#define ANSWER 0\\n' > "a includes/answer.h"
			${proxy} -I"./z includes" -I"./a includes" -I"./z includes" "./source with spaces/alias.c" -o ${tg.output}
			test ! ${tg.output} -ot "source with spaces/main.c"
			${tg.output}
		`)
		.env(toolchain, {
			TGCC_ENABLE: "1",
			TGCC_COMPILER: await tg`${toolchain}/bin/cc`,
			TANGRAM_LINKER_WRAPPER_ARGS: tg.Value.stringify([
				await tg.template("transported through tgcc"),
			]),
		})
		.then(tg.File.expect);
	const manifest = await wrap.Manifest.read(output);
	tg.assert(
		manifest !== undefined,
		"expected the compiler to produce a wrapper",
	);
	tg.assert(
		manifest.args?.[0]?.components[0]?.value === "transported through tgcc",
	);
	const dependencies = new Set(
		(await output.dependencyObjects).map((object) => object.id),
	);
	for (const dependency of manifestDependencies(manifest)) {
		tg.assert(
			dependencies.has(dependency.id),
			`the compiler output is missing the dependency ${dependency.id}`,
		);
	}
	await std.assert.stdoutIncludes(output, "");
	return true;
}

/** This test ensures the proxy produces a correct wrapper for a basic case with no transitive dynamic dependencies. */
export async function testBasic(target?: string) {
	const buildToolchain = target ? std.sdk({ target }) : await bootstrap.sdk();
	const helloSource = await tg.file`
		#include <stdio.h>
		int main() {
			printf("Hello from a TGLD-wrapped binary!\\n");
			return 0;
		}`;
	const cmd = target ? `${target}-cc` : "cc";
	const output = await std
		.build((target ? std.sh : std.shBootstrap)`
				set -x
				/usr/bin/env
				${cmd} -v -xc ${helloSource} -o ${tg.output}
				echo "done"`)
		.env(
			std.env.compose(buildToolchain, {
				TANGRAM_LINKER_TRACING: "tgld=trace,tangram_std=trace",
				TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: "combine",
				TANGRAM_WRAPPER_TRACING: "true",
			}),
		)
		.then(tg.File.expect);

	const wrapperDeps = await output.dependencies;
	const os = std.triple.os(std.triple.host());
	// This file should have dependencies for the preload and the underlying executable. On Linux, it should alos have a library path for libc and an interpreter.
	const expectedLength = os === "darwin" ? 2 : 3;
	console.log("WRAPPER DEPS", wrapperDeps);
	tg.assert(
		Object.keys(wrapperDeps).length === expectedLength,
		`expected exactly 4 dependencies, got ${Object.keys(wrapperDeps).length}`,
	);

	if (target === undefined) {
		await std.assert.stdoutIncludes(
			output,
			"Hello from a TGLD-wrapped binary!",
		);
	}
	return tg.directory({ output });
}

/** Link a glibc executable whose wrapper sets GCONV_PATH to glibc's gconv modules, so that iconv loads a module wherever the store is. */
export async function testGconvPath() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk/proxy.tg.ts#testGconvPath: requires Linux");
		return null;
	}
	const toolchain = await std.sdk();
	const source = await tg.file`
		#include <iconv.h>
		#include <stdio.h>
		#include <stdlib.h>
		int main() {
			const char *path = getenv("GCONV_PATH");
			iconv_t cd = iconv_open("UTF-8", "ISO-8859-2");
			printf("%s %s\\n", path ? path : "unset", cd == (iconv_t)-1 ? "failed" : "loaded");
			return 0;
		}
	`;
	const executable = await std
		.build(std.sh`cc -xc ${source} -o ${tg.output}`)
		.env(toolchain)
		.then(tg.File.expect);

	// Check that the manifest sets GCONV_PATH, unless it is already set, to a directory of gconv modules.
	const manifest = await wrap.Manifest.read(executable);
	tg.assert(
		manifest?.interpreter?.kind === "ld-linux",
		"expected a glibc executable",
	);
	const variables =
		manifest.env?.kind === "set" ? manifest.env.value : undefined;
	const value =
		typeof variables === "object" &&
		variables !== null &&
		"kind" in variables &&
		variables.kind === "map"
			? variables.value.GCONV_PATH
			: undefined;
	tg.assert(
		typeof value === "object" &&
			value !== null &&
			"kind" in value &&
			value.kind === "mutation" &&
			value.value.kind === "set_if_unset",
		"expected the manifest to set GCONV_PATH if it is unset",
	);
	const [reference] = [...manifestValueDependencies(value)];
	const dependencies = await executable.dependencyObjects;
	const gconv = dependencies.find((object) => object.id === reference?.id);
	tg.assert(
		gconv instanceof tg.Directory,
		"expected GCONV_PATH to refer to a directory",
	);
	tg.assert(
		(await gconv.tryGet("gconv-modules")) !== undefined,
		"expected GCONV_PATH to refer to a directory of gconv modules",
	);

	// Check that the executable runs with GCONV_PATH set and loads a module.
	const output = await std
		.build(std.shBootstrap`${executable} > ${tg.output}`)
		.then(tg.File.expect)
		.then((file) => file.text);
	const [path, status] = output.trim().split(" ");
	tg.assert(path !== "unset", "expected GCONV_PATH to be set");
	tg.assert(
		status === "loaded",
		`expected iconv to load a gconv module, got ${output}`,
	);
	return true;
}

/** Embed a newly checked-in executable without reopening its store path. */
export async function testEmbedInput() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped sdk/proxy.tg.ts#testEmbedInput: requires Linux");
		return null;
	}
	const toolchain = await bootstrap.sdk();
	await std
		.build(std.shBootstrap`
		# Make each executable unique so an earlier run cannot populate its VFS authorization state.
		cat > main.c <<EOF
#include <stdio.h>
int main(void) { puts("$PWD"); return 0; }
EOF
		cc main.c -Wl,--tg-linker-embed-wrapper=true -o program
		test "$(./program)" = "$PWD"
		./program --tg-wrapper-print-manifest > manifest.json
		grep '"kind":"address"' manifest.json
		touch ${tg.output}
	`)
		.env(toolchain);
	return true;
}

/** Newly linked outputs must retain build ordering and have their runtime dependencies available. */
export async function testLinkerOutputCheckout() {
	const toolchain = await bootstrap.sdk();
	const darwin = std.triple.os(std.triple.host()) === "darwin";
	const library = darwin ? "libmessage.dylib" : "libmessage.so";
	const libraryNameFlag = darwin ? `-Wl,-install_name,@rpath/${library}` : "";
	// Without a SONAME, the linker records the path of a shared library whose filename does not end in .so.
	const archiveNameFlag = darwin ? libraryNameFlag : `-Wl,-soname,${library}`;
	await std
		.build(std.shBootstrap`
			# Give each execution a distinct library so an earlier test cannot materialize its wrapper.
			cat > library.c <<EOF
const char *message(void) { return "$PWD"; }
EOF
			cat > main.c <<'EOF'
const char *message(void);
int main(void) { return message()[0] != '/'; }
EOF
			mkdir lib
			cc -fPIC -shared library.c ${libraryNameFlag} -o lib/${library}
			# A live library directory can contain unrelated files that cannot be checked in.
			mkfifo lib/unrelated.a-temporary
			printf 'not a shared library' > lib/unrelated.a
			printf 'not an object file' > lib/libunrelated.${darwin ? "dylib" : "so"}
			cc -c main.c -o main.o
			cc main.o -Llib -lmessage -o program
			test ! program -ot main.o
			rm lib/${library}
			./program
			# A shared library can have a filename ending in .a.
			cc -fPIC -shared library.c ${archiveNameFlag} -o lib/libmessage.a
			cc main.o -Llib -lmessage -o program
			rm lib/libmessage.a
			./program
			touch ${tg.output}
		`)
		.env(toolchain);
	return true;
}

/** On macOS, `install_name_tool` must edit a wrapper's executable, keep a library's dependencies, and leave a library without dependencies or a file that is not Mach-O to the native tool. */
export async function testInstallNameTool() {
	if (std.triple.os(std.triple.host()) !== "darwin") {
		console.log("skipped sdk/proxy.tg.ts#testInstallNameTool: requires Darwin");
		return null;
	}
	const toolchain = await bootstrap.sdk();
	const output = await std
		.build(std.shBootstrap`
			cat > greeting.c <<'EOF'
const char *greeting(void) { return "hello"; }
EOF
			cat > message.c <<'EOF'
#include <stdio.h>
const char *greeting(void);
void message(void) { printf("%s from a library\\n", greeting()); }
EOF
			cat > main.c <<'EOF'
void message(void);
int main(void) { message(); return 0; }
EOF
			mkdir -p ${tg.output}/bin ${tg.output}/lib
			cc -shared greeting.c -Wl,-install_name,@rpath/libgreeting.dylib -o ${tg.output}/lib/libgreeting.dylib
			cc -shared message.c -L${tg.output}/lib -lgreeting -Wl,-install_name,@rpath/libmessage.dylib -o ${tg.output}/lib/libmessage.dylib
			cc main.c -L${tg.output}/lib -lmessage -Wl,-rpath,/tangram/build -o ${tg.output}/bin/program
			chmod 751 ${tg.output}/bin/program ${tg.output}/lib/libmessage.dylib
			install_name_tool -delete_rpath /tangram/build -add_rpath @loader_path/../lib ${tg.output}/bin/program
			install_name_tool -id @rpath/libmessage.1.dylib ${tg.output}/lib/libmessage.dylib
			install_name_tool -id @rpath/libgreeting.1.dylib ${tg.output}/lib/libgreeting.dylib
			ln -s program ${tg.output}/bin/program-link
			ln -s libmessage.dylib ${tg.output}/lib/libmessage-link.dylib
			install_name_tool -add_rpath /tangram/symlink ${tg.output}/bin/program-link
			install_name_tool -id @rpath/libmessage.2.dylib ${tg.output}/lib/libmessage-link.dylib
			test "$(readlink ${tg.output}/bin/program-link)" = program
			test "$(readlink ${tg.output}/lib/libmessage-link.dylib)" = libmessage.dylib
			test "$(stat -c %a ${tg.output}/bin/program)" = 751
			test "$(stat -c %a ${tg.output}/lib/libmessage.dylib)" = 751
			otool -D ${tg.output}/lib/libmessage.dylib | grep -q @rpath/libmessage.2.dylib
			otool -D ${tg.output}/lib/libgreeting.dylib | grep -q @rpath/libgreeting.1.dylib
			${tg.output}/bin/program-link | grep -q "hello from a library"
			printf 'not a binary' > notes.txt
			if install_name_tool -id @rpath/libnotes.dylib notes.txt 2> error.txt; then exit 1; fi
			grep -q "is not a Mach-O file" error.txt
		`)
		.env(toolchain)
		.then(tg.Directory.expect);

	// The program must still be a wrapper, and the edit must reach its executable.
	const program = await output.get("bin/program").then(tg.File.expect);
	const manifest = await wrap.Manifest.read(program);
	tg.assert(
		manifest?.executable.kind === "path",
		"expected the program to remain a wrapper",
	);
	const references = new Map(
		(await program.dependencyObjects).map((object) => [object.id, object]),
	);
	const executable = tg.File.expect(
		await wrap.executableFromManifestExecutable(
			manifest.executable,
			references,
		),
	);
	await std
		.build(std.shBootstrap`
			otool -l ${executable} > load-commands
			grep -q @loader_path/../lib load-commands
			grep -q /tangram/symlink load-commands
			! grep -q /tangram/build load-commands
			touch ${tg.output}
		`)
		.env(toolchain);

	// The library with dependencies must keep them.
	const library = await output.get("lib/libmessage.dylib").then(tg.File.expect);
	tg.assert(
		(await library.dependencyObjects).length > 0,
		"expected the library to retain its dependencies",
	);

	return true;
}

/** Parallel links must not fail while the proxy replaces an unrelated shared library. */
export async function testLinkerParallelLibraries(rounds = 20, jobs = 8) {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log(
			"skipped sdk/proxy.tg.ts#testLinkerParallelLibraries: requires Linux",
		);
		return null;
	}
	const toolchain = await bootstrap.sdk();
	await std
		.build(std.shBootstrap`
		mkdir lib
		printf 'int leaf(void) { return 42; }' > leaf.c
		printf 'int leaf(void); int value(void) { return leaf(); }' > value.c
		cc -nostdlib -shared -fPIC leaf.c -o lib/libleaf.so
		cc -fPIC -c value.c -o value.o
		for round in $(seq ${String(rounds)}); do
			pids=
			for job in $(seq ${String(jobs)}); do
				cc -nostdlib -shared value.o -Llib -lleaf -o lib/lib$job.so &
				pids="$pids $!"
			done
			status=0
			for pid in $pids; do wait "$pid" || status=1; done
			test "$status" -eq 0
		done
		touch ${tg.output}
	`)
		.env(toolchain);
	return true;
}

/** Wrapping must preserve the native tool's output metadata, including date-preserving strip operations. */
export async function testProxyOutputMetadata() {
	const toolchain = await bootstrap.sdk();
	const rawToolchain = await bootstrap.sdk.env();
	const { ld, strip } = await std.sdk.toolchainComponents({
		env: await std.env.compose(rawToolchain),
		host: bootstrap.toolchainTriple(std.triple.host()),
	});
	const darwin = std.triple.os(std.triple.host()) === "darwin";
	await std
		.build(std.shBootstrap`
		cat > native-linker <<'EOF'
#!/bin/sh
set -eu
previous=
output=a.out
for arg do
	if test "$previous" = -o; then output="$arg"; fi
	previous="$arg"
done
${ld} "$@"
touch -r "$METADATA_REFERENCE" "$output"
chmod 751 "$output"
EOF
		cat > native-strip <<'EOF'
#!/bin/sh
set -eu
for output do :; done
touch -r "$output" "$PWD/strip-input-time"
${strip} "$@"
if test "$PRESERVE_DATE" = true; then
	touch -r "$PWD/strip-input-time" "$output"
else
	touch -r "$METADATA_REFERENCE" "$output"
fi
EOF
		chmod +x native-linker native-strip
		printf 'int main(void) { return 0; }' > main.c
		export METADATA_REFERENCE="$PWD/reference"
		touch -t 202601010000 reference
		export TANGRAM_LINKER_COMMAND_PATH="$PWD/native-linker"
		# Link without the embedded wrapper last so the strip proxy below sees a manifest it can rewrite.
		for embed in ${darwin ? "false" : "true false"}; do
			cc -g main.c -Wl,--tg-linker-embed-wrapper=$embed -o program
			test ! program -ot reference
			test ! reference -ot program
			test "$(stat -c %a program)" = 751
			./program
		done
		export TANGRAM_STRIP_COMMAND_PATH="$PWD/native-strip"
		touch -t 202602020000 reference
		# Move the reference forward first, so the preserving run can only match it by carrying the wrapper's own time through.
		for preserve in false true; do
			PRESERVE_DATE=$preserve strip -S program
			test ! program -ot reference
			test ! reference -ot program
			test "$(stat -c %a program)" = 751
			./program
		done
		touch ${tg.output}
	`)
		.env(toolchain);
	return true;
}

type MakeSharedArg = {
	flags?: Array<tg.Template.Arg>;
	libName: string;
	sdk: std.env.Arg;
	source: tg.File;
	target?: string;
};

async function makeShared(arg: tg.Unresolved<MakeSharedArg>) {
	const {
		flags: flagArgs = [],
		libName,
		sdk,
		source,
		target,
	} = await tg.resolve(arg);
	const flags = tg.Template.join(" ", ...flagArgs);
	const targetTriple = target ?? std.triple.host();
	const dylibExt = std.triple.os(targetTriple) === "darwin" ? "dylib" : "so";
	const cmd = target ? `${target}-cc` : "cc";
	return await std
		.build(
			std.shBootstrap`set -x && mkdir -p ${tg.output}/lib && ${cmd} -v -shared -xc ${source} -o ${tg.output}/lib/${libName}.${dylibExt} ${flags} && ls -al ${tg.output}/lib`,
		)
		.env(
			std.env.compose(sdk, {
				TANGRAM_LINKER_TRACING: "tgld=trace",
			}),
		)
		.then(tg.Directory.expect);
}

export async function testSharedLibraryWithDep(target?: string) {
	const host = std.triple.host();
	const targetTriple = target ?? host;
	const sdkArg = target ? { host, target } : undefined;
	const testSDK = target
		? await sdk.sdk(...(sdkArg !== undefined ? [sdkArg] : []))
		: await bootstrap.sdk();
	const dylibExt = std.triple.os(targetTriple) === "darwin" ? "dylib" : "so";
	const libraryNameFlag =
		std.triple.os(targetTriple) === "darwin" ? "-install_name" : "-soname";
	const constantsSource = await tg.file`
		const char* getGreetingA() {
			return "Hello from transitive constants A!";
		}`;
	const constantsHeader = await tg.file`const char* getGreetingA();`;

	const printerSource = await tg.file`
		#include <stdio.h>
		#include <constants.h>
		void printGreeting() {
			printf("%s\\n", getGreetingA());
		}`;
	const printerHeader = await tg.file`void printGreeting();`;

	const mainSource = await tg.file`
		#include <printer.h>
		int main() {
			printGreeting();
			return 0;
		}`;

	const sources = tg.directory({
		["constants.c"]: constantsSource,
		["constants.h"]: constantsHeader,
		["printer.c"]: printerSource,
		["printer.h"]: printerHeader,
		["main.c"]: mainSource,
	});

	const cmd = target ? `${target}-cc` : "cc";
	const output = await std
		.build((target ? std.sh : std.shBootstrap)`
		set -x
		mkdir -p ${tg.output}/bin
		mkdir -p ${tg.output}/lib
		mkdir -p ${tg.output}/include
		cp ${sources}/*.h ${tg.output}/include

		mkdir libraries
		ln -s libraries library-alias
		${cmd} -shared -xc ${sources}/constants.c -Wl,${libraryNameFlag},libconstants-renamed.${dylibExt} -o libraries/libconstants.${dylibExt}
		${cmd} -shared -Llibrary-alias -I${tg.output}/include -lconstants -xc ${sources}/printer.c -o libraries/libprinter.${dylibExt}
		${cmd} -xc -Llibrary-alias -I${tg.output}/include -lconstants -lprinter ${sources}/main.c -o ${tg.output}/bin/main

		cp libraries/libconstants.${dylibExt} ${tg.output}/lib
		cp libraries/libprinter.${dylibExt} ${tg.output}/lib
	`)
		.env(
			std.env.compose(testSDK, {
				TANGRAM_LINKER_TRACING: "tgld=trace",
			}),
		)
		.then(tg.Directory.expect);

	await output.store();
	console.log("SHARED LIBRARY WITH DEP OUTPUT", output.id);
	if (target === undefined) {
		await std.assert.stdoutIncludes(
			output.get("bin/main").then(tg.File.expect),
			"Hello from transitive constants A!",
		);
	}
	return output;
}

type OptLevel = "none" | "filter" | "resolve" | "isolate" | "combine";

export function testTransitiveNone(target?: string) {
	return testTransitive("none", target);
}
export function testTransitiveResolve(target?: string) {
	return testTransitive("resolve", target);
}
export function testTransitiveIsolate(target?: string) {
	return testTransitive("isolate", target);
}
export function testTransitiveCombine(target?: string) {
	return testTransitive("combine", target);
}

/** Test cross-compilation scenarios for LD proxy */
export async function testCrossGccLdProxy() {
	const detectedHost = std.triple.host();
	const detectedOs = std.triple.os(detectedHost);
	if (detectedOs === "darwin") {
		console.log("skipped sdk/proxy.tg.ts#testCrossGccLdProxy: requires Linux");
		return null;
	}
	const detectedArch = std.triple.arch(detectedHost);
	const crossArch = detectedArch === "x86_64" ? "aarch64" : "x86_64";
	const crossTarget = sdk.sdk.canonicalTriple(
		std.triple.create(detectedHost, { arch: crossArch }),
	);
	return await testTransitive(undefined, crossTarget);
}

export async function testDarwinToLinuxLdProxy(
	target = "x86_64-unknown-linux-gnu",
) {
	const host = std.triple.host();
	if (std.triple.os(host) !== "darwin") {
		console.log(
			"skipped sdk/proxy.tg.ts#testDarwinToLinuxLdProxy: requires Darwin",
		);
		return null;
	}
	if (!(await llvmToolchain.canExtractLinuxSysroot(target))) {
		console.log(
			`skipped sdk/proxy.tg.ts#testDarwinToLinuxLdProxy: the ${target} sysroot requires a case-sensitive filesystem`,
		);
		return null;
	}
	return await testTransitive(undefined, target);
}

/** A Darwin cross compiler compiles without linking under -Werror, as a configure script checks. */
export async function testDarwinCrossCompileOnly() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "darwin") {
		console.log(
			"skipped sdk/proxy.tg.ts#testDarwinCrossCompileOnly: requires Darwin",
		);
		return null;
	}
	const arch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const target = `${arch}-apple-darwin`;
	const source = await tg.file`int main(void) { return 0; }\n`;
	const output = await std
		.build(std.sh`${target}-cc -Werror -c -xc ${source} -o ${tg.output}`)
		.env(std.sdk({ target }))
		.then(tg.File.expect);
	return output;
}

/** This test further exercises the the proxy by providing transitive dynamic dependencies both via -L and via -Wl,-rpath. */
export async function testTransitive(optLevel?: OptLevel, target?: string) {
	const opt = optLevel ?? "filter";
	const host = std.triple.host();
	const targetTriple = target ?? bootstrap.toolchainTriple(host);
	const compiler = target ? `${target}-cc` : "cc";
	const sdkArg = target ? { host, target } : undefined;
	const testSDK = target
		? await sdk.sdk(...(sdkArg !== undefined ? [sdkArg] : []))
		: await bootstrap.sdk();
	const os = std.triple.os(targetTriple);
	const dylibExt = os === "darwin" ? "dylib" : "so";

	// Define the sources.
	const constantsSourceA = await tg.file`
		const char* getGreetingA() {
			return "Hello from transitive constants A!";
		}
	`;
	const constantsHeaderA = await tg.file`const char* getGreetingA();`;

	let constantsA = await makeShared({
		libName: "libconstantsa",
		sdk: testSDK,
		source: constantsSourceA,
		...(target !== undefined ? { target } : {}),
	});
	await constantsA.store();
	console.log("CONTANTS A ORIG", constantsA.id);
	constantsA = await tg.directory(constantsA, {
		include: {
			"constantsa.h": constantsHeaderA,
		},
	});
	await constantsA.store();
	console.log("STRING CONSTANTS A", constantsA.id);

	const constantsSourceB = await tg.file`
		const char* getGreetingB() {
			return "Hello from transitive constants B!";
		}`;
	let constantsB = await makeShared({
		libName: "libconstantsb",
		sdk: testSDK,
		source: constantsSourceB,
		...(target !== undefined ? { target } : {}),
	});
	await constantsB.store();
	const constantsHeaderB = await tg.file`const char* getGreetingB();`;
	constantsB = await tg.directory(constantsB, {
		include: {
			"constantsb.h": constantsHeaderB,
		},
	});
	await constantsB.store();
	console.log("STRING CONSTANTS B", constantsB.id);

	const greetSourceA = await tg.file`
		#include <stdio.h>
		#include <constantsa.h>
		void greet_a() {
			printf("%s\\n", getGreetingA());
		}`;
	const greetHeaderA = await tg.file`void greet_a();`;
	let greetA = await makeShared({
		flags: [
			tg`-L${constantsA}/lib`,
			tg`-I${constantsA}/include`,
			"-lconstantsa",
		],
		libName: "libgreeta",
		sdk: testSDK,
		source: greetSourceA,
		...(target !== undefined ? { target } : {}),
	});
	await greetA.store();
	greetA = await tg.directory(greetA, {
		include: {
			"greeta.h": greetHeaderA,
		},
	});
	await greetA.store();
	console.log("GREET A", greetA.id);

	const greetSourceB = await tg.file`
		#include <stdio.h>
		#include <constantsb.h>
		void greet_b() {
			printf("%s\\n", getGreetingB());
		}`;
	const greetHeaderB = await tg.file`void greet_b();`;
	let greetB = await makeShared({
		flags: [
			tg`-L${constantsB}/lib`,
			tg`-I${constantsB}/include`,
			"-lconstantsb",
		],
		libName: "libgreetb",
		sdk: testSDK,
		source: greetSourceB,
		...(target !== undefined ? { target } : {}),
	});
	await greetB.store();
	greetB = await tg.directory(greetB, {
		include: {
			"greetb.h": greetHeaderB,
		},
	});
	await greetB.store();
	console.log("GREET B", greetB.id);

	const mainSource = await tg.file`
		#include <greeta.h>
		#include <greetb.h>
		/* comment */
		int main() {
			greet_a();
			greet_b();
			return 0;
		}`;

	// Add a library path with a library that does not get used to make sure it gets retained or removed appropriately.
	const unused = await makeShared({
		libName: "libunused",
		sdk: testSDK,
		source: await tg.file`void unused() {}`,
		...(target !== undefined ? { target } : {}),
	});
	await unused.store();

	// Compile the executable.
	const output = await std
		.build(
			std.shBootstrap`${compiler} -v -L${greetA}/lib -L${constantsA}/lib -lconstantsa -I${greetA}/include -lgreeta -I${constantsB}/include -L${constantsB}/lib -lconstantsb -I${greetB}/include -L${greetB}/lib -Wl,-rpath,${greetB}/lib ${greetB}/lib/libgreetb.${dylibExt} -lgreetb -L${unused}/lib -xc ${mainSource} -o ${tg.output}`,
		)
		.env(
			std.env.compose(testSDK, {
				TANGRAM_LINKER_TRACING: "tgld=trace",
				TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: opt,
			}),
		)
		.then(tg.File.expect);

	// Assert the library paths of the wrapper are set appropriately.
	const manifest = await std.wrap.Manifest.read(output);
	tg.assert(manifest !== undefined);
	const interpreter = manifest.interpreter;
	tg.assert(interpreter !== undefined);
	const expectedInterpreterKind =
		os === "darwin"
			? "dyld"
			: std.triple.environment(targetTriple) === "musl"
				? "ld-musl"
				: "ld-linux";
	tg.assert(
		interpreter.kind === expectedInterpreterKind,
		`expected ${expectedInterpreterKind}, got ${interpreter.kind}`,
	);
	const libraryPaths = interpreter.libraryPaths;
	tg.assert(libraryPaths !== undefined);

	// NOTE - the input has six paths: libc, greeta, constantsa, greetb, constantsb, unused. The output will differ based on the opt level and OS.
	const numLibraryPaths = libraryPaths.length;

	switch (opt) {
		case "none": {
			// All the paths that contain libraries are retained in order, including the unused path. The toolchain can provide additional paths.
			const expectedIds = [greetA, constantsA, constantsB, greetB, unused].map(
				(directory) => directory.id,
			);
			const actualIds = libraryPaths
				.map((path) => path.components[0]?.value)
				.filter((id) => expectedIds.some((expected) => expected === id));
			tg.assert(
				JSON.stringify(actualIds) === JSON.stringify(expectedIds),
				`expected the library paths to include ${expectedIds}, got ${actualIds}`,
			);
			break;
		}
		case "filter": {
			// The path with no needed library was dropped.
			// On Linux, we also have a path for libc.
			const expectedNumLibraryPaths = os === "linux" ? 5 : 4;
			tg.assert(numLibraryPaths === expectedNumLibraryPaths);
			// each path should have a single directory component and optionally a single string component.
			for (let path of libraryPaths) {
				const pathLength = path.components.length;
				tg.assert(pathLength === 1 || pathLength === 2);
				const artifactComponent = path.components[0];
				tg.assert(artifactComponent !== undefined);
				tg.assert(artifactComponent.kind === "artifact");
				tg.assert(artifactComponent.value.startsWith("dir_"));
				if (pathLength === 2) {
					const subpathComponent = path.components[1];
					console.log("SUBPATH_COMPONENTS", subpathComponent);
					tg.assert(subpathComponent !== undefined);
					tg.assert(subpathComponent.kind === "string");
					tg.assert(
						subpathComponent.value === "/lib" ||
							subpathComponent.value === "/usr/lib" ||
							subpathComponent.value ===
								"/bin/../lib/gcc/x86_64-linux-musl/11.2.1/../../..",
					);
				}
			}
			break;
		}
		case "resolve": {
			// The path with no needed library was dropped.
			// On Linux, we also have a path for libc.
			const expectedNumLibraryPaths = os === "linux" ? 5 : 4;
			tg.assert(numLibraryPaths === expectedNumLibraryPaths);
			// each path should have a single directory component.
			for (let path of libraryPaths) {
				tg.assert(path.components.length === 1);
				const component = path.components[0];
				tg.assert(component !== undefined);
				tg.assert(component.kind === "artifact");
				tg.assert(component.value.startsWith("dir_"));
			}
			break;
		}
		case "isolate": {
			// There are as many library paths as libraries.
			// On Linux, we also have a path for libc.
			const expectedNumLibraryPaths = os === "linux" ? 5 : 4;
			tg.assert(numLibraryPaths === expectedNumLibraryPaths);
			// each path should have a single directory component.
			for (let path of libraryPaths) {
				tg.assert(path.components.length === 1);
				const component = path.components[0];
				tg.assert(component !== undefined);
				tg.assert(component.kind === "artifact");
				tg.assert(component.value.startsWith("dir_"));
			}
			break;
		}
		case "combine": {
			// There is one single library path.
			tg.assert(numLibraryPaths === 1);
			const path = libraryPaths[0];
			tg.assert(path !== undefined);
			// it should be a single directory component, and that diretory should contain all libraries.
			tg.assert(path.components.length === 1);
			const component = path.components[0];
			tg.assert(component !== undefined);
			tg.assert(component.kind === "artifact");
			tg.assert(component.value.startsWith("dir_"));
			const combinedDir = (await output.dependencyObjects).find(
				(dependency) => dependency.id === component.value,
			);
			tg.assert(combinedDir instanceof tg.Directory);
			const entries = await combinedDir.entries;

			const expectedNumEntries = os === "linux" ? 5 : 4;
			tg.assert(Object.keys(entries).length === expectedNumEntries);
			if (os === "linux") {
				const libc = await combinedDir.tryGet("libc.so");
				tg.assert(libc instanceof tg.File);
			}
			const libgreeta = await combinedDir.tryGet(`libgreeta.${dylibExt}`);
			tg.assert(libgreeta instanceof tg.File);
			const libconstantsa = await combinedDir.tryGet(
				`libconstantsa.${dylibExt}`,
			);
			tg.assert(libconstantsa instanceof tg.File);
			const libgreetb = await combinedDir.tryGet(`libgreetb.${dylibExt}`);
			tg.assert(libgreetb instanceof tg.File);
			const libconstantsb = await combinedDir.tryGet(
				`libconstantsb.${dylibExt}`,
			);
			tg.assert(libconstantsb instanceof tg.File);
			break;
		}
		default: {
			return tg.unreachable(`unrecognized opt level ${opt}`);
		}
	}

	// Linux must retain the exact path in DT_NEEDED, even with a second lookup by name.
	if (os === "linux") {
		const dependencies = (await output.dependencyObjects).map(
			(object) => object.id,
		);
		tg.assert(dependencies.includes(greetB.id));
		tg.assert(dependencies.includes(unused.id) === (opt === "none"));
	}

	// Make sure the executable runs without errors and produces the expected output.
	if (std.assert.canRun(targetTriple)) {
		await std.assert.stdoutIncludes(
			output,
			"Hello from transitive constants A!\nHello from transitive constants B!",
		);
	}

	return output;
}

/** An absolute DT_NEEDED entry bypasses the search path, even after stripping. */
export async function testAbsoluteLibrary() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		return;
	}
	const sdk = await bootstrap.sdk();
	const options = {
		TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: "combine",
		TANGRAM_LINKER_DISALLOW_MISSING_LIBRARIES: "true",
	};
	const source = await tg.file`int value(void) { return 42; }`;
	const library = await makeShared({ sdk, libName: "libvalue", source });
	const main = await tg.file`
		#include <stdio.h>
		extern int value(void);
		int main(void) { printf("%d\\n", value()); }
	`;
	const output = await std
		.build(std.shBootstrap`
			set -eu
			mkdir ${tg.output}
			for embed in true false; do
				cc -xc ${main} -x none ${library}/lib/libvalue.so -Wl,--tg-linker-embed-wrapper=$embed -o program
				strip -S -o ${tg.output}/$embed program
			done
		`)
		.env(sdk, options)
		.then(tg.Directory.expect);
	for (const embed of ["true", "false"]) {
		const file = await output.get(embed).then(tg.File.expect);
		tg.assert(
			(await file.dependencyObjects).some((object) => object.id === library.id),
		);
		await std.assert.stdoutIncludes(file, "42");
	}

	// Only the intermediate library receives the original directory.
	const intermediate = await makeShared({
		sdk,
		libName: "libmiddle",
		source:
			await tg.file`extern int value(void); int middle(void) { return value(); }`,
		flags: ["-x none", tg`${library}/lib/libvalue.so`],
	});
	const program = await std
		.build(std.shBootstrap`
			echo 'extern int middle(void); int main(void) { return middle() != 42; }' > main.c
			cc main.c -L${intermediate}/lib -lmiddle -o ${tg.output}
		`)
		.env(sdk, options)
		.then(tg.File.expect);
	await std.build(std.shBootstrap`${program} && touch ${tg.output}`);

	// A SONAME can name an existing store path without supplying the artifact.
	const error = await std
		.build(std.shBootstrap`
			set -eu
			cc -shared -xc ${source} -Wl,-soname,/opt/tangram/store/${library.id}/lib/libvalue.so -o libvalue.so
			if cc -xc ${main} -x none ./libvalue.so -o program 2> ${tg.output}; then exit 1; fi
		`)
		.env(sdk)
		.then(tg.File.expect);
	tg.assert((await error.text).includes("not a command input"));
}

/** This test checks that the common case of linking against a library in the working directory still works post-install. */
export async function testSamePrefix(target?: string) {
	const host = std.triple.host();
	const targetTriple = target ?? host;
	const sdkArg = target ? { host, target } : undefined;
	const testSDK = target
		? await sdk.sdk(...(sdkArg !== undefined ? [sdkArg] : []))
		: await bootstrap.sdk();
	const os = std.triple.os(targetTriple);
	const dylibExt = os === "darwin" ? "dylib" : "so";
	const dylibLinkerFlag = os === "darwin" ? "install_name" : "soname";
	const versionedDylibExt = os === "darwin" ? `1.${dylibExt}` : `${dylibExt}.1`;

	const greetSource = await tg.file`
		#include <stdio.h>
		void greet() {
			printf("Hello from the shared library!\\n");
		}`;
	const greetHeader = await tg.file`void greet();`;

	const mainSource = await tg.file`
		#include <greet.h>
		int main() {
			greet();
			return 0;
		}`;
	const source = await tg.directory({
		"main.c": mainSource,
		"greet.c": greetSource,
		"greet.h": greetHeader,
	});

	const output = await std
		.build((target ? std.sh : std.shBootstrap)`
			set -x
			env
			mkdir -p .bins
			mkdir -p .libs
			cd .libs
			cc -v -shared -xc ${source}/greet.c -Wl,-${dylibLinkerFlag},libgreet.${versionedDylibExt} -o libgreet.${dylibExt}
			cd ../.bins
			cc -v -L../.libs -I${source} -lgreet -xc ${source}/main.c -o ${tg.output}
			`)
		.env(
			std.env.compose(testSDK, {
				TANGRAM_LINKER_TRACING: "tgld=trace",
				TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: "combine",
			}),
		)
		.then(tg.File.expect);
	await output.store();

	await std.assert.stdoutIncludes(output, "Hello from the shared library!");
	return output;
}

/** This test checks that linking directly against a library symlink in the working directory still works post-install. */
export async function testSamePrefixDirect(target?: string) {
	const host = std.triple.host();
	const targetTriple = target ?? host;
	const sdkArg = target ? { host, target } : undefined;
	const testSDK = target
		? await sdk.sdk(...(sdkArg !== undefined ? [sdkArg] : []))
		: await bootstrap.sdk();
	const os = std.triple.os(targetTriple);
	const dylibExt = os === "darwin" ? "dylib" : "so";
	const dylibLinkerFlag = os === "darwin" ? "install_name" : "soname";
	const versionedDylibExt = os === "darwin" ? `1.${dylibExt}` : `${dylibExt}.1`;

	const greetSource = await tg.file`
		#include <stdio.h>
		void greet() {
			printf("Hello from the shared library!\\n");
		}`;
	const greetHeader = await tg.file`void greet();`;

	const mainSource = await tg.file`
		#include <greet.h>
		int main() {
			greet();
			return 0;
		}`;
	const source = await tg.directory({
		"main.c": mainSource,
		"greet.c": greetSource,
		"greet.h": greetHeader,
	});

	const output = await std
		.build((target ? std.sh : std.shBootstrap)`
			set -x
			mkdir -p .bins
			mkdir -p .libs
			cd .libs
			cc -v -shared -xc ${source}/greet.c -Wl,-${dylibLinkerFlag},libgreet.${versionedDylibExt} -o libgreet.${dylibExt}
			ln -s libgreet.${dylibExt} libgreet-link.${dylibExt}
			cd ../.bins
			cc -v ../.libs/libgreet-link.${dylibExt} -I${source} -xc ${source}/main.c -o ${tg.output}
			`)
		.env(
			std.env.compose(testSDK, {
				TANGRAM_LINKER_TRACING: "tgld=trace",
				TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: "combine",
			}),
		)
		.then(tg.File.expect);
	await std.assert.stdoutIncludes(output, "Hello from the shared library!");
	return output;
}

/** This test checks that the less-common case of linking against a library in a different Tangram artifact by name instead of library path still works post-install. */
export async function testDifferentPrefixDirect(target?: string) {
	const host = std.triple.host();
	const targetTriple = target ?? host;
	const sdkArg = target ? { host, target } : undefined;
	const testSDK = target
		? await sdk.sdk(...(sdkArg !== undefined ? [sdkArg] : []))
		: await bootstrap.sdk();
	const os = std.triple.os(targetTriple);
	const dylibExt = os === "darwin" ? "dylib" : "so";
	const dylibLinkerFlag = os === "darwin" ? "install_name" : "soname";
	const versionedDylibExt = os === "darwin" ? `1.${dylibExt}` : `${dylibExt}.1`;

	const greetSource = await tg.file`
		#include <stdio.h>
		void greet() {
			printf("Hello from the shared library!\\n");
		}`;
	const greetHeader = await tg.file`void greet();`;

	const mainSource = await tg.file`
		#include <greet.h>
		int main() {
			greet();
			return 0;
		}`;
	const source = await tg.directory({
		"main.c": mainSource,
		"greet.c": greetSource,
		"greet.h": greetHeader,
	});

	const libgreetArtifact = await std
		.build((target ? std.sh : std.shBootstrap)`
			set -x
			mkdir -p ${tg.output}
			cc -v -shared -xc ${source}/greet.c -Wl,-${dylibLinkerFlag},libgreet.${versionedDylibExt} -o ${tg.output}/libgreet.${dylibExt}
			`)
		.env(
			std.env.compose(testSDK, {
				TANGRAM_LINKER_TRACING: "tgld=trace",
				TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: "combine",
			}),
		)
		.then(tg.Directory.expect);

	const output = await std
		.build((target ? std.sh : std.shBootstrap)`
			set -x
			cc -v ${libgreetArtifact}/libgreet.${dylibExt} -I${source} -xc ${source}/main.c -o ${tg.output}
			`)
		.env(
			std.env.compose(testSDK, {
				TANGRAM_LINKER_TRACING: "tgld=trace",
				TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: "combine",
			}),
		)
		.then(tg.File.expect);
	await std.assert.stdoutIncludes(output, "Hello from the shared library!");
	return output;
}

import inspectProcessSource from "../wrap/test/inspectProcess.c" with { type: "file" };

export async function testStrip(target?: string) {
	const host = std.triple.host();
	const sdkArg = target ? { host, target } : undefined;
	const toolchain = target
		? await sdk.sdk(...(sdkArg !== undefined ? [sdkArg] : []))
		: await bootstrap.sdk();
	const output = await std
		.build((target ? std.sh : std.shBootstrap)`
		set -x
		cc -g -o main -xc ${inspectProcessSource}
		strip main
		mv main ${tg.output}`)
		.env(
			std.env.compose(toolchain, {
				TANGRAM_STRIP_TRACING: "tgstrip=trace",
			}),
		)
		.then(tg.File.expect);
	return output;
}

/** Strip in place and to a separate output, preserving the source, wrapper dependencies and execution mode. */
export async function testStripOutput() {
	const toolchain = await bootstrap.sdk();
	const linux = std.triple.os(std.triple.host()) === "linux";
	const kinds = linux ? ["address", "path", "plain"] : ["path", "plain"];
	const source = await tg.file`
		#include <stdio.h>
		int main(void) { puts("strip output"); }
	`;
	const output = await std
		.build(std.shBootstrap`
			set -ex
			mkdir ${tg.output}
			cd ${tg.output}
			cc -g -xc ${source} -Wl,--tg-linker-embed-wrapper=false -o path
			${linux ? tg`cc -g -xc ${source} -Wl,--tg-linker-embed-wrapper=true -o address` : ""}
			TANGRAM_LINKER_PASSTHROUGH=true cc -g ${linux ? "-static" : ""} -xc ${source} -o plain
			for kind in ${kinds.join(" ")}; do
				chmod 751 "$kind"
				cp "$kind" "$OLDPWD/reference"
				if test "$kind" != plain; then
					echo previous > "$kind output"
					if strip --invalid-strip-option -o "$kind output" "$kind" 2>/dev/null; then exit 1; fi
					test "$(cat "$kind output")" = previous
					cmp "$OLDPWD/reference" "$kind"
				fi
				strip -S -o "$kind output" "$kind"
				cmp "$OLDPWD/reference" "$kind"
				test "$(stat -c %a "$kind")" = 751
				if test "$kind" != plain; then
					test "$(stat -c %a "$kind output")" = 751
				fi
				strip -S "$kind"
				if test "$kind" = address; then
					if cmp -s "$OLDPWD/reference" "$kind output" || cmp -s "$OLDPWD/reference" "$kind"; then
						echo "strip left the embedded executable unchanged" >&2
						exit 1
					fi
				fi
			done
		`)
		.env(toolchain)
		.then(tg.Directory.expect);
	for (const kind of kinds) {
		for (const name of [kind, `${kind} output`]) {
			const file = await output.get(name).then(tg.File.expect);
			const manifest = await wrap.Manifest.read(file);
			tg.assert(
				manifest?.executable.kind === (kind === "plain" ? undefined : kind),
				`unexpected manifest for the stripped ${name}`,
			);
			if (manifest !== undefined) {
				const dependencies = new Set(
					(await file.dependencyObjects).map((object) => object.id),
				);
				for (const dependency of manifestDependencies(manifest)) {
					tg.assert(
						dependencies.has(dependency.id),
						`the stripped ${name} is missing the dependency ${dependency.id}`,
					);
				}
			}
			await std.assert.stdoutIncludes(file, "strip output");
		}
	}
	return true;
}

/** Strip preserves target positions, duplicate occurrences, and real executable behavior. */
export async function testStripControls() {
	const toolchain = await bootstrap.sdk();
	const rawToolchain = await bootstrap.sdk.env(std.triple.host());
	const { strip: realStrip } = await std.sdk.toolchainComponents({
		env: await std.env.compose(rawToolchain),
		host: bootstrap.toolchainTriple(std.triple.host()),
	});
	const source = await tg.file`int main(void) { return 0; }`;
	const recorderSource = await tg.file`
		#include <stdio.h>
		#include <stdlib.h>
		#include <string.h>
		#include <unistd.h>
		int main(int argc, char **argv) {
			FILE *log = fopen(getenv("STRIP_LOG"), "ab");
			if (!log) return 1;
			for (int i = 1; i < argc; i++) fwrite(argv[i], 1, strlen(argv[i]) + 1, log);
			fputc(0, log);
			fclose(log);
			if (getenv("RECORD_ONLY")) return 0;
			#ifdef __APPLE__
			/* Record the proxy boundary before adapting the delimiter for Apple strip. */
			for (int i = 1; i < argc; i++) if (!strcmp(argv[i], "--")) argv[i] = "-";
			#endif
			execv(getenv("REAL_STRIP"), argv);
			return 1;
		}
	`;
	const recorder = await std
		.build(std.shBootstrap`
		TANGRAM_LINKER_PASSTHROUGH=true cc ${std.triple.os(std.triple.host()) === "linux" ? "-static" : ""} -xc ${recorderSource} -o ${tg.output}
	`)
		.env(toolchain)
		.then(tg.File.expect);
	const output = await std
		.build(std.shBootstrap`
		mkdir -p ${tg.output}
		cc -g -xc ${source} -Wl,--tg-linker-embed-wrapper=false -o wrapped
		chmod 751 wrapped
		TANGRAM_LINKER_PASSTHROUGH=true cc -g -xc ${source} -o plain
		cc -g -xc ${source} -Wl,--tg-linker-embed-wrapper=false -o ./--tg-strip-passthrough
		export STRIP_LOG="$PWD/log" REAL_STRIP=${realStrip}
		export TANGRAM_STRIP_COMMAND_PATH=${recorder}
		TANGRAM_STRIP_PASSTHROUGH=true strip --tg-strip-passthrough=false wrapped -S plain wrapped -- --tg-strip-passthrough plain
		test "$(stat -c %a wrapped)" = 751
		test -x ./--tg-strip-passthrough
		./wrapped
		./--tg-strip-passthrough
		${std.triple.os(std.triple.host()) === "darwin" ? "./plain" : ""}
		mv log ${tg.output}/normal
		RECORD_ONLY=1 strip --tg-strip-passthrough wrapped -S plain wrapped -- --tg-strip-passthrough plain
		mv log ${tg.output}/passthrough
		mv wrapped ${tg.output}/wrapped
		mv ./--tg-strip-passthrough ${tg.output}/flag-shaped
	`)
		.env(toolchain)
		.then(tg.Directory.expect);
	const normal = await output
		.get("normal")
		.then(tg.File.expect)
		.then((file) => file.text);
	const normalized = normal
		.split("\0")
		.map((arg) => (arg.endsWith("/executable") ? "<executable>" : arg))
		.join("\0");
	tg.assert(
		normalized ===
			[
				"<executable>",
				"-S",
				"--",
				"",
				"-S",
				"<executable>",
				"--",
				"",
				"-S",
				"--",
				"<executable>",
				"",
				"-S",
				"plain",
				"--",
				"plain",
				"",
				"",
			].join("\0"),
		`unexpected strip invocations: ${JSON.stringify(normalized)}`,
	);
	const passthrough = await output
		.get("passthrough")
		.then(tg.File.expect)
		.then((file) => file.text);
	tg.assert(
		passthrough ===
			[
				"wrapped",
				"-S",
				"plain",
				"wrapped",
				"--",
				"--tg-strip-passthrough",
				"plain",
				"",
				"",
			].join("\0"),
	);
	for (const name of ["wrapped", "flag-shaped"]) {
		const file = await output.get(name).then(tg.File.expect);
		tg.assert((await wrap.Manifest.read(file))?.executable.kind === "path");
	}
	return true;
}

/** This test verifies that strip can handle multiple files in a single invocation, like `strip foo bar baz`. */
export async function testStripMultipleFiles() {
	const toolchain = await bootstrap.sdk();

	const sourceA = await tg.file`
		#include <stdio.h>
		int main() {
			printf("Program A\\n");
			return 1;
		}
	`;

	const sourceB = await tg.file`
		#include <stdio.h>
		int main() {
			printf("Program B\\n");
			return 2;
		}
	`;

	const sourceC = await tg.file`
		#include <stdio.h>
		int main() {
			printf("Program C\\n");
			return 3;
		}
	`;

	const output = await std
		.build(std.shBootstrap`
		set -x
		# Compile three separate executables with debug symbols.
		cc -g -o progA -xc ${sourceA}
		cc -g -o progB -xc ${sourceB}
		cc -g -o progC -xc ${sourceC}
		ln -s progC progC-link
		# Try to strip all three files in one invocation, naming one through a symlink.
	  strip progA progB progC-link
		test "$(readlink progC-link)" = progC
		# Move them to output.
		mkdir -p ${tg.output}
		mv progA ${tg.output}/progA
		mv progB ${tg.output}/progB
		mv progC ${tg.output}/progC`)
		.env(
			std.env.compose(toolchain, {
				TANGRAM_STRIP_TRACING: "tgstrip=trace",
			}),
		)
		.then(tg.Directory.expect);

	// Assert that each output file is still a valid Tangram wrapper with a manifest.
	const progA = await output.get("progA").then(tg.File.expect);
	const manifestA = await std.wrap.Manifest.read(progA);
	tg.assert(manifestA !== undefined, "progA should have a manifest");

	const progB = await output.get("progB").then(tg.File.expect);
	const manifestB = await std.wrap.Manifest.read(progB);
	tg.assert(manifestB !== undefined, "progB should have a manifest");

	const progC = await output.get("progC").then(tg.File.expect);
	const manifestC = await std.wrap.Manifest.read(progC);
	tg.assert(manifestC !== undefined, "progC should have a manifest");

	return output;
}

/** Test that TGLD discovers transitive dependencies when only the top-level library is explicitly linked. This mirrors the ncurses case where multiple libraries are in the same directory, but only one is explicitly linked. This test would catch the bug where TGLD returns early before analyzing libraries for their dependencies. */
export async function testTransitiveDiscovery(target?: string) {
	const host = std.triple.host();
	const targetTriple = target ?? bootstrap.toolchainTriple(host);
	const compiler = target ? `${target}-cc` : "cc";
	const sdkArg = target ? { host, target } : undefined;
	const testSDK = target
		? await sdk.sdk(...(sdkArg !== undefined ? [sdkArg] : []))
		: await bootstrap.sdk();
	const os = std.triple.os(targetTriple);
	const dylibExt = os === "darwin" ? "dylib" : "so";

	// Create bottom library with no dependencies.
	const bottomSource = await tg.file`
		const char* getBottomMessage() {
			return "Hello from bottom library!";
		}
	`;
	let bottom = await makeShared({
		libName: "libbottom",
		sdk: testSDK,
		source: bottomSource,
		...(target !== undefined ? { target } : {}),
	});

	// Create top library that depends on bottom, linking against the same directory.
	const topSource = await tg.file`
		#include <stdio.h>
		extern const char* getBottomMessage();
		void printFromTop() {
			printf("%s\\n", getBottomMessage());
		}
	`;
	let top = await makeShared({
		flags: [tg`-L${bottom}/lib`, "-lbottom"],
		libName: "libtop",
		sdk: testSDK,
		source: topSource,
		...(target !== undefined ? { target } : {}),
	});

	// Combine both libraries into a single directory.
	const combined = await tg.directory({
		lib: tg.directory({
			[`libbottom.${dylibExt}`]: bottom
				.get(`lib/libbottom.${dylibExt}`)
				.then(tg.File.expect),
			[`libtop.${dylibExt}`]: top
				.get(`lib/libtop.${dylibExt}`)
				.then(tg.File.expect),
		}),
	});

	// Create main executable that ONLY links against top library.
	const mainSource = await tg.file`
		extern void printFromTop();
		int main() {
			printFromTop();
			return 0;
		}
	`;

	// Link only against top - provide only ONE library path containing both libraries.
	// TGLD must discover bottom by analyzing top's dependencies.
	// On Linux, we need -rpath-link to help the linker find transitive dependencies at link time.
	const rpathLink = os === "linux" ? tg`-Wl,-rpath-link,${combined}/lib` : "";
	// Native outputs must run before the build returns and checks out their dependencies.
	const runInBuild = std.assert.canRun(targetTriple) ? tg`${tg.output}` : "";
	const output = await std
		.build(
			(target
				? std.sh
				: std.shBootstrap)`set -x && ${compiler} -v -L${combined}/lib ${rpathLink} -ltop -xc ${mainSource} -o ${tg.output}
			${runInBuild}`,
		)
		.env(
			std.env.compose(testSDK, {
				TANGRAM_LINKER_TRACING: "tgld=trace",
				TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: "isolate",
			}),
		)
		.then(tg.File.expect);

	// Verify the manifest includes both libraries.
	const manifest = await std.wrap.Manifest.read(output);
	tg.assert(manifest !== undefined);
	const interpreter = manifest.interpreter;
	tg.assert(interpreter !== undefined);
	const expectedInterpreterKind =
		os === "darwin"
			? "dyld"
			: std.triple.environment(targetTriple) === "musl"
				? "ld-musl"
				: "ld-linux";
	tg.assert(
		interpreter.kind === expectedInterpreterKind,
		`expected ${expectedInterpreterKind}, got ${interpreter.kind}`,
	);
	const libraryPaths = interpreter.libraryPaths;
	tg.assert(libraryPaths !== undefined);

	// With isolate mode, we should get separate directories for each library.
	// On Linux, we also have libc.
	const expectedNumLibraryPaths = os === "linux" ? 3 : 2;
	tg.assert(
		libraryPaths.length === expectedNumLibraryPaths,
		`Expected ${expectedNumLibraryPaths} library paths but got ${libraryPaths.length}`,
	);

	// Verify the executable runs correctly.
	if (std.assert.canRun(targetTriple)) {
		await std.assert.stdoutIncludes(output, "Hello from bottom library!");
	}
	if (target === undefined) {
		// Zero depth stops discovery, and explicit false disables missing-library rejection.
		const limited = await std
			.build(std.shBootstrap`
			cc -L${combined}/lib ${rpathLink} -ltop -xc ${mainSource} -o ${tg.output} -Wl,--tg-linker-library-search-depth=0 -Wl,--tg-linker-disallow-missing-libraries=false
		`)
			.env(testSDK, { TANGRAM_LINKER_DISALLOW_MISSING_LIBRARIES: "true" })
			.then(tg.File.expect);
		const limitedManifest = await wrap.Manifest.read(limited);
		tg.assert(
			limitedManifest?.interpreter !== undefined &&
				"libraryPaths" in limitedManifest.interpreter &&
				limitedManifest.interpreter.libraryPaths?.length === 0,
		);
		const rejected = await std
			.build(std.shBootstrap`
			if cc -L${combined}/lib ${rpathLink} -ltop -xc ${mainSource} -o rejected -Wl,--tangram-linker-library-search-depth=0 -Wl,--tg-linker-disallow-missing-libraries > /dev/null 2> ${tg.output}; then exit 1; fi
		`)
			.env(testSDK)
			.then(tg.File.expect);
		tg.assert(
			(await rejected.text).includes("could not find required libraries"),
		);
		// The none strategy retains input paths and bypasses missing-library verification.
		const retained = await std
			.build(std.shBootstrap`
			cc -L${combined}/lib ${rpathLink} -ltop -xc ${mainSource} -o ${tg.output} -Wl,--tg-linker-library-path-strategy=NONE -Wl,--tg-linker-library-search-depth=0 -Wl,--tg-linker-disallow-missing-libraries
		`)
			.env(testSDK, { TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: "isolate" })
			.then(tg.File.expect);
		await std.assert.stdoutIncludes(retained, "Hello from bottom library!");
	}

	return true;
}

/** Check that directly linked libraries retain their private runtime dependencies after the build directory is gone. */
export async function testTransitiveDirect(
	strategy: Exclude<OptLevel, "none"> = "filter",
) {
	const toolchain = await bootstrap.sdk();
	const os = std.triple.os(std.triple.host());
	const extension = os === "darwin" ? "dylib" : "so";
	const nameFlag = os === "darwin" ? "install_name" : "soname";
	const namePrefix = os === "darwin" ? "@rpath/" : "";
	// Let the loader resolve the private dependency without adding its directory to the linker's search paths.
	const linkFlags = os === "linux" ? "-Wl,--allow-shlib-undefined" : "";
	const source = await tg.directory({
		"greeting.c": tg.file(
			'const char *greeting(void) { return "hello from a private dependency"; }\n',
		),
		"main.c": tg.file(
			"void message(void);\nint main(void) { message(); return 0; }\n",
		),
		"message.c": tg.file(
			"#include <stdio.h>\nconst char *greeting(void);\nvoid message(void) { puts(greeting()); }\n",
		),
		"override.c": tg.file(
			'const char *greeting(void) { return "hello from an explicit search path"; }\n',
		),
	});
	for (const greetingDirectory of ["message", "greeting"]) {
		const output = await std
			.build(std.shBootstrap`
			mkdir -p message ${greetingDirectory} override ${tg.output}
			cc -fPIC -shared ${source}/greeting.c -Wl,-${nameFlag},${namePrefix}libgreeting.${extension} -o ${greetingDirectory}/libgreeting.${extension}
			cc -fPIC -shared ${source}/message.c ${greetingDirectory}/libgreeting.${extension} -Wl,-${nameFlag},${namePrefix}libmessage.${extension} -Wl,-rpath,$PWD/${greetingDirectory} -o message/libmessage.${extension}
			cc ${source}/main.c message/libmessage.${extension} ${linkFlags} -o ${tg.output}/program
			cc -fPIC -shared ${source}/override.c -Wl,-${nameFlag},${namePrefix}libgreeting.${extension} -o override/libgreeting.${extension}
			cc ${source}/main.c message/libmessage.${extension} ${linkFlags} -Loverride -o ${tg.output}/override
		`)
			.env(toolchain, { TANGRAM_LINKER_LIBRARY_PATH_STRATEGY: strategy })
			.then(tg.Directory.expect);
		// Run in a fresh process so the temporary RPATH cannot supply the missing library.
		await std.assert.stdoutIncludes(
			output.get("program").then(tg.File.expect),
			"hello from a private dependency",
		);
		await std.assert.stdoutIncludes(
			output.get("override").then(tg.File.expect),
			"hello from an explicit search path",
		);
	}
	return true;
}

/** Measure the per-link overhead of the linker proxy the way a configure script exercises it. The
 * gap between the passthrough and full proxy figures is the proxy's own cost. Not part of `test`,
 * because it reports timings rather than asserting. */
export async function benchLdProxy() {
	const buildToolchain = await bootstrap.sdk();
	const source = await tg.file`
		#include <stdio.h>
		int main() {
			printf("hello\\n");
			return 0;
		}`;

	return await std
		.build(std.shBootstrap`
		set -e
		cp ${source} conftest.c

		# A real configure links a distinct binary every time, so repeating one identical link would
		# measure a warm cache rather than the proxy. These variants mint a unique translation unit
		# per iteration; the fixed_* ones keep the identical-input case for comparison, and the gap
		# between the two is how much of the cost caching is currently hiding.
		uniq_src() {
			printf 'int marker_%s(void){return %s;}\nint main(void){return 0;}\n' "$1" "$1" > "u_$1.c"
		}
		uniq_compile()     { uniq_src "$1"; cc -c "u_$1.c" -o "u_$1.o"; }
		uniq_passthrough() { uniq_src "$1"; cc "u_$1.c" -o "u_$1.bin" -Wl,--tangram-linker-passthrough; }
		uniq_full()        { uniq_src "$1"; cc "u_$1.c" -o "u_$1.bin"; }
		fixed_passthrough() { cc conftest.o -o conftest -Wl,--tangram-linker-passthrough; }
		fixed_full()        { cc conftest.o -o conftest; }

		# The build shell is POSIX sh, so time whole seconds over as many iterations as fit in the
		# window rather than relying on sub-second formats it does not implement.
		bench() {
			label="$1"
			fn="$2"
			start=$(date +%s)
			n=0
			while [ $(( $(date +%s) - start )) -lt 6 ]; do
				n=$(( n + 1 ))
				"$fn" "$n" >/dev/null 2>&1 || true
			done
			elapsed=$(( $(date +%s) - start ))
			echo "$label: $(( elapsed * 1000 / n )) ms/iter ($n iters in \${elapsed}s)"
		}

		# Fail loudly if the toolchain cannot do the thing at all, rather than benchmarking errors.
		uniq_full 0
		cc -c conftest.c -o conftest.o

		bench "compile only, unique       " uniq_compile
		bench "compile+link, passthrough  " uniq_passthrough
		bench "compile+link, full proxy   " uniq_full
		bench "link only, fixed input     " fixed_full
		bench "link only, fixed, passthru " fixed_passthrough

		echo "=== one traced link ==="
		TANGRAM_LINKER_TRACING=tgld=trace,tangram_std=trace cc conftest.o -o conftest 2>&1 | tail -200

		echo done > ${tg.output}
	`)
		.env(std.env.compose(buildToolchain))
		.then(tg.File.expect);
}
