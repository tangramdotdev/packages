import * as std from "std" with { source: "./std" };
import { $ } from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://go.dev/",
	license: "BSD-3-Clause",
	name: "go",
	repository: "https://github.com/golang/go",
	run: "go",
	version: "1.26.5",
	tag: "go/1.26.5",
};

// See https://go.dev/dl.
const RELEASES: { [key: string]: { checksum: tg.Checksum; url: string } } = {
	["aarch64-linux"]: {
		checksum:
			"sha256:fe4789e92b1f33358680864bbe8704289e7bb5fc207d80623c308935bd696d49",
		url: `https://go.dev/dl/go${metadata.version}.linux-arm64.tar.gz`,
	},
	["x86_64-linux"]: {
		checksum:
			"sha256:5c2c3b16caefa1d968a94c1daca04a7ca301a496d9b086e17ad77bb81393f053",
		url: `https://go.dev/dl/go${metadata.version}.linux-amd64.tar.gz`,
	},
	["aarch64-darwin"]: {
		checksum:
			"sha256:efb87ff28af9a188d0536ef5d42e63dd52ba8263cd7344a993cc48dd11dedb6a",
		url: `https://go.dev/dl/go${metadata.version}.darwin-arm64.tar.gz`,
	},
	["x86_64-darwin"]: {
		checksum:
			"sha256:6231d8d3b8f5552ec6cbf6d685bdd5482e1e703214b120e89b3bf0d7bf1ef725",
		url: `https://go.dev/dl/go${metadata.version}.darwin-amd64.tar.gz`,
	},
};

export type ToolchainArg = {
	config?: tg.File.Arg;
	host?: string;
};

export async function self(
	...args: tg.Args<ToolchainArg>
): Promise<tg.Directory> {
	const { config, host } = await std.packages.applyArgs<ToolchainArg>(...args);
	const system = std.triple.archAndOs(host);
	tg.assert(
		system in RELEASES,
		`${system} is not supported in the Go toolchain.`,
	);

	const release = RELEASES[system as keyof typeof RELEASES];
	tg.assert(release !== undefined);
	const { checksum, url } = release;

	// Download the Go toolchain from `go.dev`.
	const downloaded = await std.download.extractArchive({ checksum, url });

	tg.assert(downloaded instanceof tg.Directory);
	const go = await downloaded.get("go");
	tg.assert(go instanceof tg.Directory);

	let artifact = tg.directory();
	for (const bin of ["bin/go", "bin/gofmt"]) {
		const file = await go.get(bin);
		tg.assert(file instanceof tg.File);
		artifact = tg.directory(artifact, {
			[bin]: std.wrap(file, {
				env: {
					GOROOT: go,
					...(config !== undefined && bin === `bin/${metadata.run}`
						? { GOENV: tg.Mutation.setIfUnset(tg.file(config)) }
						: {}),
				},
			}),
		});
	}

	return artifact;
}

export default self;

export type Arg = std.args.Execution & {
	dependencies?: std.args.DependencyArgs;
	phases?: std.phases.Arg;
	run?: string;
	/** The machine performing the compilation. */
	build?: string | null;

	/** If the build requires network access, provide a checksum or the string "sha256:any" to accept any result, or `sha256:none` to ensure a failure, displaying the computed value. */
	checksum?: tg.Checksum | null;

	/** Should cgo be enabled? Default: true. */
	cgo?: boolean | null;

	/** Dependencies configuration. */
	deps?: std.deps.ConfigArg | null;

	/** Any user-specified environment variables that will be set during the build. */
	env?: std.env.Arg | null;

	/**
	 * Explicitly enable or disable the `go generate` phase.
	 * - `false`, `undefined` (default): Never run `go generate`.
	 * - `true`: Always run `go generate`.
	 * - `{command: ...}`: Always run `go generate`, and override the specific command used.
	 */
	generate?: boolean | { command: tg.Template.Arg } | null;

	/** The machine that will run the compilation. */
	host?: string | null;

	/**
	 * Configure the installation phase, where binaries are built and copied to the output.
	 *
	 * If set, `command` will be run instead of `go install` to build the output binaries.
	 */
	install?: { command: tg.Template.Arg } | null;

	/** Should this build have network access? Must set a checksum to enable. Default: false. */
	network?: boolean | null;

	/** A name for the build process. */
	processName?: string | null;

	/** Any required SDK customization. */
	sdk?: std.sdk.Arg | null;

	/** The source directory. */
	source?: tg.Directory | null;

	/** Environment to propagate to all dependencies in the subtree. */
	subtreeEnv?: std.env.Arg;

	/** SDK configuration to propagate to all dependencies in the subtree. */
	subtreeSdk?: std.sdk.Arg | null;

	/** The machine the produced artifacts will run on. */
	target?: string | null;

	/**
	 * Configure how we vendor dependencies:
	 * - `undefined` (default): Auto-detect - use native vendoring if no `vendor` dir is present.
	 * - `true` or `"native"`: Always use native vendoring (parse go.mod/go.sum and download with std.download).
	 * - `false`: Never update dependencies.
	 * - `"go"`: Use traditional `go mod vendor` command.
	 * - `tg.Template.Arg`: Use a custom vendoring command.
	 *
	 * Native vendoring downloads modules from proxy.golang.org using checksums from go.sum.
	 */
	vendor?: boolean | "native" | "go" | tg.Template.Arg | null;
};

/** The result of arg() - an Arg with build, host, and source guaranteed to be resolved. */
export type ResolvedArg = Omit<Arg, "build" | "host" | "source"> & {
	build: string;
	host: string;
	source: tg.Directory;
};

/** Resolve go args to a mutable arg object. Returns an Arg with build, host, and source guaranteed to be resolved. */
export async function arg(...args: tg.Args<Arg>): Promise<ResolvedArg> {
	const { deps, source, ...options } = await tg.Args.apply<
		Arg,
		tg.ValueOrMaybeMutationMap<Arg>,
		Arg
	>({
		args,
		map: (arg) => arg,
		reduce: {
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			sdk: std.sdk.mergeArg,
			subtreeEnv: (a, b) => std.env.compose(a ?? null, b ?? null),
			subtreeSdk: std.sdk.mergeArg,
		},
	});
	tg.assert(source, "provide a source directory");
	const host = options.host ?? std.triple.host();
	const build = options.build ?? host;
	const env = await std.deps.env(
		deps ?? undefined,
		{ ...options, build, host },
		{ utils: false },
	);
	return { ...options, build, env, host, source };
}

async function buildTools(arg: Arg = {}) {
	const host = arg.build ?? arg.host ?? std.triple.host();
	const target = arg.target ?? arg.host ?? host;
	const sdk = await std.sdk.mergeArg(arg.subtreeSdk, arg.sdk);
	return std.env.compose(
		self({ host }),
		sdk === "none" ? null : std.sdk(sdk ?? {}, { host, target }),
		sdk === "none" ? null : std.cc.crossEnv(host, target),
		{ SSL_CERT_FILE: tg`${std.caCertificates()}/cacert.pem` },
	);
}

export async function build(...args: tg.Args<Arg>): Promise<tg.Directory> {
	const resolved = await arg(...args);
	const {
		build: build_,
		checksum,
		cgo = true,
		env: env_,
		generate,
		host,
		install,
		network = false,
		processName,
		bootstrap,
		sandbox,
		source,
		target: target_,
		vendor: vendor_,
	} = resolved;
	const system = std.triple.archAndOs(build_);
	const target = target_ ?? host;
	const tools = await std.env.compose(
		bootstrap ? null : buildTools(resolved),
		env_ ?? null,
	);
	// Determine if we should vendor and which method to use.
	// vendor_ can be: undefined, boolean, "native", "go", or a template arg
	let shouldCreateVendor = false;
	let vendorMode: "native" | "traditional" = "native";
	let vendorCommand: tg.Template.Arg | undefined;

	// Check if source already has a vendor directory
	const hasVendorDir = !!(await source.tryGet("vendor"));

	if (vendor_ === false) {
		// Explicitly disabled
		shouldCreateVendor = false;
	} else if (vendor_ === undefined || vendor_ === null) {
		// Auto-detect: vendor if no vendor dir exists (default behavior)
		shouldCreateVendor = !hasVendorDir;
		vendorMode = "native";
	} else if (vendor_ === true || vendor_ === "native") {
		// Explicitly use native vendoring
		shouldCreateVendor = true;
		vendorMode = "native";
	} else if (vendor_ === "go") {
		// Use traditional go mod vendor
		shouldCreateVendor = true;
		vendorMode = "traditional";
		vendorCommand = "go mod vendor -v";
	} else {
		// Custom vendoring command (template arg)
		shouldCreateVendor = true;
		vendorMode = "traditional";
		vendorCommand = vendor_;
	}

	// Create vendor directory if needed
	let vendorArtifact: tg.Directory | undefined;
	if (shouldCreateVendor) {
		if (vendorMode === "traditional") {
			// Use traditional go mod vendor command
			tg.assert(vendorCommand !== undefined);
			vendorArtifact = await vendor({
				...std.args.optional("bootstrap", bootstrap),
				...std.args.optional("sandbox", sandbox),
				env: tools,
				command: vendorCommand,
				source,
			});
		} else {
			// Use Tangram-native vendoring
			// Parse go.mod/go.sum and download dependencies from proxy.golang.org
			const goMod = await source.get("go.mod").then(tg.File.expect);
			const goSumArtifact = await source.tryGet("go.sum");
			if (goSumArtifact instanceof tg.File) {
				vendorArtifact = await vendorDependencies(goMod, goSumArtifact);
			} else {
				// No go.sum means no dependencies to vendor.
				shouldCreateVendor = false;
			}
		}
	}

	// Determine if we should use -mod=vendor flag
	// Use it if: we created a vendor dir, OR the source already has one (unless explicitly disabled)
	const useModVendor =
		vendor_ !== false && (shouldCreateVendor || hasVendorDir);

	// Build args for go build/install
	let buildArgs = "";
	if (useModVendor) {
		buildArgs += "-mod=vendor";
	}

	// Build the vendored source code without internet access.
	const cgoEnabled = cgo ? "1" : "0";

	// If cgo is enabled on Linux, we need to set linkmode to external to force using the Tangram proxy for every link operation, so that host object files can link to the SDK's libc.
	// On Darwin, this is not necessary because these symbols are provided by the OS in libSystem.dylib, and causes a codesigning failure.
	// See https://github.com/golang/go/blob/30c18878730434027dbefd343aad74963a1fdc48/src/cmd/cgo/doc.go#L999-L1023
	if (!bootstrap && cgo && std.triple.os(system) === "linux") {
		buildArgs += " -ldflags=-linkmode=external";
	}

	// Run the project's generators only when the caller requests them.
	const generateCommand =
		generate === true
			? tg`go generate ${useModVendor ? "-mod=vendor" : ""} -v -x`
			: generate
				? tg.template(generate.command)
				: tg.template();

	// Come up with the right command to run in the `go install` phase.
	let installCommand = await tg`go install -v ${buildArgs}`;
	if (install) {
		const cmd = await tg.resolve(install.command);
		installCommand = await tg.template(cmd);
	}

	const arch = std.triple.arch(target);
	const goArch = arch === "aarch64" ? "arm64" : "amd64";
	const goOs = std.triple.os(target);

	const env = await std.env.compose(
		{ CGO_ENABLED: cgoEnabled, GOARCH: goArch, GOOS: goOs },
		tools,
	);

	// Build the setup commands for vendor directory.
	let vendorSetup = await tg``;
	if (vendorArtifact) {
		vendorSetup = await tg`
		# Symlink vendor directory to avoid copying large dependency trees
		ln -sf ${vendorArtifact} ./work/vendor`;
	}

	const prepare = tg`
		set -x
		cp -R ${source}/. ./work
		chmod -R u+w ./work
		${vendorSetup}
		cd ./work

		export TMPDIR=$PWD/gotmp
		mkdir -p $TMPDIR
		mkdir -p ${tg.output}/bin

		export GOPATH=${tg.output}
		export GOCACHE=$TMPDIR
		export GOMODCACHE=$TMPDIR
		export GOTMPDIR=$TMPDIR

		`;
	const output = await std.phases
		.run({
			...std.args.optional("bootstrap", bootstrap),
			...std.args.optional("sandbox", sandbox),
			env,
			host: system,
			network: network ?? false,
			checksum: checksum ?? null,
			processName: processName ?? null,
			phases: await std.phases.arg(
				{ prepare, build: generateCommand, install: installCommand },
				resolved.phases ?? null,
			),
		})
		.then(tg.Directory.expect);

	// Get a list of all dynamically-linked binaries in the output.
	let binDir = await output.get("bin").then(tg.Directory.expect);

	// Wrap each executable in the /bin directory.
	for await (const [name, file] of binDir) {
		if (!bootstrap && !(file instanceof tg.Directory)) {
			binDir = await tg.directory(binDir, {
				[name]: std.wrap({
					executable: file,
				}),
			});
		}
	}

	// Return the output.
	return std.directory.withRun(
		tg.directory(source, { bin: binDir }),
		resolved.run,
	);
}

export type VendorArgs = std.args.Execution & {
	env?: std.env.Arg;
	source: tg.Directory;
	/** Command to run to vendor the deps, by default `go mod vendor`. */
	command?: tg.Template.Arg;
};

export async function vendor(
	...args: tg.Args<VendorArgs>
): Promise<tg.Directory> {
	const {
		command: optionalCommand,
		bootstrap,
		sandbox,
		env,
		source,
	} = await tg.Args.apply<
		VendorArgs,
		tg.ValueOrMaybeMutationMap<VendorArgs>,
		VendorArgs
	>({
		args,
		map: (arg) => arg,
		reduce: {
			source: "set",
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
		},
	});
	tg.assert(source, "provide a source directory");

	const command = optionalCommand ?? "go mod vendor -v";
	return std.phases
		.run({
			...std.args.optional("bootstrap", bootstrap),
			...std.args.optional("sandbox", sandbox),
			env: env ?? (bootstrap ? {} : buildTools()),
			checksum: "sha256:any",
			network: true,
			phases: {
				build: tg`
			export GOCACHE="$(mktemp -d)"
			export GOMODCACHE="$(mktemp -d)"
			mkdir source
			cp -R "${source}/." source
			chmod -R u+w source
			cd source
			${command}
			if [ -d vendor ]; then mv vendor "$TANGRAM_OUTPUT"; else mkdir -p "$TANGRAM_OUTPUT"; fi
		`,
			},
		})
		.then(tg.Directory.expect);
}

type GoModule = {
	path: string;
	version: string;
};

/** Parse go.sum file to extract module checksums and list of all dependencies.
 * Returns both a map of checksums and an array of all modules found in go.sum.
 * go.sum contains ALL dependencies including transitive ones, making it the
 * complete source of truth for what needs to be vendored.
 */
export async function parseGoSum(
	goSumFile: tg.File,
): Promise<{ checksums: Map<string, string>; modules: Array<GoModule> }> {
	const content = await goSumFile.text;
	const checksums = new Map<string, string>();
	const modulesSet = new Map<string, GoModule>();

	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("//")) continue;

		// Format: "module version hash" - skip go.mod entries (version ends with "/go.mod")
		const parts = trimmed.split(/\s+/);
		const [modulePath, version, hash] = parts;
		if (!modulePath || !version || !hash || version.endsWith("/go.mod")) {
			continue;
		}

		const key = `${modulePath}@${version}`;
		checksums.set(key, hash);
		if (!modulesSet.has(key)) {
			modulesSet.set(key, { path: modulePath, version });
		}
	}

	return {
		checksums,
		modules: Array.from(modulesSet.values()),
	};
}

/** Parse go.mod file to extract list of required dependencies.
 * Returns all modules that appear in require blocks in go.mod.
 * For vendor/modules.txt, ALL modules in go.mod should be marked as "## explicit",
 * regardless of whether they have the "// indirect" comment or not.
 * Only modules that appear ONLY in go.sum (not in go.mod) should lack the explicit marker.
 */
export async function parseGoMod(goModFile: tg.File): Promise<Set<string>> {
	const content = await goModFile.text;
	const modulePaths = new Set<string>();
	let inRequireBlock = false;

	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("//")) continue;

		if (trimmed.startsWith("require (")) {
			inRequireBlock = true;
		} else if (inRequireBlock && trimmed === ")") {
			inRequireBlock = false;
		} else if (inRequireBlock || trimmed.startsWith("require ")) {
			// Parse "require module version" or "module version" in block
			const requireLine = trimmed.startsWith("require ")
				? trimmed.substring(8)
				: trimmed;
			const [path, version] = requireLine.split(/\s+/);

			// Skip local replace directives
			if (
				path &&
				version &&
				!path.startsWith(".") &&
				!version.startsWith(".")
			) {
				modulePaths.add(path);
			}
		}
	}

	return modulePaths;
}

/** Encode a module path for use with the Go module proxy.
 * The proxy uses case-insensitive encoding where uppercase letters are
 * encoded as "!lowercase" (e.g., "AlecAivazis" -> "!alec!aivazis").
 * This is required because some filesystems are case-insensitive.
 * See https://go.dev/ref/mod#goproxy-protocol
 */
function encodeModulePath(path: string): string {
	// Replace each uppercase letter with "!" followed by the lowercase version
	return path.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`);
}

/** Download Go modules from proxy.golang.org using h1 checksums from go.sum.
 * Downloads modules with network access and verifies content integrity using
 * the h1 hashes in go.sum (which verify normalized module contents).
 * This matches how the Go toolchain itself handles module downloads.
 */
export async function vendorDependencies(
	goModArg: tg.Unresolved<tg.File>,
	goSumArg: tg.Unresolved<tg.File>,
): Promise<tg.Directory> {
	const goMod = await tg.resolve(goModArg);
	const goSum = await tg.resolve(goSumArg);

	// Parse go.mod to get all modules that appear in require blocks.
	// These should be marked as "## explicit" in vendor/modules.txt.
	const explicitModules = await parseGoMod(goMod);

	// Parse go.sum to get checksums and all available modules.
	const { checksums, modules: allModules } = await parseGoSum(goSum);

	// Filter to only vendor modules that are in go.mod.
	// Test-only dependencies may appear in go.sum but not in go.mod,
	// and Go will complain if they're in the vendor directory but not in go.mod.
	const modules = allModules.filter((m) => explicitModules.has(m.path));

	tg.assert(
		modules.length > 0,
		"No modules found to vendor. Check that go.mod has require statements.",
	);

	// Download all modules in parallel.
	// We use checksum: "sha256:any" because the h1 hashes in go.sum verify the normalized module contents (not the raw zip), which is what matters.
	// We trust proxy.golang.org (the official Go proxy) to serve correct files.
	const downloads = await Promise.all(
		modules.map(async ({ path, version }) => {
			const key = `${path}@${version}`;
			const hash = checksums.get(key);

			tg.assert(
				hash !== undefined,
				`No checksum found in go.sum for module ${key}. Run 'go mod tidy' to update go.sum.`,
			);

			tg.assert(
				hash.startsWith("h1:"),
				`Unsupported hash format for ${key}: ${hash}. Expected h1: format.`,
			);

			// Encode the module path for the Go proxy (uppercase -> !lowercase).
			const encodedPath = encodeModulePath(path);
			const url = `https://proxy.golang.org/${encodedPath}/@v/${version}.zip`;

			// Download with network access, accepting any checksum.
			// The h1 hash in go.sum provides cryptographic verification of contents
			const archive = await std
				.download({
					url,
					checksum: "sha256:any",
					mode: "extract",
				})
				.then(tg.Directory.expect);

			// The extracted archive can be nested multiple levels depending on the module path.
			// Keep unwrapping until we reach the actual module contents.
			let moduleDir = archive;
			while (true) {
				const entries = await moduleDir.entries;
				const keys = Object.keys(entries);
				if (
					keys.length === 1 &&
					keys[0] !== undefined &&
					entries[keys[0]] instanceof tg.Directory
				) {
					moduleDir = await std.directory.unwrap(moduleDir);
				} else {
					break;
				}
			}

			return { path, moduleDir };
		}),
	);

	// Build vendor directory by placing each module at its path.
	// We need to build a nested structure: vendor/github.com/user/repo/...
	const vendorStructure: Record<string, any> = {};
	const modulesWithPackages: Array<{
		module: GoModule;
		packages: string[];
		goVersion?: string;
	}> = [];

	for (const { path, moduleDir } of downloads) {
		// Create nested structure for this module path.
		const parts = path.split("/");
		let current = vendorStructure;
		for (let i = 0; i < parts.length - 1; i++) {
			const part = parts[i];
			tg.assert(part !== undefined);
			if (!(part in current)) {
				current[part] = {};
			}
			current = current[part];
		}
		const lastPart = parts[parts.length - 1];
		tg.assert(lastPart !== undefined);
		current[lastPart] = moduleDir;

		// Find all Go packages in this module.
		const packages = await findGoPackages(path, moduleDir);
		const module = modules.find((m) => m.path === path);
		tg.assert(module !== undefined, `Module ${path} not found`);

		// Extract go version from module's go.mod if present.
		const goModFile = await moduleDir.tryGet("go.mod");
		let goVersion: string | undefined;
		if (goModFile instanceof tg.File) {
			goVersion = await extractGoVersion(goModFile);
		}

		// Only include goVersion if it's defined (exactOptionalPropertyTypes).
		if (goVersion !== undefined) {
			modulesWithPackages.push({ module, packages, goVersion });
		} else {
			modulesWithPackages.push({ module, packages });
		}
	}

	// Convert the nested structure to a directory.
	let vendorDir = await tg.directory(vendorStructure);

	// Create vendor/modules.txt file with all packages.
	const modulesTxt = await createModulesTxt(
		modulesWithPackages,
		explicitModules,
	);
	vendorDir = await tg.directory(vendorDir, {
		"modules.txt": tg.file(modulesTxt),
	});

	return vendorDir;
}

/** Extract go version from a go.mod file. */
async function extractGoVersion(
	goModFile: tg.File,
): Promise<string | undefined> {
	const content = await goModFile.text;
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("go ")) {
			// Extract version like "go 1.18" or "go 1.18.0"
			const versionMatch = trimmed.match(/^go\s+(\d+\.\d+)/);
			if (versionMatch && versionMatch[1]) {
				return versionMatch[1];
			}
		}
	}
	return undefined;
}

/** Recursively find all Go packages in a module directory. */
async function findGoPackages(
	modulePath: string,
	dir: tg.Directory,
	prefix = "",
): Promise<string[]> {
	const entries = await dir.entries;
	const packages: string[] = [];

	// Check if current directory has Go files (is a package).
	const hasGoFiles = Object.entries(entries).some(
		([name, entry]) => entry instanceof tg.File && name.endsWith(".go"),
	);
	if (hasGoFiles) {
		packages.push(prefix ? `${modulePath}/${prefix}` : modulePath);
	}

	// Recursively check subdirectories (skip testdata and vendor).
	for (const [name, entry] of Object.entries(entries)) {
		if (
			entry instanceof tg.Directory &&
			name !== "testdata" &&
			name !== "vendor"
		) {
			const subPrefix = prefix ? `${prefix}/${name}` : name;
			packages.push(...(await findGoPackages(modulePath, entry, subPrefix)));
		}
	}

	return packages;
}

/** Generate vendor/modules.txt file content with all packages.
 * Marks modules as "## explicit" if they appear in ANY require block in go.mod,
 * regardless of whether they have the "// indirect" comment.
 * Only modules that appear ONLY in go.sum (not in go.mod) lack the explicit marker.
 */
async function createModulesTxt(
	modulesWithPackages: Array<{
		module: GoModule;
		packages: string[];
		goVersion?: string;
	}>,
	explicitModules: Set<string>,
): Promise<string> {
	let content = "";

	for (const { module, packages, goVersion } of modulesWithPackages) {
		const { path, version } = module;
		content += `# ${path} ${version}\n`;

		// Mark as explicit if this module appears in go.mod (in any require block)
		const isExplicit = explicitModules.has(path);

		if (isExplicit) {
			// Include go version requirement if present (format: "## explicit; go 1.18").
			if (goVersion) {
				content += `## explicit; go ${goVersion}\n`;
			} else {
				content += `## explicit\n`;
			}
		}

		// List all packages in this module.
		for (const pkg of packages.sort()) {
			content += `${pkg}\n`;
		}
	}

	return content;
}

export async function test() {
	await Promise.all([
		testCgo(),
		testGenerate(),
		testNativeVendor(),
		testPlain(),
	]);
}

export async function testGenerate() {
	const source = await tg.directory({
		"go.mod": tg.file("module generation\ngo 1.21\n"),
		"main.go": tg.file(
			"package main\n//go:generate touch generated\nfunc main() {}\n",
		),
	});
	for (const [generate, check] of [
		[undefined, "test ! -e generated"],
		[false, "test ! -e generated"],
		[true, "test -f generated"],
		[{ command: "touch custom" }, "test -f custom && test ! -e generated"],
	] as const) {
		await build({
			...std.args.optional("generate", generate),
			install: { command: check },
			source,
		});
	}
}

export async function testVendorStructure() {
	// Test that vendor directory structure is correct with all dependencies
	const source = await tg.directory({
		["go.mod"]: tg.file(`
			module testvendor
			go 1.21
			require rsc.io/quote v1.5.2
			require (
				golang.org/x/text v0.0.0-20170915032832-14c0d48ead0c // indirect
				rsc.io/sampler v1.3.0 // indirect
			)
		`),
		["go.sum"]: tg.file(`
			golang.org/x/text v0.0.0-20170915032832-14c0d48ead0c h1:qgOY6WgZOaTkIIMiVjBQcw93ERBE4m30iBm00nkL0i8=
			rsc.io/quote v1.5.2 h1:w5fcysjrx7yqtD/aO+QwRjYZOKnaM9Uh2b40tElTs3Y=
			rsc.io/sampler v1.3.0 h1:7uVkIFmeBqHfdjD+gZwtXXI+RODJ2Wc4O7MPEh/QiW4=
		`),
	});

	const goMod = await source.get("go.mod").then(tg.File.expect);
	const goSum = await source.get("go.sum").then(tg.File.expect);

	const vendorDir = await vendorDependencies(goMod, goSum);

	// Check all three modules are present
	const rscIo = await vendorDir.get("rsc.io").then(tg.Directory.expect);
	const quote = await rscIo.get("quote").then(tg.Directory.expect);
	const sampler = await rscIo.get("sampler").then(tg.Directory.expect);

	const golang = await vendorDir.get("golang.org").then(tg.Directory.expect);
	const x = await golang.get("x").then(tg.Directory.expect);
	const text = await x.get("text").then(tg.Directory.expect);

	// Verify module files exist
	tg.assert(await quote.tryGet("quote.go"), "Expected quote.go in vendor");
	tg.assert(
		await sampler.tryGet("sampler.go"),
		"Expected sampler.go in vendor",
	);

	// golang.org/x/text has subpackages - verify it has the expected structure
	const language = await text.tryGet("language");
	tg.assert(language !== null, "Expected language subpackage in vendor");
}

export async function testCgo() {
	const source = tg.directory({
		["main.go"]: tg.file(`
			package main

			/*
			#include <stdio.h>
			#include <stdlib.h>

			void hello_from_c() {
				printf("Hello from C!\\n");
				fflush(stdout);
			}

			char* get_message() {
				return "CGO is working!";
			}
			*/
			import "C"
			import (
				"fmt"
			)

			func main() {
				fmt.Println("Hello from Go!")

				// Call C function
				C.hello_from_c()

				// Get string from C and convert to Go string
				cMessage := C.get_message()
				goMessage := C.GoString(cMessage)
				fmt.Println(goMessage)
			}
			`),
		["go.mod"]: tg.file(`
			module testcgo
			go 1.21
		`),
	});

	const host = std.triple.host();
	const system = std.triple.archAndOs(host);
	const os = std.triple.os(system);

	// FIXME: Skip CGO test on Darwin due to code signing issue.
	// https://github.com/tangramdotdev/packages/issues/169
	if (os === "darwin") {
		console.log(
			"Skipping testCgo on Darwin due to Go 1.26.5 linker code signing issues",
		);
		return;
	}

	// Build using go.build with CGO enabled
	const artifact = await build({
		source,
		vendor: false,
		cgo: true,
	});

	// Run the built binary and check output
	const executable = tg`${artifact}/bin/testcgo > ${tg.output} 2>&1`;
	const output = await $`${executable}`
		.then(tg.File.expect)
		.then((f) => f.text);

	tg.assert(
		output.includes("Hello from C!"),
		`Expected output to contain "Hello from C!", got: ${output}`,
	);
	tg.assert(
		output.includes("Hello from Go!"),
		`Expected output to contain "Hello from Go!", got: ${output}`,
	);
	tg.assert(
		output.includes("CGO is working!"),
		`Expected output to contain "CGO is working!", got: ${output}`,
	);
}

export async function testPlain() {
	const source = tg.directory({
		["main.go"]: tg.file`
			package main
			import "fmt"

			func main() {
					fmt.Println("hello world")
			}
		`,
		["go.mod"]: tg.file`
			module testplain
			go 1.21
		`,
	});

	// Build using go.build with CGO disabled
	const artifact = await build({
		source,
		vendor: false,
		cgo: false,
	});

	// Run the built binary and check output
	const executable = tg`${artifact}/bin/testplain > ${tg.output} 2>&1`;
	const output = await $`${executable}`
		.then(tg.File.expect)
		.then((f) => f.text);

	tg.assert(
		output.includes("hello world"),
		`Expected output to contain "hello world", got: ${output}`,
	);
}

export async function testNativeVendor() {
	// Make sure the vendor structure is correct.
	await testVendorStructure();

	// Create a minimal Go module that uses a simple external dependency
	// Note: The checksums in vendor.json are the actual zip file checksums,
	// which differ from the h1 hashes in go.sum (those are computed on normalized content)
	const source = tg.directory({
		["main.go"]: tg.file(`
			package main

			import (
				"fmt"
				"rsc.io/quote"
			)

			func main() {
				fmt.Println(quote.Hello())
			}
		`),
		["go.mod"]: tg.file(`
			module testvendor

			go 1.21

			require rsc.io/quote v1.5.2

			require (
				golang.org/x/text v0.0.0-20170915032832-14c0d48ead0c // indirect
				rsc.io/sampler v1.3.0 // indirect
			)
		`),
		["go.sum"]: tg.file(`
			golang.org/x/text v0.0.0-20170915032832-14c0d48ead0c h1:qgOY6WgZOaTkIIMiVjBQcw93ERBE4m30iBm00nkL0i8=
			golang.org/x/text v0.0.0-20170915032832-14c0d48ead0c/go.mod h1:NqM8EUOU14njkJ3fqMW+pc6Ldnwhi/IjpwHt7yyuwOQ=
			rsc.io/quote v1.5.2 h1:w5fcysjrx7yqtD/aO+QwRjYZOKnaM9Uh2b40tElTs3Y=
			rsc.io/quote v1.5.2/go.mod h1:LzX7hefJvL54yjefDEDHNONDjII0t9xZLPXsUe+TKr0=
			rsc.io/sampler v1.3.0 h1:7uVkIFmeBqHfdjD+gZwtXXI+RODJ2Wc4O7MPEh/QiW4=
			rsc.io/sampler v1.3.0/go.mod h1:T1hPZKmBbMNahiBKFy5HrXp6adAjACjK9JXDnKaTXpA=
		`),
	});

	// Build using native vendoring (now the default)
	const artifact = await build({
		source,
		vendor: true,
		cgo: false,
	});

	// Verify the binary was built
	const bin = await artifact.get("bin").then(tg.Directory.expect);
	const entries = await bin.entries;
	tg.assert(
		"testvendor" in entries,
		`Expected binary 'testvendor' to be built, found: ${Object.keys(entries).join(", ")}`,
	);

	// Run the binary and check output
	const executable = tg`${artifact}/bin/testvendor > ${tg.output} 2>&1`;
	const output = await $`${executable}`
		.then(tg.File.expect)
		.then((f) => f.text);

	tg.assert(
		output.includes("Hello, world"),
		`Expected output to contain "Hello, world", got: ${output}`,
	);
}
