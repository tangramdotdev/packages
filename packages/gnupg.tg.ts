import * as bzip2 from "bzip2" with { source: "./bzip2" };
import * as libassuan from "libassuan" with { source: "./libassuan.tg.ts" };
import * as libgcrypt from "libgcrypt" with { source: "./libgcrypt.tg.ts" };
import * as libgpgError from "libgpg-error" with {
	source: "./libgpg-error.tg.ts",
};
import * as libksba from "libksba" with { source: "./libksba.tg.ts" };
import * as npth from "npth" with { source: "./npth.tg.ts" };
import * as std from "std" with { source: "./std" };
import { $ } from "std" with { source: "./std" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.gnupg.org",
	license: "GPL-3.0-or-later",
	name: "gnupg",
	repository: "https://dev.gnupg.org/source/gnupg",
	run: "gpg",
	version: "2.5.24",
	tag: "gnupg/2.5.24",
	provides: {
		binaries: ["gpg", "gpg-agent", "gpgconf", "gpgv"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:bf149d01a2b9fcc0e4589b8ae8697d3d5c557ea48ed95a3fa55dd3b1187e6039";
	const extension = ".tar.bz2";
	const base = `https://www.gnupg.org/ftp/gcrypt/${name}`;
	return std.download
		.extractArchive({ base, checksum, name, extension, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		bzip2: bzip2.self,
		libassuan: { build: libassuan.self, kind: "full" },
		libgcrypt: { build: libgcrypt.self, kind: "full" },
		libgpgError: { build: libgpgError.self, kind: "full" },
		libksba: { build: libksba.self, kind: "full" },
		npth: { build: npth.self, kind: "full" },
		zlib: zlib.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

/** Build GnuPG for signing and verifying with local keys: `gpg`, `gpg-agent`, `gpgv`, and `gpgconf`, without the documentation, `gpgsm`, `gpgtar`, the network and smartcard daemons, the keybox daemon, or the optional integrations. The programs look for each other at the paths where the build installed them, so give `gpg` the agent on the `PATH` with `agent-program` in `gpg.conf`, and stop the agent with `gpg-connect-agent --no-autostart killagent /bye` instead of `gpgconf --kill`. */
export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg(
		{
			source: source(),
			deps,
			phases: {
				configure: {
					args: [
						"--disable-ccid-driver",
						"--disable-card-support",
						"--disable-dependency-tracking",
						"--disable-dirmngr",
						"--disable-doc",
						"--disable-gnutls",
						"--disable-gpgsm",
						"--disable-gpgtar",
						"--disable-keyboxd",
						"--disable-ldap",
						"--disable-libdns",
						"--disable-nls",
						"--disable-ntbtls",
						"--disable-photo-viewers",
						"--disable-scdaemon",
						"--disable-sqlite",
						"--disable-tests",
						"--disable-tofu",
						"--disable-tpm2d",
						"--disable-wks-tools",
						"--without-readline",
					],
				},
			},
		},
		...args,
	);
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;
	if (std.triple.os(arg.host) === "linux") {
		// On Linux, the linker needs rpath-link to find the libraries that the GnuPG libraries link when it links the programs.
		const artifacts = await std.deps.artifacts(deps, {
			build: arg.build,
			host: arg.host,
		});
		const libDirs = Object.values(artifacts)
			.filter((artifact): artifact is tg.Directory => artifact !== undefined)
			.map((artifact) => tg`${artifact}/lib`);
		arg.env = await std.env.arg(arg.env ?? null, {
			LDFLAGS: tg.Mutation.suffix(
				tg`-Wl,-rpath-link,${tg.Template.join(":", ...libDirs)}`,
				" ",
			),
		});
	}
	const output = await std.autotools.build(arg);
	if (config === undefined) return output;

	const gpg = await output.get(`bin/${metadata.run}`).then(tg.File.expect);
	return tg.directory(output, {
		[`bin/${metadata.run}`]: std.wrap(gpg, {
			args: ["--options", tg.file(config)],
			host: arg.host,
		}),
	});
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const spec: std.assert.PackageSpec = {
		...std.assert.defaultSpec(metadata),
		binaries: std.assert.allBinaries(metadata.provides.binaries, {
			snapshot: metadata.version,
		}),
	};
	await std.assert.pkg(self, spec);
	await testSign();
	return true;
}

/** Generate an unprotected key in a temporary home, sign a file with a clear signature and a detached signature, and verify both with `gpgv` against the exported public key. */
export async function testSign() {
	return await $`
		set -eu
		export GNUPGHOME=$(mktemp -d)
		echo "agent-program $(command -v gpg-agent)" > "$GNUPGHOME/gpg.conf"
		gpg --batch --passphrase '' --quick-gen-key 'Test <test@example.com>' rsa3072 sign never
		printf 'hello\n' > message
		gpg --batch --digest-algo SHA256 --clearsign --output message.asc message
		gpg --batch --digest-algo SHA256 --armor --detach-sign --output message.sig message
		gpg --batch --export > key.gpg
		gpgv --keyring "$PWD/key.gpg" message.asc
		gpgv --keyring "$PWD/key.gpg" message.sig message
		gpg-connect-agent --no-autostart killagent /bye
		touch ${tg.output}
	`
		.env(self())
		.then(tg.File.expect);
}
