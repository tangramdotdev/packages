import * as rust from "rust" with { source: "../rust" };
import * as std from "std" with { source: "../std" };

import * as libffi from "libffi" with { source: "../libffi.tg.ts" };
import { wrapScripts } from "./tangram.ts";
export type Arg = tg.File;

type Options = std.args.Execution & { env?: std.env.Arg | null };

export async function install(
	pythonArtifactArg: tg.Unresolved<tg.Directory> | undefined,
	requirementsArg: tg.Unresolved<Arg>,
	...args: tg.Args<Options>
) {
	const options = await std.packages.applyArgs<Options>(...args);
	const pythonArtifact = await tg.resolve(pythonArtifactArg ?? null);
	const requirements = await tg.resolve(requirementsArg);
	// Construct an env with the standard C/C++ sdks, the Rust toolchain, Python, and libffi (needed by cffi, a common native extension build dependency).
	const certFile = options.bootstrap
		? null
		: tg`${std.caCertificates()}/cacert.pem`;
	const toolchains = options.bootstrap
		? std.env.compose(pythonArtifact, options.env ?? null)
		: std.env.compose(
				std.sdk(),
				rust.self({ proxy: false }),
				pythonArtifact,
				libffi.self(),
				{
					SSL_CERT_FILE: certFile,
					CARGO_HTTP_CAINFO: certFile,
				},
				options.env ?? null,
			);

	// Download the requirements specified in any requirements.txt files.
	const run = (script: tg.Unresolved<tg.Template>) =>
		std.phases
			.run({
				...std.args.optional("bootstrap", options.bootstrap),
				...std.args.optional("sandbox", options.sandbox),
				checksum: "sha256:any",
				network: true,
				env: toolchains,
				phases: { build: script },
			})
			.then(tg.Directory.expect);
	const downloads = await run(tg`
			mkdir work
			cd work
			mkdir tmp
			export TMPDIR="$PWD/tmp"
			mkdir -p ${tg.output}

			# Set up a writable CARGO_HOME for Rust-based packages.
			mkdir -p "$PWD/.cargo"
			export CARGO_HOME=$PWD/.cargo

			# Download dependencies using the requirements.txt file.
			pip3               \\
				download         \\
				-d ${tg.output}       \\
				--no-deps        \\
				--require-hashes \\
				--disable-pip-version-check \\
				-r ${requirements}`);

	let installedBins = tg.directory();
	let installedSitePackages = await tg.directory();

	// For each download, install to a local directory.
	for await (const [name, file] of downloads) {
		const installed = await run(tg`
				mkdir work
				cd work
				cp "${file}" "${name}"
				mkdir tmp
				export TMPDIR="$PWD/tmp"
				export PYTHONUSERBASE=${tg.output}
				mkdir -p ${tg.output}

				# Set up a writable CARGO_HOME for Rust-based packages.
				mkdir -p "$PWD/.cargo"
				export CARGO_HOME=$PWD/.cargo

				pip3                          \\
					install                     \\
					--no-warn-script-location   \\
					--disable-pip-version-check \\
					--user                      \\
					--no-deps                   \\
				"${name}"`);

		// Get any site-packages or bin directories that were installed by pip.
		const lib = await installed.tryGet("lib");
		if (!(lib instanceof tg.Directory)) continue;
		const version = Object.keys(await lib.entries).find((name) =>
			name.startsWith("python"),
		);
		const sitePackages = await lib.tryGet(`${version}/site-packages`);
		if (!(sitePackages instanceof tg.Directory)) {
			continue;
		}

		const bin = await installed.tryGet("bin");

		// Attempt a structural merge of the site packages directories.
		installedSitePackages = await mergeSitePackages(
			installedSitePackages,
			sitePackages,
		);

		// If there are any bins, copy them to the bin directory.
		if (bin) {
			installedBins = tg.directory(installedBins, tg.Directory.expect(bin));
		}
	}

	// Create the installed environment containing a "bin" and "site-packages" directory by merging the things installed from source and from pip.
	const installed = await tg.directory({
		["bin"]: installedBins,
		["lib/python3/site-packages"]: installedSitePackages,
	});

	const interpreter = pythonArtifact
		? await tg.symlink(tg`${pythonArtifact}/bin/python3`)
		: undefined;

	return wrapScripts(
		interpreter,
		await tg`${installed}/lib/python3/site-packages`,
		installed,
	);
}

/** Detect any potentially conflicting installations in a site-packages directory and merge if necessary. */
async function mergeSitePackages(output: tg.Directory, input: tg.Directory) {
	for await (const [name, artifact] of input) {
		// Resolve symlinks.
		let installed = await output.tryGet(name);
		if (installed instanceof tg.Symlink) {
			installed = await installed.resolve();
		}

		// Detect conflicting directories and merge, otherwise override.
		if (installed instanceof tg.Directory && artifact instanceof tg.Directory) {
			output = await tg.directory(output, {
				[name]: tg.directory(installed, artifact),
			});
			continue;
		} else {
			output = await tg.directory(output, { [name]: artifact });
		}
	}

	return output;
}
