import * as bzip2 from "bzip2" with { source: "./bzip2" };
import * as libarchive from "libarchive" with { source: "./libarchive.tg.ts" };
import * as openssl from "openssl" with { source: "./openssl.tg.ts" };
import * as std from "std" with { source: "./std" };
import * as xz from "xz" with { source: "./xz.tg.ts" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: {
		exports: ["default", "build", "runtime"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://sourceware.org/elfutils/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "GPL-3.0-or-later",
	name: "elfutils",
	repository: "https://sourceware.org/git/?p=elfutils.git;a=summary",
	version: "0.195",
	tag: "elfutils/0.195",
	provides: {
		binaries: [
			"eu-addr2line",
			"eu-ar",
			"eu-elfclassify",
			"eu-elfcmp",
			"eu-elfcompress",
			"eu-elflint",
			"eu-findtextrel",
			"eu-nm",
			"eu-objdump",
			"eu-readelf",
			"eu-size",
			"eu-stack",
			"eu-strings",
			"eu-strip",
			"eu-unstrip",
		],
		headers: ["libelf.h", "gelf.h"],
		libraries: ["elf", "dw", "asm"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:37629fdf7f1f3dc2818e138fca2b8094177d6c2d0f701d3bb650a561218dc026";
	const extension = ".tar.bz2";
	const base = `https://sourceware.org/elfutils/ftp/${version}`;
	return await std.download
		.extractArchive({ base, checksum, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		bzip2: bzip2.build,
		libarchive: libarchive.build,
		openssl: openssl.build,
		xz: xz.build,
		zlib: zlib.build,
	});
}

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function build(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{
			source: source(),
			deps,
			env: {
				CFLAGS: tg.Mutation.suffix("-Wno-format-nonliteral", " "),
			},
			phases: {
				configure: {
					args: [
						"--enable-deterministic-archives",
						"--program-prefix=eu-",
						"--disable-nls",
						"--disable-rpath",
						"--enable-install-elfh",
						"--without-libiconv-prefix",
						"--without-libintl-prefix",
						// FIXME - figure out how to get debuginfod to build.
						"--disable-debuginfod",
						"--enable-libdebuginfod=dummy",
					],
				},
			},
		},
		...args,
	);

	// The linker needs rpath-link to find the transitive .so deps referenced by libarchive.so and by the internal libelf.so and libdw.so during the build.
	const artifacts = await std.deps.artifacts(deps, arg);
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

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

export async function test() {
	const runtimeDeps = [zlib.build(), xz.build(), bzip2.build()];
	return await std.assert.pkg(build, {
		...std.assert.defaultSpec(metadata),
		libraries: [
			{ name: "elf", runtimeDeps },
			{ name: "dw", runtimeDeps },
			{ name: "asm", runtimeDeps },
		],
	});
}
