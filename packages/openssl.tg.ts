import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://openssl.org/",
	license: "Apache-2.0",
	name: "openssl",
	repository: "https://github.com/openssl/openssl",
	run: "openssl",
	version: "3.6.4",
	tag: "openssl/3.6.4",
	provides: {
		binaries: ["c_rehash", "openssl"],
		libraries: ["crypto", "ssl"],
	},
};

function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:9bffaa1ad1e07b354c21bd3324ec02fa15579f45a7d0494b3e74bc449b7333ef";
	const owner = name;
	const repo = name;
	const tag = `${name}-${version}`;
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "release",
		tag,
		version,
	});
}

export type Arg = std.autotools.Arg & {
	config?: tg.File.Arg;
};

export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg(
		{
			source: source(),
			buildInTree: true,
			defaultCrossArgs: false,
			defaultCrossEnv: false,
		},
		...args,
	);
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;

	// Build the OS/arch-specific configure command.
	const { arch: hostArch, os: hostOs } = std.triple.components(arg.host);
	const osCompiler =
		hostOs === "darwin"
			? hostArch === "aarch64"
				? "darwin64-arm64"
				: `darwin64-${hostArch}`
			: `${hostOs}-${hostArch}`;

	const configureArgs = ["--libdir=lib"];
	if (arg.build !== arg.host) {
		configureArgs.push(`--cross-compile-prefix=${arg.host}-`);
	}

	let phases = std.phases.arg(arg.phases ?? null, {
		configure: {
			command: tg`perl ./Configure ${osCompiler}`,
			args: configureArgs,
		},
		// NOTE: The full `make install` consists of three steps. The final step installs documentation and takes a disproportionately long time. We just build the first two steps to avoid this.
		install: `make install_sw install_ssldirs`,
	});

	// Build package-specific env defaults (lower precedence than user env).
	const packageEnv: std.env.Arg = {};
	if (arg.build !== arg.host) {
		// To ensure the cross-compile prefix picks up the correct cross compilers.
		packageEnv.CC = "cc";
		packageEnv.CXX = "c++";
	} else if (std.sdk.argObject(arg.sdk)?.toolchain === "llvm") {
		packageEnv.CC = "clang";
		packageEnv.CXX = "clang++";
	}

	const output = await std.autotools.build({
		...arg,
		phases,
		env: std.env.arg(packageEnv, arg.env ?? null),
	});

	// Replace the `c_rehash` perl script with the `rehash` command of the `openssl` executable, which is its C implementation and runs wherever the package does.
	const binary = output.get(`bin/${metadata.run}`).then(tg.File.expect);
	const openssl =
		config === undefined
			? binary
			: std.wrap(binary, {
					env: { OPENSSL_CONF: tg.Mutation.setIfUnset(tg.file(config)) },
					host: arg.host,
				});

	return tg.directory(output, {
		[`bin/${metadata.run}`]: openssl,
		["bin/c_rehash"]: std.wrap(openssl, { args: ["rehash"], host: arg.host }),
		["share/pkgconfig"]: tg.symlink("../lib/pkgconfig"),
	});
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const spec = {
		...std.assert.defaultSpec(metadata),
		binaries: std.assert.binaries(metadata.provides.binaries, {
			c_rehash: { testArgs: ["-h"], snapshot: "Usage: rehash" },
		}),
	};
	return await std.assert.pkg(self, spec);
}
