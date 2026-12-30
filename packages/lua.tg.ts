import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.lua.org",
	license: "MIT",
	name: "lua",
	repository: "https://github.com/lua/lua",
	run: "lua",
	version: "5.4.9",
	tag: "lua/5.4.9",
	provides: {
		binaries: ["lua", "luac"],
		headers: ["lua.h", "lualib.h", "lauxlib.h"],
		libraries: [{ name: "lua", dylib: false, staticlib: true }],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:2335b6c582a52654f94612bf10d2f4672805d05329aa6568b1d8cd9e5c6fb8e6";
	return std
		.download({
			url: `https://www.lua.org/ftp/${name}-${version}.tar.gz`,
			checksum,
			mode: "extract",
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = std.autotools.Arg & {
	config?: tg.File.Arg;
};

export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg(
		{
			buildInTree: true,
			order: ["prepare", "build", "install"],
			prefixArg: "none",
			source: source(),
		},
		...args,
	);
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;

	// Build without readline, build the static library as position independent code, so that shared libraries such as librpmio can link it, and write a pkg-config file, which the upstream Makefile does not install.
	const platform =
		std.triple.os(arg.host) === "darwin"
			? "generic SYSCFLAGS=-DLUA_USE_MACOSX"
			: "linux";
	const { version } = metadata;
	const majorMinor = version.split(".").slice(0, 2).join(".");
	const pkgConfig = `prefix=\${pcfiledir}/../..
exec_prefix=\${prefix}
libdir=\${exec_prefix}/lib
includedir=\${prefix}/include

Name: Lua
Description: An extensible extension language
Version: ${version}
Libs: -L\${libdir} -llua -lm
Cflags: -I\${includedir}
`;
	const phases = std.phases.arg(arg.phases ?? null, {
		build: `make ${platform} -j"$(nproc)" CC=cc MYCFLAGS=-fPIC`,
		install: tg`make install INSTALL_TOP=${tg.output}`,
	});
	const output = await std.autotools.build({ ...arg, phases });
	const pkgConfigFile = tg.file(pkgConfig);
	const directory = await tg.directory(output, {
		["lib/pkgconfig/lua.pc"]: pkgConfigFile,
		[`lib/pkgconfig/lua${majorMinor}.pc`]: tg.symlink("lua.pc"),
	});
	if (config === undefined) return directory;

	const path = `bin/${metadata.run}`;
	const binary = await output.get(path).then(tg.File.expect);
	return tg.directory(directory, {
		[path]: std.wrap(binary, {
			env: { LUA_INIT: tg.Mutation.setIfUnset(tg`@${tg.file(config)}`) },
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
	const spec = {
		...std.assert.defaultSpec(metadata),
		binaries: std.assert.binaries(metadata.provides.binaries, {
			lua: { testArgs: ["-v"], snapshot: `Lua ${metadata.version}` },
			luac: { testArgs: ["-v"], snapshot: `Lua ${metadata.version}` },
		}),
	};
	return await std.assert.pkg(self, spec);
}
