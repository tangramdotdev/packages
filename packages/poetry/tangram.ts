import cmake from "cmake" with { source: "../cmake" };
import ninja from "ninja" with { source: "../ninja.tg.ts" };
import * as python from "python" with { source: "../python" };
import * as std from "std" with { source: "../std" };

import * as lockfile from "./lockfile.tg.ts";
import requirementsTxt from "./requirements.txt" with { type: "file" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://python-poetry.org",
	license: "MIT",
	name: "poetry",
	repository: "https://github.com/python-poetry/poetry",
	version: "2.4.1",
	tag: "poetry/2.4.1",
	provides: {
		binaries: ["poetry"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:189399b80347ecf908244b2564a7b1d92b648fa1fe2a204888f94a472fec0cac";
	const owner = "python-poetry";
	const repo = name;
	const tag = version;

	return std.download.fromGithub({
		owner,
		repo,
		tag,
		source: "release",
		version,
		checksum,
	});
}

export type Arg = std.args.BasePackageArg & {
	config?: tg.Directory.Arg;
	requirements?: tg.File;
};

/** Create an environment with poetry installed. */
export async function self(...args: tg.Args<Arg>) {
	const {
		build,
		config,
		host,
		requirements: requirements_,
		bootstrap,
		sandbox,
		env,
	} = await std.packages.applyArgs<Arg>(...args);
	const requirements = requirements_ ?? requirementsTxt;

	// Supply the build tools for RapidFuzz when pip selects a source distribution.
	const requirementsEnv = bootstrap
		? null
		: std.env.compose(cmake({ host: build }), ninja({ host: build }));

	const output = await python.build({
		build,
		host,
		source: await source(),
		...std.args.optional("bootstrap", bootstrap),
		...std.args.optional("sandbox", sandbox),
		...std.args.optional("env", env),
		python: { requirements, requirementsEnv },
	});
	if (config === undefined) return output;

	const poetry = await output.get("bin/poetry").then(tg.File.expect);
	return tg.directory(output, {
		"bin/poetry": std.wrap(poetry, {
			env: {
				POETRY_CONFIG_DIR: tg.Mutation.setIfUnset(tg.directory(config)),
			},
			host,
		}),
	});
}

export default self;

export type BuildArgs = std.args.Execution & {
	env?: std.env.Arg;
	run?: string;
	/** The source directory to build. */
	source: tg.Directory;

	/** The lockfile. Must contain hashes. */
	lockfile?: tg.File;

	/** The system to build upon. */
	build?: string;

	/** The system to compile for. */
	host?: string;

	/** Package names to exclude from lockfile requirements. */
	exclude?: Array<string>;

	/** Additional artifacts to include in site-packages. */
	sitePackages?: Record<string, tg.Artifact>;

	// TODO: groups, preferWheel vs sdist
};

/** Build a poetry project. */
export async function build(...args: tg.Args<BuildArgs>) {
	const options = await tg.Args.apply<
		BuildArgs,
		tg.ValueOrMaybeMutationMap<BuildArgs>,
		BuildArgs
	>({
		args,
		map: (arg) => arg,
		reduce: {
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			exclude: "append",
			sitePackages: "merge",
			source: "set",
		},
	});
	tg.assert(options.source, "provide a source directory");
	return std.directory.withRun(buildProject(options), options.run);
}

async function buildProject(args: BuildArgs) {
	const host = args.host ?? std.triple.host();
	const buildTriple = args.build ?? host;

	// Build a base python environment for requirements installation.
	const pythonArtifact = await python.interpreter({
		...args,
		build: buildTriple,
		host,
	});

	const poetryLock =
		args.lockfile ??
		(await args.source.get("poetry.lock").then(tg.File.expect));
	tg.assert(poetryLock, "could not locate poetry.lock");

	// Parse the lockfile into a requirements.txt.
	const requirements = await lockfile.requirements({
		lockFile: poetryLock,
		...(args.exclude !== undefined && { exclude: args.exclude }),
	});

	// Install the requirements specified by the poetry.lock file.
	const installedRequirements = await python.requirements.install(
		pythonArtifact,
		requirements,
		args,
	);

	// Read the pyproject.toml for poetry metadata.
	const pyprojectTomlFile = await args.source
		.get("pyproject.toml")
		.then(tg.File.expect);
	const pyprojectToml = tg.encoding.toml.decode(
		await pyprojectTomlFile.text,
	) as PoetryPyProjectToml;

	const poetryMeta = pyprojectToml.tool?.poetry;
	tg.assert(poetryMeta?.name, "Missing tool.poetry.name in pyproject.toml");

	const name = poetryMeta.name.toLowerCase().replaceAll("-", "_");
	const version = poetryMeta.version;

	// Determine the package source directory.
	// Check [tool.poetry.packages] first, then src/${name}, then ${name}.
	let packageDir: tg.Directory;
	if (poetryMeta.packages && poetryMeta.packages.length > 0) {
		const pkg = poetryMeta.packages[0];
		tg.assert(pkg, "Missing packages entry in poetry configuration.");
		const from = pkg.from ?? ".";
		const path = from === "." ? pkg.include : `${from}/${pkg.include}`;
		packageDir = tg.Directory.expect(await args.source.get(path));
	} else {
		const srcLayout = await args.source.tryGet(`src/${name}`);
		if (srcLayout) {
			packageDir = tg.Directory.expect(srcLayout);
		} else {
			packageDir = tg.Directory.expect(await args.source.get(name));
		}
	}

	// Merge the package source with any existing package in site-packages from requirements.
	const existingPackage = await installedRequirements.tryGet(
		`lib/python3/site-packages/${name}`,
	);
	const mergedPackage =
		existingPackage instanceof tg.Directory
			? tg.directory(existingPackage, packageDir)
			: packageDir;

	// Build site-packages with the source package and dist-info.
	const sitePackages: Record<string, tg.Unresolved<tg.Artifact>> = {
		[name]: mergedPackage,
	};
	if (version) {
		sitePackages[`${name}-${version}.dist-info`] = tg.directory({
			METADATA: tg.file(
				`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`,
			),
		});
	}

	// Include any additional vendored site-packages.
	if (args.sitePackages) {
		for (const [pkgName, artifact] of Object.entries(args.sitePackages)) {
			sitePackages[pkgName] = artifact;
		}
	}

	// Merge requirements with the source package.
	const installed = await tg.directory(installedRequirements, {
		["lib/python3/site-packages"]: sitePackages,
	});

	// Generate scripts from [tool.poetry.scripts].
	const scripts = poetryMeta.scripts ?? {};
	const runtime = pythonArtifact
		? await tg.directory(pythonArtifact, installed)
		: undefined;
	let binDir = python.generateScripts(runtime, { project: { name, scripts } });

	// Also include any existing bin scripts from requirements.
	const reqBin = await installedRequirements.tryGet("bin");
	if (reqBin instanceof tg.Directory) {
		binDir = tg.directory(reqBin, binDir);
	}

	if (!runtime) return tg.directory(installed, { bin: binDir });
	return tg.directory({
		bin: binDir,
		["lib/python3/site-packages"]: tg.symlink(
			tg`${installed}/lib/python3/site-packages`,
		),
	});
}

type PoetryPyProjectToml = {
	tool?: {
		poetry?: {
			name: string;
			version?: string;
			scripts?: Record<string, string>;
			packages?: Array<{ include: string; from?: string }>;
		};
	};
};

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	await std.assert.pkg(self, spec);

	const poetry = await self();
	const result = await std.build`
		export PYTHONPATH=${poetry}/lib/site-packages/python3
		${poetry}/bin/python3 -c 'from rapidfuzz import fuzz; print(fuzz.ratio("poetry", "poetry"))' > ${tg.output}
	`.then(tg.File.expect);
	tg.assert(Number(await result.text) === 100);

	return true;
}
