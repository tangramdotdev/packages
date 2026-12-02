import * as std from "../tangram.ts";

export type Arg = string | tg.Template | tg.Artifact | ArgObject;

export type ArgObject = {
	/** Arguments to use at build time. */
	args?: Array<string> | null;

	/** The toolchain to use for any intermediate build processes. */
	buildToolchain?: std.env.EnvObject | null;

	/** This is the equivalent of the CMD instruction in a dockerfile. */
	cmd?: Array<string> | null;

	/** This is the equivalent of the ENTRYPOINT field in a Dockerfile. If a binary is passed, it will be included at `/entrypoint` and used. If a string array is provided, it will be used instead. */
	entrypoint?: std.wrap.Arg | Array<string> | null;

	/** Env to include. Literal values become image defaults that runtime environment variables can override. Artifact references and mutations that depend on the runtime environment use an entrypoint wrapper. */
	env?: std.env.Arg | null;

	/** Ports to expose. */
	expose?: Array<string> | null;

	/** The format for the container image, docker or OCI. Default: docker */
	format?: ImageFormat | null;

	/** Labels to add to the container image metadata. */
	labels?: Record<string, string> | null;

	/** The compression type to use for the image layers. Default: "zstd". */
	layerCompression: LayerCompressionFormat;

	/** Layers to include. */
	layers?: Array<tg.Directory> | null;

	/** The image should target a specific system. If not provided, will detect the host. */
	system?: string | null;

	/** Copy each wrapper in the layers and the entrypoint with `std.wrap.runtime`, so that it depends only on the files that it loads at run time and the image does not hold the toolchains that built it. Default: true. */
	runtime?: boolean | null;

	/** Set user and group ID - this user will be set as the default user for the container */
	user?: string | null;

	/** Create additional users in the container without setting them as the default user. Each user can be specified as "username", "username:group", "username:group:uid:gid", or a UserSpec object. */
	users?: Array<string | UserSpec> | null;

	/** Paths to declare as volumes. This is the equivalent of the VOLUME instruction in a Dockerfile. */
	volumes?: Array<string> | null;

	/** The WORKDIR field in a Dockerfile. Change to this directory to do work. */
	workdir?: string | null;
};

/** Get the value of an env variable if it is a literal string that sets the variable, with no artifacts and no other mutation. */
const tryLiteralEnvValue = (
	value: tg.MaybeMutation<tg.Template.Arg> | undefined,
): string | undefined => {
	if (value instanceof tg.Mutation) {
		if (value.inner.kind !== "set") {
			return undefined;
		}
		return tryLiteralEnvValue(value.inner.value as tg.Template.Arg);
	}
	if (typeof value === "string") {
		return value;
	}
	if (value instanceof tg.Template) {
		const components = value.components;
		if (components.every((component) => typeof component === "string")) {
			return components.join("");
		}
	}
	return undefined;
};

export type UserSpec = {
	/** Username */
	name: string;
	/** Group name (defaults to username) */
	group?: string;
	/** User ID (defaults to 1000 for non-root users) */
	uid?: number;
	/** Group ID (defaults to uid) */
	gid?: number;
	/** Home directory (defaults to /home/username for non-root users) */
	home?: string;
	/** Shell (defaults to /bin/sh) */
	shell?: string;
};

export type ImageFormat = "docker" | "oci";

export type LayerCompressionFormat = "gz" | "zst";

export async function image(...args: tg.Args<Arg>): Promise<tg.File> {
	const arg = await tg.Args.apply<
		Arg,
		tg.MaybeMutationMap<ArgObject>,
		ArgObject
	>({
		args,
		map: async (arg) => {
			if (arg === undefined) {
				return {};
			} else if (typeof arg === "string" || arg instanceof tg.Template) {
				// It's a script. Wrap it, use it as the entrypoint.
				return { entrypoint: arg };
			} else if (arg instanceof tg.File || arg instanceof tg.Symlink) {
				let file;
				if (arg instanceof tg.Symlink) {
					file = arg.resolve();
					tg.assert(file, `Could not resolve symlink ${arg.id} to a file.`);
				} else {
					file = arg;
				}
				tg.File.assert(file);
				// Is the file executable? If so, wrap it, use it as the entrypoint.
				const executableMetadata = await std.file.executableMetadata(file);
				if (executableMetadata) {
					return {
						entrypoint: file,
					};
				} else {
					await arg.store();
					const id = arg.id;
					throw new Error(
						`Non-executable file passed to std.container: ${id}.`,
					);
				}
			} else if (arg instanceof tg.Directory) {
				return {
					layers: [arg],
				};
			} else {
				const object: tg.MaybeMutationMap<ArgObject> = {};
				if ("args" in arg && arg.args !== undefined) {
					object.args = arg.args;
				}
				if ("buildToolchain" in arg && arg.buildToolchain !== undefined) {
					object.buildToolchain = arg.buildToolchain;
				}
				if ("cmd" in arg && arg.cmd !== undefined) {
					object.cmd = arg.cmd;
				}
				if ("entrypoint" in arg && arg.entrypoint !== undefined) {
					object.entrypoint = arg.entrypoint;
				}
				if ("env" in arg && arg.env !== undefined) {
					object.env = arg.env;
				}
				if ("expose" in arg && arg.expose !== undefined) {
					object.expose = arg.expose;
				}
				if ("format" in arg && arg.format !== undefined) {
					object.format = arg.format;
				}
				if ("labels" in arg && arg.labels !== undefined) {
					object.labels = arg.labels;
				}
				if ("layerCompression" in arg && arg.layerCompression !== undefined) {
					object.layerCompression = arg.layerCompression;
				}
				if ("layers" in arg && arg.layers !== undefined) {
					object.layers = arg.layers;
				}
				if ("runtime" in arg && arg.runtime !== undefined) {
					object.runtime = arg.runtime;
				}
				if ("system" in arg && arg.system !== undefined) {
					object.system = arg.system;
				}
				if ("user" in arg && arg.user !== undefined) {
					object.user = arg.user;
				}
				if ("users" in arg && arg.users !== undefined) {
					object.users = arg.users;
				}
				if ("volumes" in arg && arg.volumes !== undefined) {
					object.volumes = arg.volumes;
				}
				if ("workdir" in arg && arg.workdir !== undefined) {
					object.workdir = arg.workdir;
				}
				return object;
			}
		},
		reduce: {
			args: "append",
			buildToolchain: "set",
			cmd: "append",
			...std.args.optional("entrypoint", "set"),
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
			expose: "append",
			format: "set",
			labels: "set",
			layerCompression: "set",
			layers: "append",
			runtime: "set",
			system: "set",
			user: "set",
			users: "append",
			volumes: "append",
			workdir: "set",
		},
	});

	const {
		buildToolchain,
		cmd = [],
		env: envArg,
		format = "docker",
		entrypoint: entrypoint_,
		expose,
		labels,
		layerCompression: layerCompression_,
		layers: layers_ = [],
		runtime: runtime_,
		system: system_,
		user,
		users,
		volumes,
		workdir,
	} = arg;
	const composedEnv = await std.env.compose(envArg ?? null);

	// Write the variables that have literal values to the image configuration, and apply the rest with a wrapper.
	const configEnv = new Map<string, string>();
	const env: std.env.EnvObject = {};
	for (const name of Object.keys(composedEnv).sort()) {
		const value = composedEnv[name];
		const literal = tryLiteralEnvValue(value);
		if (literal !== undefined) {
			configEnv.set(name, literal);
		} else if (value !== undefined) {
			env[name] = value;
		}
	}
	const hasWrappedEnv = Object.keys(env).length > 0;

	// Fill in defaults.
	const runtime = runtime_ ?? true;
	const system = std.triple.archAndOs(system_ ?? std.triple.host());
	const layerCompression =
		format === "docker" ? undefined : (layerCompression_ ?? "zst");

	// Wrap entrypoint artifact.
	// If we have an Array<string>, use that.
	let entrypointArtifact: tg.File | undefined = undefined;
	let entrypointString: Array<string> | undefined = undefined;
	let envApplied = !hasWrappedEnv;
	if (entrypoint_ !== undefined && entrypoint_ !== null) {
		if (Array.isArray(entrypoint_)) {
			entrypointString = entrypoint_;
		} else {
			// Add the env to the entrypoint.
			envApplied = true;
			entrypointArtifact = await std.wrap(entrypoint_, {
				...std.args.optional("buildToolchain", buildToolchain),
				env,
			});

			// Let the image configuration supply literal variables instead of existing wrapper bindings.
			if (configEnv.size > 0) {
				const manifest = await std.wrap.Manifest.read(entrypointArtifact);
				tg.assert(manifest !== undefined, "expected an entrypoint wrapper");
				const references = new Map(
					(await entrypointArtifact.dependencyObjects).map((object) => [
						object.id,
						object,
					]),
				);
				const wrappedEnv = await std.wrap.envObjectFromManifestEnv(
					manifest.env,
					references,
				);
				for (const name of configEnv.keys()) {
					delete wrappedEnv[name];
				}
				const manifestEnv = await std.wrap.manifestEnvFromEnvObject(
					wrappedEnv,
					references,
				);
				tg.assert(manifestEnv !== undefined, "expected a wrapper environment");
				manifest.env = manifestEnv;
				entrypointArtifact = await std.wrap.Manifest.write(
					entrypointArtifact,
					manifest,
					references,
				);
			}
		}
	}

	// Copy the entrypoint with only the files that it loads at run time.
	if (runtime && entrypointArtifact !== undefined) {
		entrypointArtifact = await std.wrap.tryRuntime(entrypointArtifact);
	}

	// Verify that the arguments supplied are correct.
	tg.assert(
		(layers_ ?? []).length > 0 || entrypointArtifact !== undefined,
		"Cannot create a container image without either a root filesystem or entrypoint.",
	);

	// Create the layers for the image.
	// We will always have a rootfs and an entrypoint, we need to determine appropriate values based on the combined args.
	const layers: Array<Layer> = [];
	for (let layerDir of layers_ ?? []) {
		if (runtime) {
			layerDir = await runtimeDirectory(layerDir);
		}
		layers.push(await layer(layerDir, layerCompression));
	}
	if (entrypointArtifact) {
		await entrypointArtifact.store();
		layers.push(
			await layer(
				await tg.directory({ entrypoint: entrypointArtifact }),
				layerCompression,
			),
		);
		if (!entrypointString) {
			entrypointString = ["/entrypoint"];
		}
	}
	if (!envApplied) {
		// Run the entrypoint or the command with an env program that sets the remaining variables.
		envApplied = true;
		let envEntrypoint = await std.wrap(
			await tg.build(std.buildGnuEnv).named("gnu env"),
			{
				...std.args.optional("buildToolchain", buildToolchain),
				env,
			},
		);
		layers.push(
			await layer(
				await tg.directory({ entrypoint: envEntrypoint }),
				layerCompression,
			),
		);
		entrypointString = ["/entrypoint", ...(entrypointString ?? [])];
	}

	// Add user layers if users or user is specified
	if (users !== undefined && users !== null && users.length > 0) {
		const userLayer = await createUsersLayer(users);
		layers.push(await layer(userLayer, layerCompression));
	}

	// Add user layer if user is specified (for backward compatibility and default user setting)
	if (user !== undefined && user !== null) {
		const userLayer = await createUserLayer(user);
		layers.push(await layer(userLayer, layerCompression));
	}

	tg.assert(envApplied);

	// Create the image configuration.
	const config: ImageConfigV1 = {
		...platform(system),
		rootfs: {
			type: "layers",
			diff_ids: layers.map((l) => l.diffId),
		},
		config: {
			Entrypoint: entrypointString ?? [],
			Cmd: cmd ?? [],
		},
	};
	if (configEnv.size > 0) {
		config.config!.Env = Array.from(
			configEnv,
			([name, value]) => `${name}=${value}`,
		);
	}
	if (expose !== undefined && expose !== null) {
		config.config!.ExposedPorts = Object.fromEntries(
			expose.map((key) => [key, {}]),
		);
	}
	if (user !== undefined && user !== null) {
		config.config!.User = user;
	}
	if (volumes !== undefined && volumes !== null && volumes.length > 0) {
		config.config!.Volumes = Object.fromEntries(
			volumes.map((key) => [key, {}]),
		);
	}
	if (workdir !== undefined && workdir !== null) {
		config.config!.WorkingDir = workdir;
	}
	if (labels !== undefined && labels !== null) {
		config.config!.Labels = labels;
	}

	if (format === "docker") {
		return dockerImageFromLayers(config, ...layers);
	} else if (format === "oci") {
		tg.assert(layerCompression !== undefined);
		return ociImageFromLayers(config, layerCompression, ...layers);
	} else {
		throw new Error(`Unsupported image format: ${format}`);
	}
}

export async function dockerImageFromLayers(
	config: ImageConfigV1,
	...layers: Array<Layer>
): Promise<tg.File> {
	// Create an empty image directory.
	let image = tg.directory();

	// Add the config file to the image, using its checksum value as a filename.
	const configFile = await tg.file(tg.encoding.json.encode(config));
	const configFilename = `${(
		await tg.checksum(await configFile.bytes, "sha256")
	).slice("sha256:".length)}.json`;
	image = tg.directory(image, {
		[configFilename]: configFile,
	});

	// Add each layer file to the image directory.
	const layerFilenames = await Promise.all(
		layers.map(async (layer) => {
			// A layer in the Docker format is not compressed, so its diff ID is the checksum of its tarball. Do not read the tarball into memory, because a layer can be larger than the runtime's maximum buffer size.
			const size = await layer.tarball.length;
			const checksum = layer.diffId;
			const checksumValue = checksum.slice("sha256:".length);

			// Add the layer to the image directory, along with the legacy metadata used by older versions of the Docker image spec.
			image = tg.directory(image, {
				[checksumValue]: {
					"layer.tar": layer.tarball,
					json: tg.encoding.json.encode({
						// Use the checksum as a unique layer ID.
						id: checksumValue,

						// The v1.0 Docker image spec uses TarSum for the legacy metadata checksum, but the legacy metadata isn't used by newer versions of Docker. So for now, we use the checksum we already have. To properly support older versions of Docker or other tools that expect this legacy format, we could switch to TarSum for this checksum instead.
						checksum,

						// Add the legacy metadata.
						architecture: config.architecture,
						os: config.os,
						config: config.config,
						Size: size,
						author: "Tangram",
						created: "1970-01-01T00:00:00+00:00",
					}),
				},
			});

			return `${checksumValue}/layer.tar`;
		}),
	);

	// The manifest is an array of manifest entries containing the Config, Layers, and Repotags.
	const manifest = [
		{
			Config: configFilename,
			Layers: layerFilenames,
			RepoTags: [],
		},
	];

	// Add the manifest, along with the legacy `repositories` file.
	image = tg.directory(image, {
		"manifest.json": tg.encoding.json.encode(manifest),
		repositories: tg.encoding.json.encode({}),
	});

	// Create a `.tar` file of the Docker image. This is the format that `docker load` expects.
	return await createTarball(image);
}

export async function ociImageFromLayers(
	config: ImageConfigV1,
	layerCompression: LayerCompressionFormat,
	...layers: Array<Layer>
): Promise<tg.File> {
	let blobs = tg.directory();

	async function addBlob(file: tg.File) {
		// Compute the checksum and the size from the file's handle, because a layer can be larger than the runtime's maximum buffer size.
		const checksum = await tg.checksum(file, "sha256");
		const size = await file.length;
		blobs = tg.directory(blobs, {
			[checksum.replace(":", "/")]: file,
		});
		return { digest: checksum, size };
	}

	const platform: Platform = {
		os: config.os,
		architecture: config.architecture,
		...(config.variant !== undefined ? { variant: config.variant } : {}),
		"os.features": config["os.features"],
		"os.version": config["os.version"],
		...(config.features !== undefined ? { features: config.features } : {}),
	};

	// Add the config as a blob.
	const configDescriptor: ImageDescriptor<typeof MediaTypeV1.imageConfig> = {
		mediaType: MediaTypeV1.imageConfig,
		platform,
		...(await addBlob(await tg.file(tg.encoding.json.encode(config)))),
	};

	// Add the layers as blobs.
	const mediaType =
		layerCompression === "gz"
			? MediaTypeV1.imageLayerTarGzip
			: MediaTypeV1.imageLayerTarZstd;
	const layerDescriptors = await Promise.all(
		layers.map(async (layer) => {
			const descriptor: ImageDescriptor<typeof mediaType> = {
				mediaType,
				platform,
				...(await addBlob(layer.tarball)),
			};
			return descriptor;
		}),
	);

	// Create the container image manifest.
	const manifest: ImageManifestV1 = {
		mediaType: MediaTypeV1.imageManifest,
		schemaVersion: 2,
		config: configDescriptor,
		layers: layerDescriptors,
	};

	// Add the manifest as a blob.
	const manifestDescriptor: ImageDescriptor<typeof MediaTypeV1.imageManifest> =
		{
			mediaType: MediaTypeV1.imageManifest,
			platform,
			...(await addBlob(await tg.file(tg.encoding.json.encode(manifest)))),
		};

	// Create the OCI directory according to the layout specification.
	const directory = tg.directory({
		blobs,
		"oci-layout": tg.file(
			tg.encoding.json.encode({
				imageLayoutVersion: "1.0.0",
			}),
		),
		"index.json": tg.file(
			tg.encoding.json.encode({
				schemaVersion: 2,
				mediaType: MediaTypeV1.imageIndex,
				manifests: [manifestDescriptor],
			}),
		),
	});

	// Tar the result and return it.
	return await createTarball(directory);
}

/**
 * Specification: https://github.com/opencontainers/image-spec/blob/main/manifest.md#image-manifest-property-descriptions
 */
type ImageManifestV1 = {
	schemaVersion: 2;
	mediaType: typeof MediaTypeV1.imageManifest;
	config: ImageDescriptor<typeof MediaTypeV1.imageConfig>;
	layers: Array<ImageDescriptor>;
	subject?: ImageDescriptor<typeof MediaTypeV1.imageManifest>;
	annotations?: Record<string, string>;
	platform?: Platform;
};

type ImageDescriptor<MediaType = string> = {
	mediaType: MediaType;
	digest: string;
	size: number;
	urls?: Array<string>;
	annotations?: Record<string, string>;
	data?: string;
	platform?: Platform;
};

export type Layer = {
	tarball: tg.File;
	diffId: string;
};

export async function layer(
	directory: tg.Directory,
	compressionFormat?: LayerCompressionFormat,
): Promise<Layer> {
	const bundle = await tg.bundle(directory).then(tg.Directory.expect);
	await bundle.store();
	const uncompressed = await createTarball(bundle);
	await uncompressed.store();

	// The diff ID is the checksum of the uncompressed tarball, even when the layer is compressed. Compute it from the file's handle, because a layer can be larger than the runtime's maximum buffer size.
	const diffId = await tg.checksum(uncompressed, "sha256");

	if (compressionFormat === undefined) {
		return { tarball: uncompressed, diffId };
	}
	const tarball = await tg
		.compress(await uncompressed.contents, compressionFormat)
		.then(tg.file);
	await tarball.store();
	return { tarball, diffId };
}

export async function createTarball(
	directory: tg.Unresolved<tg.Directory>,
	compressionFormat?: LayerCompressionFormat,
): Promise<tg.File> {
	const resolved = await tg.resolve(directory);
	return await tg.archive(resolved, "tar", compressionFormat).then(tg.file);
}

export type Platform = {
	architecture: string;
	os: string;
	"os.version"?: string | undefined;
	"os.features"?: Array<string> | undefined;
	variant?: string;
	features?: Array<string>;
};

export function platform(system: string): Platform {
	switch (std.triple.archAndOs(system)) {
		case "x86_64-linux":
			return {
				architecture: "amd64",
				os: "linux",
			};
		case "aarch64-linux":
			return {
				architecture: "arm64",
				os: "linux",
			};
		default:
			throw new Error(`Unsupported system for OCI image: ${system}`);
	}
}

/** The JSON configuration schema for a container image. This format is shared by both the OCI container image spec and the Docker image spec. */
export type ImageConfigV1 = Platform & {
	config?: ImageExecutionConfig;
	rootfs: {
		type: "layers";
		diff_ids: Array<string>;
	};
	history?: Array<ImageHistory>;
};

/** The execution configuration. */
export type ImageExecutionConfig = {
	User?: string;
	ExposedPorts?: Record<string, {}>;
	Env?: Array<string>;
	Entrypoint?: Array<string>;
	Cmd?: Array<string>;
	Volumes?: Record<string, {}>;
	WorkingDir?: string;
	Labels?: Record<string, string>;
	StopSignal?: string;
	ArgsEscaped?: boolean;
	Memory?: number;
	MemorySwap?: number;
	CpuShares?: number;
	Healthcheck?: Record<string, unknown>;
};

export type ImageHistory = {
	created?: string;
	author?: string;
	created_by?: string;
	comment?: string;
	empty_layer?: boolean;
};

async function createUserLayer(username: string): Promise<tg.Directory> {
	return createUsersLayer([username]);
}

async function createUsersLayer(
	userSpecs: Array<string | UserSpec>,
): Promise<tg.Directory> {
	const passwdEntries: Array<string> = [];
	const groupEntries: Array<string> = [];
	const homeDirs: Record<string, tg.Directory> = {};

	let nextUid = 1000;

	for (const userSpec of userSpecs) {
		let user: string,
			group: string,
			uid: number,
			gid: number,
			home: string,
			shell: string;

		if (typeof userSpec === "string") {
			// Parse string format: "username", "username:group", "username:group:uid:gid"
			const parts = userSpec.split(":");
			tg.assert(parts[0]);
			user = parts[0];
			tg.assert(user !== undefined, "Username cannot be empty");
			group = parts[1] ?? user;
			uid = parts[2] ? parseInt(parts[2], 10) : user === "root" ? 0 : nextUid++;
			gid = parts[3] ? parseInt(parts[3], 10) : uid;
			home = user === "root" ? "/root" : `/home/${user}`;
			shell = "/bin/sh";
		} else {
			// UserSpec object
			user = userSpec.name;
			group = userSpec.group ?? user;
			uid = userSpec.uid ?? (user === "root" ? 0 : nextUid++);
			gid = userSpec.gid ?? uid;
			home = userSpec.home ?? (user === "root" ? "/root" : `/home/${user}`);
			shell = userSpec.shell ?? "/bin/sh";
		}

		// Create passwd entry
		passwdEntries.push(`${user}:x:${uid}:${gid}:${user}:${home}:${shell}`);

		// Create group entry
		groupEntries.push(`${group}:x:${gid}:`);

		// Create home directory (except for root)
		if (user !== "root") {
			homeDirs[user] = await tg.directory();
		}
	}

	// Create shell wrapper script that calls /entrypoint sh
	const shellWrapper = tg.file(`#!/entrypoint sh\nexec /entrypoint sh "$@"`, {
		executable: true,
	});

	// Create the user layer directory structure
	const userDir = tg.directory({
		bin: {
			sh: shellWrapper,
		},
		etc: {
			passwd: tg.file(passwdEntries.join("\n") + "\n"),
			group: tg.file(groupEntries.join("\n") + "\n"),
		},
		home: homeDirs,
	});

	return userDir;
}

export namespace MediaTypeV1 {
	export const descriptor = "application/vnd.oci.descriptor.v1+json";
	export const layoutHeader = "application/vnd.oci.layout.header.v1+json";
	export const imageIndex = "application/vnd.oci.image.index.v1+json";
	export const imageManifest = "application/vnd.oci.image.manifest.v1+json";
	export const imageConfig = "application/vnd.oci.image.config.v1+json";
	export const imageLayerTar = "application/vnd.oci.image.layer.v1.tar";
	export const imageLayerTarGzip =
		"application/vnd.oci.image.layer.v1.tar+gzip";
	export const imageLayerTarZstd =
		"application/vnd.oci.image.layer.v1.tar+zstd";
	export const scratch = "application/vnd.oci.scratch.v1+json";
	export const imageLayerNondistributableTar =
		"application/vnd.oci.image.layer.nondistributable.v1.tar";
	export const imageLayerNondistributableTarGzip =
		"application/vnd.oci.image.layer.nondistributable.v1.tar+gzip";
	export const imageLayerNondistributableTarZstd =
		"application/vnd.oci.image.layer.nondistributable.v1.tar+zstd";
}

/** Copy each wrapper in a directory with `std.wrap.runtime`. */
async function runtimeDirectory(
	directory: tg.Directory,
): Promise<tg.Directory> {
	const entries: Record<string, tg.Artifact> = {};
	for await (const [name, artifact] of directory) {
		if (artifact instanceof tg.Directory) {
			entries[name] = await runtimeDirectory(artifact);
		} else if (artifact instanceof tg.File) {
			entries[name] = await std.wrap.tryRuntime(artifact);
		} else {
			entries[name] = artifact;
		}
	}
	const output = await tg.directory(entries);

	return output;
}
