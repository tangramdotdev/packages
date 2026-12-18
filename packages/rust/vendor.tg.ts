import * as std from "std" with { source: "../std" };
import { quote } from "./build_script.tg.ts";
import type { ResolvedArg } from "./cargo.tg.ts";

/** Shared targets and live workspaces use Cargo's registry unless the caller requests vendoring. */
export async function prepare(arg: ResolvedArg, tools: std.env.EnvObject) {
	const { manifestSubdir, source } = arg;
	let config: tg.Template;
	if (arg.useCargoVendor) {
		config = await cargoVendor(arg, tools);
	} else {
		if (typeof source === "string" || arg.targetDir) return null;
		const lock = source
			.get(tg.path.join(manifestSubdir, "Cargo.lock"))
			.then(tg.File.expect);
		const directory = tg.build(vendorDependencies, lock);
		config = await tg`
[source.crates-io]
replace-with = "vendored-sources"

[source.vendored-sources]
directory = "${directory}"`;
	}

	return tg`export CARGO_HOME="$work/cargo"
mkdir -p "$CARGO_HOME"
cat > "$CARGO_HOME/config.toml" <<'CONFIG'
${config}
CONFIG`;
}

/** Run Cargo with the build's tools and bind its source configuration to the downloaded directory. */
async function cargoVendor(arg: ResolvedArg, tools: std.env.EnvObject) {
	const { bootstrap, manifestSubdir, sandbox, source } = arg;
	const path =
		typeof source === "string"
			? quote(source)
			: tg.build(extractCargoManifests, source);
	const execute = sandbox ? std.build : std.run;
	let builder = execute(std.sh({ bootstrap: !!bootstrap })`
		${sandbox ? 'export HOME="$PWD" CARGO_HOME="$PWD"' : ""}
		mkdir -p "$TANGRAM_OUTPUT/tg_vendor_dir"
		cd "$TANGRAM_OUTPUT"
		cargo vendor --versioned-dirs --locked --manifest-path ${path}/${quote(manifestSubdir ?? ".")}/Cargo.toml tg_vendor_dir > config
	`).env(tools);
	if (sandbox) builder = builder.checksum("sha256:any").network(true);
	if (!bootstrap)
		builder = builder.env({
			CARGO_HTTP_CAINFO: tg`${std.caCertificates()}/cacert.pem`,
		});

	const result = await builder.then(tg.Directory.expect);
	const config = await result.get("config").then(tg.File.expect);
	const text = await config.text;
	if (!text.trim()) return tg.template();
	tg.assert(text.includes("tg_vendor_dir"));
	const directory = await result.get("tg_vendor_dir").then(tg.Directory.expect);
	return tg.Template.join(directory, ...text.split("tg_vendor_dir"));
}

/** Keep changes outside the manifests out of Cargo's download inputs. */
export async function extractCargoManifests(
	source: tg.Directory,
): Promise<tg.Directory> {
	const entries: Record<string, tg.Artifact> = {};
	for await (const [name, entry] of source) {
		if (entry instanceof tg.Directory && name !== "node_modules") {
			const child = await extractCargoManifests(entry);
			if (Object.keys(await child.entries).length) entries[name] = child;
		} else if (
			entry instanceof tg.File &&
			(name === "Cargo.toml" || name === "Cargo.lock")
		) {
			entries[name] = entry;
		}
	}
	if (!entries["Cargo.toml"]) return tg.directory(entries);

	// Cargo validates that each package has a target.
	const empty = tg.file("");
	return tg.directory(entries, { "src/lib.rs": empty, "src/main.rs": empty });
}

/** Download the crates at the versions and checksums in the lockfile. */
export async function vendorDependencies(cargoLock: tg.File) {
	type CargoLock = {
		package: Array<{
			name: string;
			version: string;
			source?: string;
			checksum?: string;
		}>;
	};

	const lock = tg.encoding.toml.decode(await cargoLock.text) as CargoLock;
	const downloads = lock.package
		.filter((pkg) => pkg.source?.startsWith("registry+"))
		.map(async (pkg) => {
			tg.assert(pkg.checksum);
			const checksum: tg.Checksum = `sha256:${pkg.checksum}`;
			const name = `${pkg.name}-${pkg.version}`;
			const url = `https://static.crates.io/crates/${pkg.name}/${name}.crate`;
			const artifact = await std.download
				.extractArchive({ checksum, url })
				.then(tg.Directory.expect);
			const child = await artifact.get(name).then(tg.Directory.expect);
			return { [name]: vendorPackage(child, checksum) };
		});

	return tg.directory(...downloads);
}

/** Strip extraneous files from a downloaded crate and generate .cargo-checksum.json. */
async function vendorPackage(
	pkg: tg.Directory,
	checksum: tg.Checksum,
): Promise<tg.Directory> {
	const source = await tg.directory(pkg, {
		".cargo_vcs_info.json": null,
		".gitignore": null,
		"Cargo.toml.orig": null,
	});

	const files: Record<string, string> = {};
	for await (const [path, entry] of source.walk()) {
		if (entry instanceof tg.Directory) continue;
		tg.assert(
			entry instanceof tg.File,
			"found a symlink in the downloaded Cargo artifact",
		);
		const hash = await tg.checksum(await entry.bytes, "sha256");
		files[path] = hash.replace("sha256:", "");
	}
	const manifest = { files, package: checksum.replace("sha256:", "") };
	return tg.directory(source, {
		".cargo-checksum.json": tg.file(JSON.stringify(manifest)),
	});
}
