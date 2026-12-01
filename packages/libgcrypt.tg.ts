import * as libgpgError from "libgpg-error" with {
	source: "./libgpg-error.tg.ts",
};
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "build"] },
	homepage: "https://www.gnupg.org/software/libgcrypt/",
	license: "LGPL-2.1-or-later",
	name: "libgcrypt",
	repository: "https://dev.gnupg.org/source/libgcrypt",
	version: "1.12.4",
	tag: "libgcrypt/1.12.4",
	provides: {
		headers: ["gcrypt.h"],
		libraries: ["gcrypt"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:d77f68f48879510e79a2f65977ccc68981781ea0923e5bdffac2a193ea3d660e";
	const extension = ".tar.bz2";
	const base = `https://www.gnupg.org/ftp/gcrypt/${name}`;
	return std.download
		.extractArchive({ base, checksum, name, extension, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		libgpgError: { build: libgpgError.build, kind: "full" },
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function build(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{
			source: source(),
			deps,
			phases: {
				configure: {
					args: ["--disable-dependency-tracking", "--disable-doc"],
				},
			},
		},
		...args,
	);

	// The linker needs rpath-link to find libgpg-error, which libgcrypt links, when it links the test programs.
	const artifacts = await std.deps.artifacts(deps, {
		build: arg.build,
		host: arg.host,
	});
	const libDirs = Object.values(artifacts)
		.filter((artifact): artifact is tg.Directory => artifact !== undefined)
		.map((artifact) => tg`${artifact}/lib`);
	const env = std.env.arg(arg.env ?? null, {
		LDFLAGS: tg.Mutation.suffix(
			tg`-Wl,-rpath-link,${tg.Template.join(":", ...libDirs)}`,
			" ",
		),
	});
	return std.autotools.build({ ...arg, env });
}

export default build;

export async function test() {
	const spec: std.assert.PackageSpec = {
		...std.assert.defaultSpec(metadata),
		// The header includes gpg-error.h, which the header check cannot find because it compiles with this package alone.
		headers: [],
		libraries: std.assert.allLibraries(["gcrypt"], {
			runtimeDeps: [libgpgError.build()],
			staticlib: false,
		}),
	};
	return await std.assert.pkg(build, spec);
}
