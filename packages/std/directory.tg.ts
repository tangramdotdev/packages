import * as std from "./tangram.ts";

/** Add a relative link to the selected executable after packaging the output. */
export async function withRun(
	directory: tg.Unresolved<tg.Directory>,
	run?: string,
): Promise<tg.Directory> {
	const output = await tg.resolve(directory);
	if (run === undefined) return output;
	tg.assert(
		run &&
			run !== "." &&
			run !== ".." &&
			!run.includes("/") &&
			!run.includes("\0"),
		"expected the name of an executable in the bin directory",
	);
	const executable = await output.tryGet(`bin/${run}`);
	tg.assert(
		executable instanceof tg.File && (await executable.executable),
		`expected an executable at bin/${run}`,
	);
	if (run === "run") return output;
	const bin = await output.get("bin").then(tg.Directory.expect);
	tg.assert(
		!("run" in (await bin.entries)),
		"the package already provides bin/run",
	);
	return tg.directory(output, { "bin/run": tg.symlink(run) });
}

/** Apply `std.unwrap` to the executables in bin, sbin, and libexec. Leave other files unchanged. */
export async function unwrapped(
	directory: tg.Directory,
	host: string,
	arg?: Pick<std.sdk.UnwrappedArg, "libraries">,
) {
	for (const name of ["bin", "libexec", "sbin"]) {
		const binaries = await directory.tryGet(name);
		if (!(binaries instanceof tg.Directory)) continue;
		const entries: Record<string, tg.File> = {};
		for await (const [path, entry] of binaries.walk()) {
			const artifact =
				entry instanceof tg.Symlink
					? await directory.get(`${name}/${path}`)
					: entry;
			tg.assert(
				!(entry instanceof tg.Symlink && artifact instanceof tg.Directory),
				"unwrapped executable directories cannot contain directory symlinks",
			);
			if (artifact instanceof tg.File && (await artifact.executable)) {
				entries[path] = await std.unwrap(artifact, host, arg);
			}
		}
		directory = await tg.directory(directory, {
			[name]: tg.directory(binaries, entries),
		});
	}

	return directory;
}

/** Filter the contents of a directory according to a predicate. */
export async function filter(
	directory: tg.Unresolved<tg.Directory>,
	predicate: (name: string, artifact: tg.Artifact) => boolean,
) {
	const dir = await tg.resolve(directory);
	let ret = dir;
	for await (const [name, artifact] of dir) {
		if (!predicate(name, artifact)) {
			ret = await tg.directory(ret, { [`${name}`]: null });
		}
	}
	return ret;
}

/** Produce a directory containing only the named subdirectories if present. */
export async function keepSubdirectories(
	directory: tg.Unresolved<tg.Directory>,
	...subdirectories: Array<string>
) {
	return filter(
		directory,
		(name: string, artifact: tg.Artifact) =>
			subdirectories.includes(name) && artifact instanceof tg.Directory,
	);
}

/** If the given directory contains a single child directory, return the inner child. */
export async function unwrap(directory: tg.Directory) {
	return await std.download.unwrapDirectory(directory);
}

/** Generate a `std.assert.Provides` object for a given directory. */
export async function provides(
	directory: tg.Directory,
): Promise<std.assert.Provides> {
	const binaries: Array<string> = [];
	const headers: Array<string> = [];
	const libraries: Array<std.assert.LibrarySpec> = [];
	const binDir = await directory.tryGet("bin");

	// Collect executables.
	if (binDir instanceof tg.Directory) {
		for await (let [name, artifact] of binDir) {
			if (artifact instanceof tg.File && (await artifact.executable)) {
				binaries.push(name);
			}
		}
	}

	// Collect headers.
	const includeDir = await directory.tryGet("include");
	if (includeDir instanceof tg.Directory) {
		async function collectHeaders(
			dir: tg.Directory,
			prefix: string = "",
		): Promise<void> {
			for await (let [name, artifact] of dir) {
				if (artifact instanceof tg.File && name.endsWith(".h")) {
					headers.push(prefix ? `${prefix}/${name}` : name);
				} else if (artifact instanceof tg.Directory) {
					await collectHeaders(artifact, prefix ? `${prefix}/${name}` : name);
				}
			}
		}
		await collectHeaders(includeDir);
	}

	// Collect libraries.
	const libDir = await directory.tryGet("lib");
	if (libDir instanceof tg.Directory) {
		const libraryMap = new Map<
			string,
			{
				staticlib: boolean;
				dylib: boolean;
				hasPkgConfig: boolean;
			}
		>();

		// Check for pkgconfig files
		const pkgconfigDir = await libDir.tryGet("pkgconfig");
		const pkgconfigFiles = new Set<string>();
		if (pkgconfigDir instanceof tg.Directory) {
			for await (let [name, artifact] of pkgconfigDir) {
				if (artifact instanceof tg.File && name.endsWith(".pc")) {
					pkgconfigFiles.add(name.slice(0, -3)); // remove .pc
				}
			}
		}

		for await (let [name, artifact] of libDir) {
			if (!(artifact instanceof tg.File)) continue;

			// Match library patterns
			// For static libraries: libfoo.a
			const staticMatch = name.match(/^lib([^/]+)\.a$/);
			// For dynamic libraries: libfoo.dylib, libfoo.so, libfoo.0.dylib, libfoo.so.0
			const dylibMatch = name.match(
				/^lib([^/]+?)(?:\.\d+)*\.(so|dylib)(?:\.\d+)*$/,
			);

			if (staticMatch || dylibMatch) {
				const baseName = (staticMatch || dylibMatch)?.[1];
				if (!baseName) continue;

				const libInfo = libraryMap.get(baseName) || {
					staticlib: false,
					dylib: false,
					hasPkgConfig: pkgconfigFiles.has(baseName),
				};
				if (staticMatch) libInfo.staticlib = true;
				if (dylibMatch) libInfo.dylib = true;
				libraryMap.set(baseName, libInfo);
			}
		}

		// Convert map entries to appropriate format
		for (const [name, info] of libraryMap) {
			// Use string form only if both lib types and pkgconfig file all exist
			if (info.staticlib && info.dylib && info.hasPkgConfig) {
				libraries.push(name);
			} else {
				// Use object form if missing either lib type or pkgconfig
				const spec: std.assert.LibrarySpec = {
					name,
					staticlib: info.staticlib,
					dylib: info.dylib,
				};
				// Only include pkgConfigName if the file exists
				if (info.hasPkgConfig) {
					spec.pkgConfigName = name;
				}
				libraries.push(spec);
			}
		}
	}

	return {
		...(binaries.length > 0 && { binaries }),
		...(headers.length > 0 && { headers }),
		...(libraries.length > 0 && { libraries }),
	};
}

export async function testKeepSubdirectories() {
	// Include two entries to drop, so that dropping one cannot mask a failure to
	// accumulate the removals.
	let orig = await tg.directory({
		a: tg.directory(),
		b: tg.directory(),
		c: tg.directory(),
		d: tg.directory(),
	});

	let filtered = await keepSubdirectories(orig, "a", "c");

	tg.assert((await filtered.tryGet("a")) instanceof tg.Directory, "kept a");
	tg.assert((await filtered.tryGet("c")) instanceof tg.Directory, "kept c");
	tg.assert((await filtered.tryGet("b")) === null, "dropped b");
	tg.assert((await filtered.tryGet("d")) === null, "dropped d");
}

export async function testWithRun() {
	const file = tg.file("#!/bin/sh\nexit 0\n", { executable: true });
	const original = await tg.directory({
		bin: { program: file, alias: tg.symlink("program"), data: tg.file("data") },
	});
	tg.assert((await withRun(original)).id === original.id);
	const output = await withRun(original, "alias");
	const bin = await output.get("bin").then(tg.Directory.expect);
	const link = (await bin.entries).run;
	tg.assert(link instanceof tg.Symlink && (await link.path) === "alias");
	tg.assert(
		(await output.get("bin/run")).id === (await original.get("bin/program")).id,
	);
	tg.assert((await withRun(output, "run")).id === output.id);

	for (const name of [
		"",
		".",
		"..",
		"../bin/program",
		"/program",
		"missing",
		"data",
	]) {
		const rejected = await withRun(original, name).then(
			() => false,
			() => true,
		);
		tg.assert(rejected, `expected the builder to reject ${name}`);
	}
	const rejected = await withRun(output, "program").then(
		() => false,
		() => true,
	);
	tg.assert(rejected, "expected the builder to preserve the existing bin/run");
}
