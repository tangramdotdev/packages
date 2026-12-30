import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };

import * as bzip2 from "bzip2" with { source: "../bzip2" };
import * as libffi from "libffi" with { source: "../libffi.tg.ts" };
import * as libxcrypt from "libxcrypt" with { source: "../libxcrypt.tg.ts" };
import * as mpdecimal from "mpdecimal" with { source: "../mpdecimal.tg.ts" };
import * as ncurses from "ncurses" with { source: "../ncurses.tg.ts" };
import * as openssl from "openssl" with { source: "../openssl.tg.ts" };
import * as readline from "readline" with { source: "../readline.tg.ts" };
import * as sqlite from "sqlite" with { source: "../sqlite.tg.ts" };
import * as zlib from "zlib-ng" with { source: "../zlib-ng.tg.ts" };
import * as zstd from "zstd" with { source: "../zstd.tg.ts" };

import * as requirements from "./requirements.tg.ts";
import getpathPatch from "./getpath-skip-executable-pth.patch" with { type: "file" };
export { requirements };

/** Version metadata for each supported Python version. */
export const versions = {
	"3.13": {
		version: "3.13.15",
		checksum:
			"sha256:1e66a7945a48390ee4c2a4268a0e4185884059a13c4aab6d148aa208deea4a76",
	},
	"3.14": {
		version: "3.14.8",
		checksum:
			"sha256:c2215904f02b175596dc49351585104f4bc20341e1c47378b26a2c274360ce73",
	},
	"3.15": {
		version: "3.15.3",
		checksum:
			"sha256:56662f9aa410e0477977b21dcda5f81884e5e0083c915e7259d2f4ccde4fb1a8",
	},
} as const;

/** The default Python version. */
export const defaultVersion = "3.15" as const;

/** Package metadata for python (uses default version). */
export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://www.python.org/",
	name: "python",
	license: "Python Software Foundation License",
	repository: "https://github.com/python/cpython",
	run: "python3",
	version: "3.15.3",
	tag: `python/3.15.3`,
};

/** Return the MAJ.MIN version of python, used by some installation scripts. */
export function versionString(version?: string) {
	const versionToUse = version ?? metadata.version;
	const [maj, min, ..._] = versionToUse.split(".");
	return `${maj}.${min}`;
}

export type SourceArg = std.args.Execution & {
	env?: std.env.Arg | null;
	pythonVersion?: keyof typeof versions;
};

/** Return the source code for the specified Python version. */
export async function source(
	...args: tg.Args<SourceArg>
): Promise<tg.Directory> {
	const options = await std.packages.applyArgs<SourceArg>(...args);
	const versionKey = options.pythonVersion ?? defaultVersion;
	const { version, checksum } = versions[versionKey];
	const extension = ".tar.xz";
	const base = `https://www.python.org/ftp/python/${version}`;
	const name = "Python";
	// Patch getpath to skip an executable `._pth` candidate, because the store resolves `<id>._pth` to the interpreter itself when Python runs from a path such as `fil_<id>`.
	return await std.download
		.extractArchive({ checksum, base, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap)
		.then((source) => std.patch(source, getpathPatch, options));
}

export function deps() {
	return std.deps({
		bzip2: bzip2.self,
		libffi: libffi.self,
		libxcrypt: libxcrypt.self,
		mpdecimal: mpdecimal.self,
		ncurses: ncurses.self,
		openssl: openssl.self,
		readline: readline.self,
		sqlite: sqlite.self,
		zlib: zlib.self,
		zstd: zstd.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;

		/** Optional set of requirements, either as a requirements.txt file or as a string passed to pip install.
		 *
		 * Hashes are required!
		 */
		requirements?: requirements.Arg;

		/** Additional tools used only to install the requirements. */
		requirementsEnv?: std.env.Arg;

		/** The Python version to build. Defaults to the latest version. */
		pythonVersion?: keyof typeof versions;

		/** Whether to configure with `--enable-optimizations`, which builds with profile-guided optimization. Default: true. */
		enableOptimizations?: boolean;
	};

/** Build and create a python environment. */
export async function self(...args: tg.Args<Arg>) {
	// Extract custom options first.
	const { config, ...customOptions } = await tg.Args.apply<
		Arg,
		tg.ValueOrMaybeMutationMap<Arg>,
		Arg
	>({
		args,
		map: (arg) => arg,
		reduce: {
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			requirementsEnv: (a, b) => std.env.compose(a ?? null, b ?? null),
		},
	});
	const {
		enableOptimizations: enableOptimizations_,
		pythonVersion,
		requirements: requirementsArg,
	} = customOptions;

	// Determine the Python version to use.
	const versionKey = pythonVersion ?? defaultVersion;
	const pythonVersionString = versions[versionKey].version;

	const host = customOptions.host ?? std.triple.host();
	const build = customOptions.build ?? host;
	const os = std.triple.os(host);

	const enableOptimizations = enableOptimizations_ ?? true;

	// Get individual artifacts for libraryPaths wrapping.
	const artifacts = await std.deps.artifacts(deps, {
		...customOptions,
		build,
		host,
	});

	// Build configure args.
	const configureArgs: Array<string> = [];
	if (enableOptimizations) {
		configureArgs.push("--enable-optimizations");
	}

	const makeArgs: Array<string> = [];
	if (os === "darwin") {
		configureArgs.push(
			"DYLD_FALLBACK_LIBRARY_PATH=${DYLD_FALLBACK_LIBRARY_PATH:-}",
			"ax_cv_c_float_words_bigendian=no",
		);
		makeArgs.push(
			"RUNSHARED=DYLD_FALLBACK_LIBRARY_PATH=${DYLD_FALLBACK_LIBRARY_PATH:-}",
		);
		// Skip the profiling test that runs `/usr/bin/defaults`, which the sandbox does not allow, because a failed test fails the profiling run and the build.
		if (enableOptimizations) {
			configureArgs.push(
				"'PROFILE_TASK=-m test --pgo --timeout=$(TESTTIMEOUT) --ignore test_strftime_invalid_format'",
			);
		}
	}

	const options = await std.autotools.arg(
		{
			source: customOptions.source ?? (await source(customOptions)),
			// Build in a copy of the source when optimizing, because the tests that the profiling run executes remove files beside the modules in the source's `Lib` directory.
			buildInTree: enableOptimizations,
			deps,
			opt: "3",
			setRuntimeLibraryPath: !customOptions.bootstrap,
			phases: {
				configure: { args: configureArgs },
				build: { args: makeArgs },
				install: { args: makeArgs },
			},
		},
		...args,
	);
	const { config: _, ...arg }: typeof options & Pick<Arg, "config"> = options;

	const output = await std.autotools.build(arg);
	const installOptions = {
		...arg,
		env: std.env.compose(
			customOptions.requirementsEnv ?? null,
			arg.env ?? null,
		),
	};
	if (arg.bootstrap) {
		if (!requirementsArg) return output;
		return tg.directory(
			output,
			requirements.install(output, requirementsArg, installOptions),
		);
	}

	// The python interpreter does not itself depend on these libraries, but submodules do. As a result, they were not automatically added during compilation. Explicitly add all the required library paths to the interpreter wrapper, and preserve them so that filtering does not drop libraries the interpreter itself does not need.
	const libraryPaths: Array<std.wrap.LibraryPath> = [];
	for (const dir of [
		artifacts.libffi,
		artifacts.mpdecimal,
		artifacts.openssl,
		artifacts.zlib,
		artifacts.zstd,
	]) {
		if (dir === undefined) {
			continue;
		}
		const path = await dir.get("lib").then(tg.Directory.expect);
		libraryPaths.push({ path, preserve: true });
	}

	// Extension modules from manylinux wheels carry DT_NEEDED entries for libraries glibc has since absorbed into libc, such as libpthread.so.0. Those stubs live in the toolchain's libc directory, which the interpreter itself never references, so add it explicitly.
	if (os === "linux") {
		const { libDir } = await std.sdk.toolchainComponents({
			env: await std.env.compose(
				await std.sdk({ host, ...std.args.optional("sdk", customOptions.sdk) }),
			),
			host,
		});
		libraryPaths.push({ path: libDir, preserve: true });
	}

	const pythonInterpreter = await std.wrap(
		tg.symlink(tg`${output}/bin/python${versionString(pythonVersionString)}`),
		{
			env: { PYTHONHOME: output },
			libraryPaths,
		},
	);

	let python: PromiseLike<tg.Directory> = wrapScripts(
		pythonInterpreter,
		null,
		output,
		pythonVersionString,
	);

	// When pip3 installs a python script it writes the absolute path of the python interpreter on the shebang line. We force it to be /usr/bin/env python3.
	python = tg.directory(python, {
		["bin/pip3"]: std.wrap(tg.File.expect(await output.get("bin/pip3")), {
			interpreter: pythonInterpreter,
			args: ["--python", pythonInterpreter],
		}),
	});

	python = tg.directory(python, {
		["bin/pip"]: tg.symlink("pip3"),
		["bin/python"]: tg.symlink("python3"),
		["bin/python3"]: tg.symlink(`python${versionString(pythonVersionString)}`),
		[`bin/python${versionString(pythonVersionString)}`]: pythonInterpreter,
	});

	if (requirementsArg) {
		const deps = requirements.install(python, requirementsArg, installOptions);
		python = tg.directory(python, deps);
	}
	if (config === undefined) return python;

	return tg.directory(python, {
		[`bin/python${versionString(pythonVersionString)}`]: std.wrap(
			pythonInterpreter,
			{
				env: { PYTHONSTARTUP: tg.Mutation.setIfUnset(tg.file(config)) },
				host,
			},
		),
	});
}

export default self;

/** Locate the installed modules relative to the checked-out launcher. */
function hostScript(body: string) {
	return tg.file(
		`#!/usr/bin/env python3
import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.realpath(__file__)), "../lib/python3/site-packages"))
${body}
`,
		{ executable: true },
	);
}

/** Internal: wrap a directory containing a /bin subdirectory with python scripts. */
export async function wrapScripts(
	pythonInterpreter: tg.Symlink | tg.File | undefined,
	pythonPath: tg.Template.Arg,
	artifact: tg.Directory,
	pythonVersionStr?: string,
) {
	const scripts = [];
	let interpreterId;
	if (pythonInterpreter instanceof tg.File) {
		interpreterId = pythonInterpreter.id;
	} else if (pythonInterpreter) {
		const pythonInterpreterTarget = await pythonInterpreter.resolve();
		if (pythonInterpreterTarget instanceof tg.File) {
			interpreterId = pythonInterpreterTarget.id;
		}
	}

	const bin = tg.Directory.expect(await artifact.get("bin"));
	for await (const [filename, file] of bin) {
		if (file instanceof tg.File && (await file.executable)) {
			const metadata = await std.file.executableMetadata(file);
			if (isPythonScript(metadata, interpreterId, pythonVersionStr)) {
				scripts.push(filename);
			}
		}
	}

	for (const script of scripts) {
		const executable = (await bin.get(script)) as tg.File;
		if (!pythonInterpreter) {
			artifact = await tg.directory(artifact, {
				[`bin/${script}`]: hostScript(
					(await executable.text).split("\n").slice(1).join("\n"),
				),
			});
			continue;
		}
		artifact = await tg.directory(artifact, {
			[`bin/${script}`]: std.wrap(executable, {
				interpreter: pythonInterpreter,
				env: {
					PYTHONPATH: tg.Mutation.suffix(pythonPath, ":"),
				},
			}),
		});
	}

	return artifact;
}

function isPythonScript(
	metadata: std.file.ExecutableMetadata,
	knownId?: string,
	pythonVersionStr?: string,
): boolean {
	if (metadata.format === "shebang") {
		const interpreter = metadata.interpreter;
		const versionSuffix = pythonVersionStr
			? versionString(pythonVersionStr)
			: versionString();
		const recognizedNames = ["python3", "python", `python${versionSuffix}`];
		if (knownId !== undefined) {
			recognizedNames.push(knownId);
		}
		return recognizedNames.find((i) => interpreter.includes(i)) !== undefined;
	} else {
		return false;
	}
}

/** Wrap a Python virtual environment directory to make its scripts executable.
 *
 * This function takes a venv directory created with `python -m venv` and wraps
 * all the scripts in its bin/ directory so they can be executed properly. This
 * includes setting the correct interpreter and PYTHONHOME environment variable.
 */
export async function wrapVenv(
	venvDir: tg.Directory,
	pythonVersionStr?: string,
): Promise<tg.Directory> {
	const venvBin = await venvDir.get("bin").then(tg.Directory.expect);

	// Find the python interpreter in the venv.
	const versionSuffix = pythonVersionStr
		? versionString(pythonVersionStr)
		: versionString();
	const venvPythonInterpreter = await venvBin
		.get(`python${versionSuffix}`)
		.then(tg.File.expect);

	// Wrap all executable scripts in the venv's bin directory.
	let wrappedBin = await tg.directory();
	for await (const [name, artifact] of venvBin) {
		if (artifact instanceof tg.File && (await artifact.executable)) {
			const metadata = await std.file.executableMetadata(artifact);
			// If it is a shebang script, wrap it with the venv's python interpreter.
			if (metadata.format === "shebang") {
				wrappedBin = await tg.directory(wrappedBin, {
					[name]: std.wrap(artifact, {
						interpreter: venvPythonInterpreter,
						env: {
							PYTHONHOME: venvDir,
						},
					}),
				});
			} else {
				// Keep non-shebang files as-is.
				wrappedBin = await tg.directory(wrappedBin, {
					[name]: artifact,
				});
			}
		} else {
			// Keep non-executable files and symlinks as-is.
			wrappedBin = await tg.directory(wrappedBin, {
				[name]: artifact,
			});
		}
	}

	// Replace the venv's bin directory with the wrapped version.
	return tg.directory(venvDir, {
		bin: wrappedBin,
	});
}

export type BuildArg = std.args.Execution & {
	/** The machine this package will build on. */
	build?: string;

	/** Additional environment to include. */
	env?: std.env.Arg;

	/** The machine this package produces binaries for. */
	host?: string;

	/** An optional pyproject.toml. */
	pyprojectToml?: tg.File;
	run?: string;

	/** The source directory. */
	source: tg.Directory;

	/** Optional overrides to the python environment. */
	python?: Arg;

	/** Optional version override. Used for dist-info when the pyproject.toml uses dynamic versioning. */
	version?: string;
};

/** Look up a supplied interpreter before falling back to the host at launch time. */
export type InterpreterArg = std.args.Execution & {
	env?: std.env.Arg | null;
	build?: string;
	host?: string;
	python?: Arg;
};

export async function interpreter(...args: tg.Args<InterpreterArg>) {
	const arg = await tg.Args.apply<
		InterpreterArg,
		tg.ValueOrMaybeMutationMap<InterpreterArg>,
		InterpreterArg
	>({
		args,
		map: (arg) => arg,
		reduce: {
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			python: "merge",
		},
	});
	if (arg.bootstrap)
		return std.env.whichArtifact({
			env: std.env.compose(arg.env ?? null),
			name: "python3",
		});
	return self(arg.python ?? {}, {
		...std.args.optional("build", arg.build),
		...std.args.optional("host", arg.host),
		...std.args.optional("env", arg.env),
		...std.args.optional("sandbox", arg.sandbox),
	});
}

export async function build(...args: tg.Args<BuildArg>) {
	const options = await tg.Args.apply<
		BuildArg,
		tg.ValueOrMaybeMutationMap<BuildArg>,
		BuildArg
	>({
		args,
		map: (arg) => arg,
		reduce: {
			source: "set",
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			python: "merge",
		},
	});
	return std.directory.withRun(buildProject(options), options.run);
}

async function buildProject(arg: BuildArg) {
	const {
		bootstrap,
		sandbox,
		build: buildTriple_,
		env,
		host: host_,
		python: pythonArg,
		pyprojectToml: pyprojectToml_,
		source,
		version: versionOverride,
	} = arg;
	const host = host_ ?? std.triple.host();
	const buildTriple = buildTriple_ ?? host;

	tg.assert(source, "Must specify a source directory.");

	// Build the base python environment.
	const options = {
		build: buildTriple,
		host,
		env: env ?? null,
		bootstrap: bootstrap ?? false,
		sandbox: sandbox ?? true,
		...std.args.optional("python", pythonArg),
	};
	const runtime = await interpreter(options);
	let baseEnv = runtime ?? (await tg.directory());
	if (bootstrap && pythonArg?.requirements) {
		baseEnv = await tg.directory(
			baseEnv,
			requirements.install(runtime, pythonArg.requirements, {
				...options,
				env: std.env.compose(pythonArg.requirementsEnv ?? null, options.env),
			}),
		);
	}

	const pyprojectTomlFile =
		pyprojectToml_ ?? (await source.tryGet("pyproject.toml"));
	if (!pyprojectTomlFile) {
		// Older projects declare their entry points in setup.cfg or setup.py.
		const project = await setup(source, options, baseEnv);
		const output = await tg.directory(baseEnv, project);
		return wrapScripts(
			runtime ? await tg.symlink(tg`${runtime}/bin/python3`) : undefined,
			await tg`${output}/lib/python3/site-packages`,
			output,
		);
	}
	tg.File.assert(pyprojectTomlFile);
	const pyprojectToml = tg.encoding.toml.decode(
		await pyprojectTomlFile.text,
	) as PyProjectToml;

	// Add the source directory to the python environment.
	const name = pyprojectToml.project?.name?.toLowerCase();
	if (!name) {
		throw new Error("Invalid pyproject.toml: missing 'project.name'.");
	}

	// Determine where the package source is located.
	// Try src/${name} first (PEP 517/518 src-layout), then fall back to ${name} (flat layout).
	let packageDir: tg.Directory;
	const srcLayoutPath = await source.tryGet(`src/${name}`);
	if (srcLayoutPath) {
		packageDir = tg.Directory.expect(srcLayoutPath);
	} else {
		const flatLayoutPath = await source.tryGet(name);
		if (!flatLayoutPath) {
			throw new Error(
				`Could not locate package source at ${name} or src/${name}`,
			);
		}
		packageDir = tg.Directory.expect(flatLayoutPath);
	}

	// Merge the package source with any existing package directory in site-packages.
	// This handles namespace packages (e.g. poetry.core from poetry-core coexisting with poetry from source).
	const existingPackage = await baseEnv.tryGet(
		`lib/python3/site-packages/${name}`,
	);
	const mergedPackage =
		existingPackage instanceof tg.Directory
			? tg.directory(existingPackage, packageDir)
			: packageDir;

	// Construct the python environment with the package source and dist-info metadata.
	const version = versionOverride ?? pyprojectToml.project?.version;
	const sitePackages: Record<string, tg.Unresolved<tg.Artifact>> = {
		[name]: mergedPackage,
	};
	// Generate dist-info metadata so importlib.metadata can find the package.
	if (version) {
		sitePackages[`${name}-${version}.dist-info`] = tg.directory({
			METADATA: tg.file(
				`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`,
			),
		});
	}
	const pythonArtifact = await tg.directory(baseEnv, {
		["lib/python3/site-packages"]: sitePackages,
	});

	if (!runtime) {
		const bin = await generateScripts(undefined, pyprojectToml);
		return tg.directory(pythonArtifact, {
			bin: tg.directory(
				await pythonArtifact
					.tryGet("bin")
					.then((entry) =>
						entry instanceof tg.Directory ? entry : tg.directory(),
					),
				bin,
			),
		});
	}

	// Create the bin directory by symlinking in the python artifacts.
	const pythonBins = tg.Directory.expect(await pythonArtifact.get("bin"));
	let binDir = tg.directory();
	for await (const [name, _] of pythonBins) {
		binDir = tg.directory(binDir, {
			[name]: tg.symlink(tg`${pythonArtifact}/bin/${name}`),
		});
	}

	// Generate/wrap the scripts as necessary.
	const scripts = generateScripts(pythonArtifact, pyprojectToml);
	binDir = tg.directory(binDir, scripts);

	// Return the built artifact containing the python environment pointed to via symlinks and the wrapped bins.
	const output = tg.directory({
		bin: binDir,
		"lib/site-packages/python3": tg.symlink(
			tg`${pythonArtifact}/lib/python3/site-packages`,
		),
	});

	return output;
}

/** Install a setuptools project with the selected Python and no implicit pip downloads. */
async function setup(
	source: tg.Directory,
	options: std.args.Execution & { env: std.env.Arg | null },
	runtime: tg.Directory,
) {
	if (!(await source.tryGet("setup.py"))) {
		tg.assert(
			await source.tryGet("setup.cfg"),
			"The project requires a pyproject.toml, setup.cfg or setup.py file.",
		);
		source = await tg.directory(source, {
			"setup.py": tg.file("from setuptools import setup\nsetup()\n"),
		});
	}
	const backend = options.bootstrap
		? null
		: {
				PYTHONPATH: tg.Mutation.prefix(
					std.download.extractArchive({
						url: "https://files.pythonhosted.org/packages/a3/dc/17031897dae0efacfea57dfd3a82fdd2a2aeb58e0ff71b77b87e44edc772/setuptools-80.9.0-py3-none-any.whl",
						checksum:
							"sha256:062d34222ad13e0cc312a4c02d73f059e86a4acbfbdea8f8f76b28c99f306922",
					}),
					":",
				),
			};
	return std.phases
		.run({
			...std.args.optional("bootstrap", options.bootstrap),
			...std.args.optional("sandbox", options.sandbox),
			env: std.env.compose(runtime, backend, options.env),
			phases: {
				prepare: tg`cp -R ${source} project
				chmod -R u+w project
				cd project`,
				build: tg`site="$TANGRAM_OUTPUT/lib/python3/site-packages"
				python3 -m pip install --no-index --no-deps --no-build-isolation --no-compile --target "$site" .`,
				install:
					'if [ -d "$site/bin" ]; then mv "$site/bin" "$TANGRAM_OUTPUT/bin"; else mkdir -p "$TANGRAM_OUTPUT/bin"; fi',
			},
		})
		.then(tg.Directory.expect);
}

type PyProjectToml = {
	project?: {
		name: string;
		version?: string;
		scripts?: Record<string, string>;
		console_scripts?: Record<string, string>;
		"entry-points"?: Record<string, string>;
	};
};

/** Given a parsed pyproject.toml, generate a directory of scripts corresponding to the configuration's scripts, entry-points, or console_scripts configuration. */
export function generateScripts(
	pythonArtifact: tg.Directory | undefined,
	pyproject?: PyProjectToml,
	pythonVersionStr?: string,
) {
	// Make sure that there is a [project] field in the pyproject.toml.
	const project = pyproject?.project;
	if (!project) {
		throw new Error("Expected a project metadata table.");
	}

	// Collect the entrypoints.
	const entrypoints = project["entry-points"];
	const scripts = project.scripts;
	const consoleScripts = project.console_scripts;

	// Validate the pyproject.toml, which requires only one entry for entry-points, scripts, or console_scripts.
	if (
		(scripts && entrypoints) ||
		(scripts && consoleScripts) ||
		(entrypoints && consoleScripts)
	) {
		throw new Error("Conflicting fields in pyproject.toml.");
	}

	// Collect the targets that we're wrapping.
	const targets = entrypoints ?? scripts ?? consoleScripts ?? {};
	let bin = tg.directory();
	for (const [name, reference] of Object.entries(targets)) {
		// The syntax for an entrypoint is <import specifier>:<attribute>.
		const [object, attribute] = reference.split(":");
		tg.assert(object);
		tg.assert(attribute);

		// Generate a python script that will run.
		if (!pythonArtifact) {
			bin = tg.directory(bin, {
				[name]: hostScript(
					`from ${object} import ${attribute}\nsys.exit(${attribute}())`,
				),
			});
			continue;
		}
		const script = tg.file`
			# Generated by tangram://python
			import sys
			from ${object} import ${attribute}
			sys.exit(${attribute}())`;

		// Wrap the script.
		bin = tg.directory(bin, {
			[name]: std.wrap({
				executable: script,
				interpreter: tg.symlink(tg`${pythonArtifact}/bin/python3`),
				env: {
					PYTHONPATH: tg`${pythonArtifact}/lib/python3/site-packages`,
				},
			}),
		});
	}

	return bin;
}

/** Run tests for a specific Python version. */
async function testVersion(pythonVersion?: keyof typeof versions) {
	const versionKey = pythonVersion ?? defaultVersion;
	const versionInfo = versions[versionKey];
	console.log(`Testing Python ${versionInfo.version}...`);

	const pythonEnv = self({
		...(pythonVersion && { pythonVersion }),
	});

	const helloOutput =
		await $`set -x && python -c 'print("Hello, world!")' > ${tg.output}`
			.env(pythonEnv)
			.then(tg.File.expect)
			.then((f) => f.text)
			.then((t) => t.trim());
	tg.assert(
		helloOutput === "Hello, world!",
		`could not run a simple python script with version ${versionInfo.version}`,
	);

	const testImportZlibScript = tg.file`
try:
	import zlib
	print("zlib is successfully imported!")
	print(f"zlib version: {zlib.ZLIB_VERSION}")
except ImportError as e:
	print(f"Failed to import zlib: {str(e)}")`;
	const importZlibOutput =
		await $`set -x && python ${testImportZlibScript} > ${tg.output}`
			.env(pythonEnv)
			.then(tg.File.expect)
			.then((f) => f.text)
			.then((t) => t.trim());
	tg.assert(
		importZlibOutput.includes("zlib is successfully imported!"),
		`failed to import the zlib module with version ${versionInfo.version}`,
	);

	const pipVersionOutput = await $`set -x && pip3 --version > ${tg.output}`
		.env(pythonEnv)
		.then(tg.File.expect)
		.then((f) => f.text)
		.then((t) => t.trim());
	tg.assert(
		pipVersionOutput.includes("pip"),
		`failed to run pip3 with version ${versionInfo.version}`,
	);

	let venv = await $`set -x && python -m venv ${tg.output} --copies`
		.env(pythonEnv)
		.then(tg.Directory.expect);
	console.log(`venv for Python ${versionInfo.version}:`, venv.id);

	// Wrap the venv to make its scripts executable.
	venv = await wrapVenv(venv, versionInfo.version);

	// Test that the venv actually works by running python from it.
	const venvPython = await venv.get("bin/python3").then(tg.File.expect);
	const venvHelloOutput =
		await $`set -x && ${venvPython} -c 'print("Hello from venv!")' > ${tg.output}`
			.then(tg.File.expect)
			.then((f) => f.text)
			.then((t) => t.trim());
	tg.assert(
		venvHelloOutput === "Hello from venv!",
		`venv python could not run a simple script with version ${versionInfo.version}`,
	);

	// Test that pip is available and executable in the venv.
	const venvPip = await venv.get("bin/pip3").then(tg.File.expect);
	const venvPipVersionOutput =
		await $`set -x && ${venvPip} --version > ${tg.output}`
			.then(tg.File.expect)
			.then((f) => f.text)
			.then((t) => t.trim());
	tg.assert(
		venvPipVersionOutput.includes("pip"),
		`venv pip could not run with version ${versionInfo.version}`,
	);

	// Test that the venv can import standard library modules.
	const testImportScript = tg.file`
		import sys
		import os
		print(f"Python version: {sys.version}")
		print(f"Executable: {sys.executable}")
		print("Standard library imports work!")`;
	const venvImportOutput =
		await $`set -x && ${venvPython} ${testImportScript} > ${tg.output}`
			.then(tg.File.expect)
			.then((f) => f.text)
			.then((t) => t.trim());
	tg.assert(
		venvImportOutput.includes("Standard library imports work!"),
		`venv could not import standard library modules with version ${versionInfo.version}`,
	);

	console.log(`✓ Python ${versionInfo.version} tests passed`);
	return true;
}

/** Test the default Python version. */
export async function test() {
	await testBootstrapScripts();
	return await testVersion();
}

/** Test Python 3.13. */
export async function test313() {
	return await testVersion("3.13");
}

/** Test Python 3.14. */
export async function test314() {
	return await testVersion("3.14");
}

/** Run an installed script with the interpreter selected at launch and with an explicit interpreter. */
export async function testBootstrapScripts() {
	const source = await tg.directory({
		"pyproject.toml": tg.file(
			'[project]\nname = "example"\n[project.scripts]\nhello = "example:main"\n',
		),
		"example/__init__.py": tg.file('def main():\n    print("hello")\n'),
	});
	const tools = await self();
	const host = await build({ source, bootstrap: true });
	const supplied = await build({ source, bootstrap: true, env: tools });
	tg.assert(!(await host.tryGet("bin/python3")));
	const output = await std.build`${host}/bin/hello > ${tg.output}
		${supplied}/bin/hello >> ${tg.output}`
		.env(tools)
		.then(tg.File.expect);
	tg.assert((await output.text) === "hello\nhello\n");
	return true;
}
