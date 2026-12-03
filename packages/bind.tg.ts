import * as libcap from "libcap" with { source: "./libcap.tg.ts" };
import * as libiconv from "libiconv" with { source: "./libiconv.tg.ts" };
import * as liburcu from "liburcu" with { source: "./liburcu.tg.ts" };
import * as libuv from "libuv" with { source: "./libuv.tg.ts" };
import * as libxml2 from "libxml2" with { source: "./libxml2.tg.ts" };
import * as openssl from "openssl" with { source: "./openssl.tg.ts" };
import * as std from "std" with { source: "./std" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.isc.org/bind/",
	license: "MPL-2.0",
	name: "bind",
	repository: "https://gitlab.isc.org/isc-projects/bind9",
	version: "9.20.24",
	tag: "bind/9.20.24",
	provides: {
		binaries: [
			"arpaname",
			"delv",
			"dig",
			"dnssec-cds",
			"dnssec-dsfromkey",
			"dnssec-importkey",
			"dnssec-keyfromlabel",
			"dnssec-keygen",
			"dnssec-ksr",
			"dnssec-revoke",
			"dnssec-settime",
			"dnssec-signzone",
			"dnssec-verify",
			"host",
			"mdig",
			"named-checkconf",
			"named-checkzone",
			"named-compilezone",
			"named-journalprint",
			"named-rrchecker",
			"nsec3hash",
			"nslookup",
			"nsupdate",
		],
		libraries: ["dns", "isc", "isccc", "isccfg", "ns"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:989fef1fc88ea59d04cd86f854dca5a4616a20a9968bcdde3c1a3668ab36be08";
	const extension = ".tar.xz";
	const base = `https://downloads.isc.org/isc/bind9/${version}`;
	return std.download
		.extractArchive({ checksum, base, name, version, extension })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		libcap: {
			build: libcap.build,
			kind: "runtime",
			when: { hostOs: "linux" },
		},
		libiconv: {
			build: libiconv.build,
			kind: "runtime",
			when: { hostOs: "darwin" },
		},
		liburcu: liburcu.build,
		libuv: libuv.build,
		libxml2: libxml2.build,
		openssl: openssl.build,
		zlib: zlib.build,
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
					args: [
						"--disable-doh",
						"--disable-geoip",
						"--without-cmocka",
						"--without-gssapi",
						"--without-json-c",
						"--without-libidn2",
						"--without-libnghttp2",
						"--without-lmdb",
						"--without-maxminddb",
					],
				},
			},
		},
		...args,
	);

	const os = std.triple.os(arg.host);

	// On Linux, the linker needs help finding sibling libraries in the build tree.
	// We customize the build phase to pass LDFLAGS with rpath-link directly to make.
	let setRuntimeLibraryPath = arg.setRuntimeLibraryPath ?? false;
	let phases = arg.phases ?? null;
	if (os === "linux") {
		setRuntimeLibraryPath = true;
		phases = await std.phases.arg(phases, {
			build: tg`
				TOP="$(pwd)"
				RPATH_LINK=""
				for lib in isc dns ns isccfg isccc; do
					RPATH_LINK="$RPATH_LINK -Wl,-rpath-link,$TOP/lib/$lib/.libs"
				done
				make LDFLAGS="$LDFLAGS $RPATH_LINK" -j$(nproc)
			`,
		});
	}

	let output = await std.autotools.build({
		...arg,
		setRuntimeLibraryPath,
		phases,
	});

	// On Linux, wrap all ELF binaries with the package's lib directory to ensure
	// transitive library dependencies like libns are found at runtime.
	if (os === "linux") {
		const libDir = await output.get("lib").then(tg.Directory.expect);
		const libraryPaths = [libDir];
		const binDir = await output.get("bin").then(tg.Directory.expect);
		for await (const [name, artifact] of binDir) {
			if (artifact instanceof tg.File) {
				const { format } = await std.file.executableMetadata(artifact);
				if (format === "elf") {
					const unwrapped = binDir.get(name).then(tg.File.expect);
					const wrapped = std.wrap(unwrapped, { libraryPaths });
					output = await tg.directory(output, {
						[`bin/${name}`]: wrapped,
					});
				}
			}
		}
	}

	return output;
}

export default build;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await build(...args));

	return directory;
}

export async function test() {
	const os = std.triple.os(std.triple.host());
	const runtimeDeps: Array<tg.Unresolved<tg.Directory>> = [
		liburcu.build(),
		libuv.build(),
		libxml2.build(),
		openssl.build(),
		zlib.build(),
	];
	if (os === "darwin") {
		runtimeDeps.push(libiconv.build());
	} else if (os === "linux") {
		runtimeDeps.push(libcap.build());
	}
	const spec = {
		...std.assert.defaultSpec(metadata),
		binaries: std.assert.allBinaries(metadata.provides.binaries, {
			skipRun: true,
		}),
		libraries: std.assert.allLibraries(metadata.provides.libraries, {
			pkgConfigName: false,
			staticlib: false,
			runtimeDeps,
		}),
	};
	return await std.assert.pkg(build, spec);
}
