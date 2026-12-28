import * as std from "std" with { source: "../std" };
import zlib from "zlib-ng" with { source: "../zlib-ng.tg.ts" };

export const VERSION = "1.101.0" as const;

/** Use the pinned stable release by default. A date selects an archived channel manifest. */
export function distribution(channel: string) {
	const match = /^(stable|beta|nightly)(?:-(\d{4}-\d{2}-\d{2}))?$/.exec(
		channel,
	);
	tg.assert(match, `unsupported Rust channel: ${channel}`);
	const [, name, date] = match;
	const release = channel === "stable" ? VERSION : name;
	const url = `https://static.rust-lang.org/dist/${date ? date + "/" : ""}channel-rust-${release}.toml`;
	const checksum: tg.Checksum =
		channel === "stable"
			? "sha256:b750ac42a1da37e4f7cb272b27926dccfd7832a5c502ec5706a4bb9c6e1f441f"
			: "sha256:any";
	return { url, checksum };
}

/** Read the channel from a live workspace or an immutable source. */
export async function projectChannel(source: string | tg.Directory) {
	let text: string;
	if (typeof source === "string") {
		const path = tg.path.join(source, "rust-toolchain.toml");
		if (!(await tg.host.exists(path))) return undefined;
		text = tg.encoding.utf8.decode(await tg.host.readFile(path));
	} else {
		const file = await source.tryGet("rust-toolchain.toml");
		if (!(file instanceof tg.File)) return undefined;
		text = await file.text;
	}
	const toml = tg.encoding.toml.decode(text) as {
		toolchain?: { channel?: string };
	};
	const channel = toml.toolchain?.channel;
	// Numeric project pins use the stable release supplied by this package.
	return channel && /^\d+\.\d+(?:\.\d+)?$/.test(channel) ? "stable" : channel;
}

/** Install the compiler components for the canonical host and target triples. */
export async function compiler(
	arg: {
		channel?: string;
		development?: boolean;
		host?: string;
		targets?: string[];
	} = {},
) {
	const host = arg.host ?? std.sdk.canonicalTriple(std.triple.host());
	const channel = arg.channel ?? "stable";
	const targets = new Set(arg.targets);
	targets.delete(host);

	// Select the compiler components and any additional standard libraries.
	const manifestBlob = await std.download(distribution(channel));
	const manifestFile = await tg.file(manifestBlob as tg.Blob);
	const manifest = tg.encoding.toml.decode(await manifestFile.text) as Manifest;
	const packages: Record<string, tg.Unresolved<tg.Artifact>> = {};
	function add(name: string, target: string, required = false) {
		const pkg = manifest.pkg[name]?.target[target];
		if (!pkg?.available) {
			tg.assert(
				!required,
				`the ${channel} toolchain does not provide ${name} for ${target}`,
			);
			return;
		}
		const key = target === host ? name : `${name}-${target}`;
		packages[key] = std.download.extractArchive({
			checksum: `sha256:${pkg.xz_hash}`,
			url: pkg.xz_url,
		});
	}
	for (const name of manifest.profiles.minimal) add(name, host);
	if (arg.development) {
		for (const tool of ["clippy", "rustfmt"]) {
			add(manifest.renames[tool]?.to ?? tool, host, true);
		}
	}
	for (const target of targets) add("rust-std", target);
	const packagesArtifact = tg.directory(packages);

	// The rust-std installers only copy files. The host SDK provides the tools for installation and the rust-objcopy proxy.
	const env = await std.env.arg(tg.build(std.sdk, { host }));

	// Install each package.
	let rustInstall = await std.build`
			for package in ${packagesArtifact}/*/* ; do
				echo "Installing $package"
				bash "$package/install.sh" --prefix="${tg.output}"
				chmod -R +w "${tg.output}"
			done
		`
		.env(env)
		.then(tg.Directory.expect);

	// Make LLVM's zlib dependency available to programs that load it from the sysroot.
	const zlibArtifact = await zlib({ host });
	const zlibName =
		std.triple.os(host) === "darwin" ? "libz.1.dylib" : "libz.so.1";
	rustInstall = await tg.directory(rustInstall, {
		[`lib/${zlibName}`]: tg.symlink({
			artifact: zlibArtifact,
			path: `lib/${zlibName}`,
		}),
	});

	// Let rust-objcopy load LLVM from the sysroot.
	const objcopy = `lib/rustlib/${host}/bin/rust-objcopy`;
	rustInstall = await tg.directory(rustInstall, {
		[objcopy]: std.stripProxy({
			build: host,
			buildToolchain: env,
			host,
			runtimeLibraryPath: tg`${rustInstall}/lib`,
			stripCommand: await rustInstall.get(objcopy).then(tg.File.expect),
		}),
	});

	// Wrap the Rust binaries.
	const executables = [
		"bin/cargo",
		"bin/rust-gdb",
		"bin/rust-gdbgui",
		"bin/rust-lldb",
	];

	const subcommands = ["bin/cargo-clippy", "bin/cargo-fmt"];
	const gnuLinux =
		std.triple.os(host) === "linux" && std.triple.environment(host) !== "musl";
	if (arg.development) {
		executables.push("bin/clippy-driver", "bin/rustfmt");
		if (!gnuLinux) executables.push(...subcommands);
	}

	const darwin = std.triple.os(host) === "darwin";
	const shell = darwin
		? std.wrap.defaultShell({ includeUtils: false })
		: undefined;
	const wrappers: Record<string, tg.Unresolved<tg.File>> = {};

	function wrap(executable: string, sysroot: tg.Directory) {
		// On macOS, the loader can report a hard link to the compiler driver in another installation. Supply the sysroot unless the caller selects one.
		if (shell && (executable === "bin/rustc" || executable === "bin/rustdoc")) {
			return std.wrap(shell, {
				args: [
					"-c",
					tg`
export DYLD_LIBRARY_PATH="${sysroot}/lib\${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"
for arg in "$@"; do
	case "$arg" in
		--sysroot|--sysroot=*) exec "$0" "$@" ;;
	esac
done
exec "$0" --sysroot "${sysroot}" "$@"
`,
					tg`${sysroot}/${executable}`,
				],
			});
		}

		const unwrapped = sysroot.get(executable).then(tg.File.expect);
		return std.wrap(unwrapped, {
			libraryPaths: [{ path: tg`${sysroot}/lib`, preserve: true }],
		});
	}

	for (const executable of executables) {
		wrappers[executable] = wrap(executable, rustInstall);
	}

	// Rustdoc starts the compiler in the sysroot that contains its driver library. Give it the wrapped compiler so the loader can find its libraries.
	const rustc = wrap("bin/rustc", rustInstall);
	wrappers["bin/rustc"] = rustc;
	const docRoot = await tg.directory(rustInstall, { "bin/rustc": rustc });
	wrappers["bin/rustdoc"] = wrap("bin/rustdoc", docRoot);

	// The Cargo subcommands look for their drivers beside /proc/self/exe, which points to the loader on Linux.
	if (arg.development && gnuLinux) {
		const { ldso, libDir } = await std.sdk.toolchainComponents({
			env,
			host,
			target: host,
		});
		tg.assert(ldso);
		const drivers = tg.directory({ ...wrappers, "bin/ld.so": ldso });
		const interpreter = {
			kind: "normal" as const,
			executable: tg.symlink(tg`${drivers}/bin/ld.so`),
			args: [
				"--inhibit-cache",
				"--library-path",
				tg`${libDir}:${rustInstall}/lib`,
			],
		};
		for (const executable of subcommands) {
			const unwrapped = rustInstall.get(executable).then(tg.File.expect);
			wrappers[executable] = std.wrap(unwrapped, { interpreter });
		}
	}

	return tg.directory(wrappers);
}

type Manifest = {
	pkg: Record<string, { target: Record<string, Component> }>;
	profiles: { minimal: string[] };
	renames: Record<string, { to: string }>;
};

type Component =
	| { available: false }
	| { available: true; xz_hash: string; xz_url: string };
