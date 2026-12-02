import * as attr from "attr" with { source: "./attr" };
import * as bash from "bash" with { source: "./bash.tg.ts" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "build", "runtime"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://git.kernel.org/pub/scm/libs/libcap/libcap.git",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "https://git.kernel.org/pub/scm/libs/libcap/libcap.git/tree/License",
	name: "libcap",
	repository: "https://git.kernel.org/pub/scm/libs/libcap/libcap.git",
	version: "2.78",
	tag: "libcap/2.78",
	provides: {
		binaries: ["capsh", "getcap", "setcap", "getpcaps"],
		libraries: ["cap"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const extension = ".tar.xz";
	const checksum =
		"sha256:0d621e562fd932ccf67b9660fb018e468a683d7b827541df27813228c996bb11";
	const base = `https://www.kernel.org/pub/linux/libs/security/linux-privs/libcap2`;
	let source = await std.download
		.extractArchive({ checksum, base, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);

	// Wrap the mkcapshdoc.sh script to use bash, to avoid the shebang failing to find /bin/bash.
	const scriptSubpath = "progs/mkcapshdoc.sh";
	const mkCapShDoc = await source.get(scriptSubpath).then(tg.File.expect);
	const wrappedMkCapShDoc = await bash.wrapScript(
		mkCapShDoc,
		std.triple.host(),
	);
	source = await tg.directory(source, {
		[scriptSubpath]: wrappedMkCapShDoc,
	});

	return source;
}

export function deps() {
	return std.deps({
		attr: attr.build,
	});
}

const install = tg`
	set -x
	mkdir -p ${tg.output}/bin ${tg.output}/lib/pkgconfig
	bins="capsh getcap setcap getpcaps"
	for bin in $bins; do
		install -m 0755 "progs/$bin" "${tg.output}/bin"
	done
	install -d "${tg.output}/include/sys" "${tg.output}/include/uapi/linux"
	install -m 0644 libcap/include/sys/*.h "${tg.output}/include/sys"
	install -m 0644 libcap/include/uapi/linux/*.h "${tg.output}/include/uapi/linux"
	install -m 0644 libcap/libcap.pc "${tg.output}/lib/pkgconfig"
	install -m 0644 libcap/libcap.a "${tg.output}/lib"
	install -m 0755 libcap/libcap.so.${metadata.version} "${tg.output}/lib"
	cd ${tg.output}/lib
	ln -s libcap.so.${metadata.version} libcap.so.2
	ln -s libcap.so.2 libcap.so`;

export type Arg = std.autotools.Arg & std.deps.Arg<typeof deps>;

export async function build(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{
			source: source(),
			deps,
			buildInTree: true,
			phases: {
				configure: tg.Mutation.unset(),
				install,
			},
		},
		...args,
	);
	std.assert.supportedHost(arg.host, metadata);
	return std.autotools.build(arg);
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

export async function test() {
	const spec = {
		...std.assert.defaultSpec(metadata),
		binaries: std.assert.allBinaries(metadata.provides.binaries, {
			testArgs: ["-h"],
			snapshot: "usage:",
		}),
	};
	return await std.assert.pkg(build, spec);
}
