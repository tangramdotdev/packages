import * as std from "std" with { source: "./std" };
import * as coreutils from "coreutils" with { source: "./coreutils.tg.ts" };
import * as tzdb from "tzdb" with { source: "./tzdb.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.sudo.ws/",
	license: "https://github.com/sudo-project/sudo/blob/main/LICENSE.md",
	name: "sudo",
	repository: "https://github.com/sudo-project/sudo",
	run: "sudo",
	version: "1.9.17p2",
	tag: "sudo/1.9.17p2",
	provides: {
		binaries: ["cvtsudoers", "sudo", "sudoreplay"],
	},
};

export async function source(): Promise<tg.Directory> {
	const { name, version } = metadata;
	const checksum =
		"sha256:4a38a1ab3adb1199257edc2a7c4a2bd714665eb605b04368843b06dada2cfcfb";
	const owner = "sudo-project";
	const repo = name;
	const tag = `v${version}`;
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "release",
		tag,
		version,
	});
}

export function deps() {
	return std.deps({
		coreutils: { build: coreutils.self, kind: "buildtime" },
		tzdb: { build: tzdb.self, kind: "full" },
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		keepPath?: boolean;
	};

export async function self(...args: tg.Args<Arg>) {
	// Extract custom options first.
	const customOptions = await tg.Args.apply<
		Arg,
		tg.ValueOrMaybeMutationMap<Arg>,
		Arg
	>({
		args: args as tg.Args<Arg>,
		map: async (arg) => arg,
		reduce: {},
	});
	const keepPath = customOptions.keepPath ?? true;
	const build_ = customOptions.build ?? customOptions.host ?? std.triple.host();
	const host = customOptions.host ?? std.triple.host();

	const { tzdb: tzdbArtifact, coreutils: coreutilsArtifact } =
		await std.deps.artifacts(deps, { build: build_, host });
	tg.assert(tzdbArtifact !== undefined);
	tg.assert(coreutilsArtifact !== undefined);

	const tzDir = await tzdbArtifact
		.get("usr/share/zoneinfo")
		.then(tg.Directory.expect);

	const configure = {
		body: {
			args: [
				"--enable-package-building",
				"--enable-static-sudoers",
				"--enable-tempfiles.d=no",
				"--with-env-editor",
				"--with-rundir=/tmp/sudo",
				tg`--with-tzdir=${tzDir}`,
			],
		},
		post: tg`
			cat >> pathnames.h <<'EOF'
				#undef _PATH_MV
				#define _PATH_MV "${coreutilsArtifact}/bin/mv"
			EOF
		`,
	};

	// `install_uid`/`install_gid` default to 0, and chown to an unmapped id fails in the sandbox.
	const install = {
		args: [
			"install_uid=$(id -u)",
			"install_gid=$(id -g)",
			"sudoers_uid=$(id -u)",
			"sudoers_gid=$(id -g)",
			tg`sysconfdir=${tg.output}/etc`,
			"rundir=/tmp/dummy",
			"vardir=/tmp/dummy",
			"DESTDIR=/",
		],
	};
	const phases = { configure, install };

	const arg = await std.autotools.arg(
		{
			source: source(),
			deps,
			phases,
		},
		...args,
	);

	let output = await std.autotools.build(arg);

	// Add wheel and path configuration.
	if (keepPath) {
		output = await tg.directory(output, {
			["etc/sudoers.d"]: {
				tangram: `Defaults env_keep += "PATH"\nDefaults !secure_path\n`,
			},
		});
	}

	return output;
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
		// sudo refuses to run under the sandbox's "no new privileges" flag.
		binaries: std.assert.binaries(metadata.provides.binaries, {
			sudo: { skipRun: true },
		}),
	};
	return await std.assert.pkg(self, spec);
}

export async function image() {
	const sudoArtifact = await self();
	const sudoEtc = await sudoArtifact.get("etc").then(tg.Directory.expect);
	const env = std.env(sudoArtifact);
	const script = "whoami && sudo -u tangram whoami";
	const image = std.image(env, {
		cmd: ["bash", "-c", script],
		layers: [tg.directory({ etc: sudoEtc })],
		users: ["root:root:0:0", "tangram"],
	});
	return image;
}
