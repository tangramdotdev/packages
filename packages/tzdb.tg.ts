import * as std from "std" with { source: "./std" };
import * as bash from "bash" with { source: "./bash.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "build", "runtime"] },
	homepage: "https://www.iana.org/time-zones",
	name: "tzdb",
	license: "https://github.com/eggert/tz/blob/main/LICENSE",
	repository: "https://github.com/eggert/tz",
	version: "2026c",
	tag: "tzdb/2026c",
	provides: {
		binaries: ["zdump", "zic"],
		libraries: [
			{ name: "tz", dylib: false, staticlib: true, pkgConfigName: false },
		],
	},
};

export async function source(): Promise<tg.Directory> {
	const { version } = metadata;
	const checksum =
		"sha256:99fcce3d468fbb94b9395db2d4a83777ffdf7740a1890ba2e52e8ae089cc8e3b";
	const owner = "eggert";
	const repo = "tz";
	const tag = `${version}`;
	return std.download.fromGithub({
		checksum,
		owner,
		repo,
		source: "tag",
		tag,
	});
}

export type Arg = std.autotools.Arg;

export async function build(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{
			source: source(),
			buildInTree: true,
			env: {
				CC: "cc",
			},
			phases: {
				configure: tg.Mutation.unset(),
				build: tg.Mutation.unset(),
				install: tg`make TOPDIR="${tg.output}" install`,
			},
		},
		...args,
	);

	// On macOS, disable gettext to avoid libintl dependency.
	const os = std.triple.os(arg.host);
	if (os === "darwin") {
		arg.env = await std.env.arg(arg.env ?? null, {
			CFLAGS: tg.Mutation.suffix("-DHAVE_GETTEXT=0", " "),
		});
	}

	let output = await std.autotools.build(arg);

	// tzselect is a shell script, wrap it.
	const unwrapped = await output.get("usr/bin/tzselect").then(tg.File.expect);
	output = await tg.directory(output, {
		["usr/bin/tzselect"]: bash.wrapScript(unwrapped, arg.host),
	});

	// Add toplevel binary symlinks.
	output = await tg.directory(output, {
		bin: {
			tzselect: tg.symlink("../usr/bin/tzselect"),
			zdump: tg.symlink("../usr/bin/zdump"),
			zic: tg.symlink("../usr/sbin/zic"),
		},
		lib: tg.symlink("./usr/lib"),
	});

	return output;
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
			testArgs: ["--help"],
			snapshot: "usage",
		}),
	};
	await std.assert.pkg(runtime, {
		binaries: [
			...spec.binaries,
			{
				name: "tzselect",
				testArgs: ["--version"],
				snapshot: "tzselect (tzcode)",
			},
		],
	});
	return await std.assert.pkg(build, spec);
}
