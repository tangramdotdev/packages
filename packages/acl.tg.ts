import * as attr from "attr" with { source: "./attr" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: {
		exports: ["default", "build", "runtime"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://savannah.nongnu.org/projects/acl",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "GPL-2.0-or-later",
	name: "acl",
	repository: "https://git.savannah.nongnu.org/cgit/acl.git",
	version: "2.4.0",
	tag: "acl/2.4.0",
	provides: {
		binaries: ["chacl", "getfacl", "setfacl"],
		headers: ["acl/libacl.h", "sys/acl.h"],
		libraries: ["acl"],
	},
};

export async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:e661131456d2708a01c614a0f400e11d7d1bfaeb6f3e74b75bb980b72f0161a3";
	const base = `https://download-mirror.savannah.gnu.org/releases/${name}`;
	const mirrorBases = [
		`https://www.mirrorservice.org/sites/download.savannah.gnu.org/releases/${name}`,
		`https://mirror.csclub.uwaterloo.ca/nongnu/${name}`,
		`https://mirror.easyname.at/nongnu/${name}`,
		`https://savannah.c3sl.ufpr.br/${name}`,
		`https://download.savannah.gnu.org/releases/${name}`,
	];
	const extension = ".tar.xz";
	const archive = std.download.packageArchive({ name, version, extension });
	const mirrors = mirrorBases.map((mirrorBase) => `${mirrorBase}/${archive}`);
	return std.download
		.extractArchive({ base, checksum, extension, mirrors, name, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		attr: attr.build,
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
						"--disable-dependency-tracking",
						"--disable-rpath",
						"--disable-silent-rules",
					],
				},
			},
		},
		...args,
	);
	std.assert.supportedHost(arg.host, metadata);

	const isCross = arg.build !== arg.host;
	let env = arg.env ?? null;
	if (isCross) {
		const attrArtifact = await std.deps.artifacts(deps, {
			build: arg.build,
			host: arg.host,
		});
		if (attrArtifact.attr) {
			env = await std.env.arg(env, {
				LDFLAGS: tg.Mutation.prefix(tg`-L${attrArtifact.attr}/lib`, " "),
			});
		}
	}

	return std.autotools.build({ ...arg, env });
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
		binaries: [
			{ name: "chacl", testArgs: [], snapshot: "Usage:", exitOnErr: false },
			std.assert.displaysVersion("getfacl", metadata.version),
			std.assert.displaysVersion("setfacl", metadata.version),
		],
		libraries: [{ name: "acl", runtimeDeps: [attr.build()] }],
	};
	return await std.assert.pkg(build, spec);
}
