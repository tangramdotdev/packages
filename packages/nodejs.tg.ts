import * as std from "std" with { source: "./std" };
import { $ } from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://nodejs.org/en",
	license:
		"https://github.com/nodejs/node/blob/12fb157f79da8c094a54bc99370994941c28c235/LICENSE",
	name: "nodejs",
	repository: "https://github.com/nodejs/node",
	run: "node",
	version: "26.11.1",
	tag: "nodejs/26.11.1",
};

export type ToolchainArg = {
	config?: tg.File.Arg;
	/** An optional openssl.cnf file. Empty by default. */
	opensslCnf?: tg.File | tg.Symlink;
	host?: string;
	target?: string;
};

// URLs taken from `https://nodejs.org/dist/v${version}/`.
// Hashes taken from `https://nodejs.org/dist/v${version}/SHASUMS256.txt.asc`.
async function source(): Promise<tg.Directory> {
	// Known versions of NodeJS.
	const version = metadata.version;
	const target = std.triple.host();

	const releases: {
		[key: string]: {
			url: string;
			checksum: tg.Checksum;
		};
	} = {
		["aarch64-linux"]: {
			url: `https://nodejs.org/dist/v${version}/node-v${version}-linux-arm64.tar.xz`,
			checksum:
				"sha256:0945e2cde6aa0f54d980f03874dfe5cf3a549ce714c7fb9019e591ce0accf282",
		},
		["x86_64-linux"]: {
			url: `https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.xz`,
			checksum:
				"sha256:3883bfc73f9a680ca4eab04b196068aaaab1373ffa77d8fc1a4408222495b651",
		},
		["aarch64-darwin"]: {
			url: `https://nodejs.org/dist/v${version}/node-v${version}-darwin-arm64.tar.xz`,
			checksum:
				"sha256:0ef9b443000681bffc062ec126d53f97933ea9b086ea73dcba0480d87e639b39",
		},
		["x86_64-darwin"]: {
			url: `https://nodejs.org/dist/v${version}/node-v${version}-darwin-x64.tar.xz`,
			checksum:
				"sha256:68a8a4de0c46e693a261d13efb43d041fcd7386187816ef9a4b14bf60003adb2",
		},
	};

	// Get the NodeJS release.
	tg.assert(target in releases, `Unsupported target system: ${target}.`);

	const release = releases[target];
	tg.assert(release, "Unsupported target");
	const { url, checksum } = release;

	// Download and return the inner object.
	const download = await std.download.extractArchive({ url, checksum });

	tg.assert(download instanceof tg.Directory);
	const node = await std.directory.unwrap(download);
	tg.assert(node instanceof tg.Directory);
	return node;
}

export async function self(...args: tg.Args<ToolchainArg>) {
	const resolved = await std.packages.applyArgs<ToolchainArg>(...args);
	// Download Node
	const artifact = source();

	// Bundle Node with OpenSSL and ca_certificates.
	const opensslCnf = resolved.opensslCnf ?? tg.file``;

	const unwrapped = artifact
		.then((d) => d.get(`bin/${metadata.run}`))
		.then(tg.File.expect);
	const wrapped = std.wrap(unwrapped, {
		args:
			resolved.config === undefined
				? []
				: [tg`--experimental-config-file=${tg.file(resolved.config)}`],
		env: {
			SSL_CERT_FILE: tg`${std.caCertificates()}/cacert.pem`,
			OPENSSL_CONF: opensslCnf,
		},
	});

	return tg.directory(artifact, {
		[`bin/${metadata.run}`]: wrapped,
	});
}

export async function test() {
	await testCallerEnv();
	const node = self();
	return await $`
		set -x
		mkdir -p ${tg.output}
		echo "node: " ${node}
		node --version
		echo "Checking if we can run node scripts."
		node -e 'console.log("Hello, world!!!")'
	`.env(node);
}

/** A caller can override NODE_PATH independently of the local dependencies. */
export async function testCallerEnv() {
	const source = await tg.directory({
		"package.json": tg.file(
			JSON.stringify({
				scripts: {
					build: 'test "$NODE_PATH" = caller && test -L node_modules || exit 1',
				},
			}),
		),
		"package-lock.json": tg.file('{"packages":{}}'),
	});
	await build({
		bootstrap: true,
		env: std.env.compose(std.bootstrap.utils(), { NODE_PATH: "caller" }),
		source,
	});
	return true;
}

type PackageJson = {
	bin?: Record<string, string>;
	scripts?: {
		build?: string;
	};
};

export default self;

export type Arg = std.args.Execution & {
	dependencies?: std.args.DependencyArgs;
	run?: string;
	/** The machine performing the compilation. */
	build?: string;

	/** If the build requires network access, provide a checksum or the string "sha256:any" to accept any result. */
	checksum?: tg.Checksum;

	/** Dependencies configuration. */
	deps?: std.deps.ConfigArg;

	/** Environment variables to set during the build. */
	env?: std.env.Arg;

	/** The machine that will run the compilation. */
	host?: string;

	/** Optional package-lock.json file. */
	packageLock?: tg.File;

	/** SDK configuration to use during the build. */
	sdk?: std.sdk.Arg;

	/** Source directory. */
	source?: tg.Directory;

	/** Environment to propagate to all dependencies in the subtree. */
	subtreeEnv?: std.env.Arg;

	/** SDK configuration to propagate to all dependencies in the subtree. */
	subtreeSdk?: std.sdk.Arg;
};

/** The result of arg() - an Arg with build, host, and source guaranteed to be resolved. */
export type ResolvedArg = Omit<Arg, "deps" | "env"> & {
	build: string;
	host: string;
	source: tg.Directory;
	env?: std.env.Arg;
};

/** Resolve nodejs args to a mutable arg object. Returns an Arg with build, host, and source guaranteed to be resolved. */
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

function buildTools(arg: Arg = {}) {
	const host = arg.build ?? arg.host ?? std.triple.host();
	return std.env.compose(
		arg.sdk === "none" ? null : std.sdk(arg.sdk ?? {}, { host }),
		self({ host }),
	);
}

export async function build(...args: tg.Args<Arg>) {
	const resolved = await arg(...args);
	const {
		build,
		env: env_,
		host,
		packageLock: packageLockArg,
		source,
	} = resolved;

	const tools = resolved.bootstrap ? null : await buildTools(resolved);
	const node = await std.env.whichArtifact({
		env: await std.env.compose(tools, env_ ?? null),
		name: "node",
	});
	const interpreter = await node?.get("bin/node").then(tg.File.expect);

	// Retrieve and parse the package.json, package-lock.json files.
	const packageJsonFile = tg.File.expect(await source.get("package.json"));
	const packageJson = tg.encoding.json.decode(
		await packageJsonFile.text,
	) as PackageJson;

	const packageLockFile =
		packageLockArg ?? tg.File.expect(await source.get("package-lock.json"));
	const packageLock = tg.encoding.json.decode(
		await packageLockFile.text,
	) as PackageLockJson;

	// Install the dependencies and dev dependencies.
	const [dependencies, devDependencies, downloadedPaths] =
		await install(packageLockFile);
	let devBins = tg.directory();
	for (const [dst, pkg] of Object.entries(packageLock.packages)) {
		if (pkg.bin && pkg.dev) {
			if (!downloadedPaths.has(dst)) {
				for (const name of Object.keys(pkg.bin)) {
					console.log(
						`Warning: skipping dev binary ${name} because ${dst} was not downloaded.`,
					);
				}
				continue;
			}
			for (const [name, path] of Object.entries(pkg.bin)) {
				// Use a symlink to preserve the directory context so that relative requires work.
				const executable = tg.symlink(tg`${devDependencies}/${dst}/${path}`);
				const wrapped = interpreter
					? std.wrap({
							executable,
							interpreter,
							env: {
								NODE_PATH: tg.Mutation.setIfUnset(
									tg`${devDependencies}/node_modules`,
								),
							},
						})
					: executable;
				devBins = tg.directory(devBins, {
					[`bin/${name}`]: wrapped,
				});
			}
		}
	}

	let defaultBuildCommand = "";
	if (packageJson.scripts?.build) {
		defaultBuildCommand = packageJson.scripts?.build;
	}
	const env = await std.env.compose(
		tools,
		devBins,
		{ NODE_PATH: tg`${devDependencies}/node_modules` },
		env_ ?? null,
	);
	const built = await std.phases
		.run({
			...std.args.optional("bootstrap", resolved.bootstrap),
			...std.args.optional("sandbox", resolved.sandbox),
			env,
			host: std.triple.archAndOs(build),
			phases: {
				build: tg`
		mkdir -p ${tg.output}
		cd ${tg.output}
		cp -R "${source}/." .
		ln -s "${devDependencies}/node_modules" node_modules
		${defaultBuildCommand}
		unlink node_modules
	`,
			},
		})
		.then(tg.Directory.expect);

	// If the package contained any bin entries we return a bin directory with them wrapped.
	if (packageJson.bin && !node) {
		const bin: Record<string, tg.Unresolved<tg.File>> = {};
		for (const [name, path] of Object.entries(packageJson.bin)) {
			const entry = "'" + path.replaceAll("'", "'\\''") + "'";
			bin[name] = tg.file(
				`#!/bin/sh
root=$(dirname "$0")/..
export NODE_PATH="\${NODE_PATH:+$NODE_PATH:}$root/node_modules"
exec node "$root/build"/${entry} "$@"
`,
				{ executable: true },
			);
		}
		return std.directory.withRun(
			tg.directory(dependencies, { bin, build: built }),
			resolved.run,
		);
	}
	if (packageJson.bin && node) {
		const bin = wrapBin(node, built, packageJson.bin, dependencies);
		return std.directory.withRun(
			tg.directory(bin, { build: built }),
			resolved.run,
		);
	}
	// Otherwise, return the result of building the package.
	else {
		return std.directory.withRun(built, resolved.run);
	}
}

type PackageLockJson = {
	packages: Record<
		string,
		{
			bin?: Record<string, string>;
			dev?: boolean;
			resolved?: string;
			integrity?: tg.Checksum;
		}
	>;
};

export async function install(
	packageLockJson: tg.File,
): Promise<[tg.Directory, tg.Directory, Set<string>]> {
	// Parse the package-lock.json.
	const packageLock = tg.encoding.json.decode(
		await packageLockJson.text,
	) as PackageLockJson;

	// Install the packages specified by the package-lock.json.
	const downloads = await downloadPackages(packageLock);

	// Collect the set of successfully downloaded package paths.
	const downloadedPaths = new Set(downloads.map(([name]) => name));

	return [
		await installPackages(downloads, false),
		await installPackages(downloads, true),
		downloadedPaths,
	];
}

/** Wrap any scripts pointed to by the "bin" field in the package.json. */
export async function wrapBin(
	nodeArg: tg.Unresolved<tg.Directory>,
	argArg: tg.Unresolved<tg.Directory>,
	binsArg: tg.Unresolved<Record<string, string>>,
	dependenciesArg: tg.Unresolved<tg.Directory>,
) {
	const node = await tg.resolve(nodeArg);
	const arg = await tg.resolve(argArg);
	const bins = await tg.resolve(binsArg);
	const dependencies = await tg.resolve(dependenciesArg);
	// Grab the interpreter.
	const interpreter = await node.get("bin/node").then(tg.File.expect);

	// Iterate the list of binaries in the `bin` field of the package.json and wrap.
	let bin = tg.directory();
	for (const [name, path] of Object.entries(bins)) {
		const executable = tg.symlink(tg`${arg}/${path}`);
		const wrapped = std.wrap({
			executable,
			interpreter,
			env: {
				NODE_PATH: tg.Mutation.suffix(tg`${dependencies}/node_modules`, ":"),
			},
		});

		bin = tg.directory(bin, {
			[name]: wrapped,
		});
	}

	return tg.directory({ bin });
}

/** Given a package-lock.json, return a list of the paths to install and tarballs to use. */
async function downloadPackages(
	packageLock: PackageLockJson,
): Promise<Array<[string, tg.Directory, boolean]>> {
	const dls = Object.entries(packageLock.packages).filter(([name, data]) => {
		return name.length !== 0 && data.resolved && data.integrity;
	});

	const all = dls.map(async ([name, data]) => {
		const checksums = (data.integrity as string).split(" ");
		const integrity = checksums.find((i) => tg.Checksum.is(i));
		if (!integrity) {
			throw new Error(
				`Cannot download ${data.resolved}. Missing integrity hash.`,
			);
		}

		try {
			const dir = await std
				.download({
					url: data.resolved as string,
					checksum: integrity,
					mode: "extract",
				})
				.then(tg.Directory.expect)
				.then(std.directory.unwrap);
			return [name, dir, data.dev] as [string, tg.Directory, boolean];
		} catch (e) {
			console.log(
				`Warning: failed to extract ${name} from ${data.resolved}, skipping.`,
			);
			return undefined;
		}
	});

	const results = await Promise.all(all);
	return results.filter(
		(r): r is [string, tg.Directory, boolean] => r !== undefined,
	);
}

/** Install a list of packages to the paths specified by package-lock.json. */
async function installPackages(
	packages: Array<[string, tg.Directory, boolean]>,
	installDev: boolean,
): Promise<tg.Directory> {
	const directories = await Promise.all(
		packages.map(async ([path, dir, isDev]) => {
			// Skip dev dependencies if installDev is false.
			if (isDev && !installDev) {
				return undefined;
			}
			return [path, dir] as [string, tg.Directory];
		}),
	);

	// Attempt to install the unpacked artifact to the directory pointed to by `path`. We make a best-effort to point to installed artifacts and avoid deep copies.
	let nodeModules = await tg.directory();
	for (const installed of directories) {
		if (installed) {
			const [path, directory] = installed;
			nodeModules = await tg.directory(nodeModules, { [`${path}`]: directory });
		}
	}

	return nodeModules;
}
