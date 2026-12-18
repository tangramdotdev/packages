import * as ninja from "ninja" with { source: "./ninja.tg.ts" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://mesonbuild.com",
	license: "Apache-2.0",
	name: "meson",
	repository: "https://github.com/mesonbuild/meson",
	version: "1.12.1",
	tag: "meson/1.12.1",
	provides: {
		binaries: ["meson"],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:ab0a6ca09f8ef70c564c8241fb5a23957886a0b53fb58412b5e07eaf07dba743";
	return std.download.fromGithub({
		checksum,
		owner: "mesonbuild",
		repo: name,
		source: "release",
		tag: version,
		version,
	});
}

export type Arg = std.args.BasePackageArg;

/** Build `meson`. */
export async function self(...args: tg.Args<Arg>) {
	const {
		bootstrap,
		build,
		host,
		source: source_,
	} = await std.packages.applyArgs<Arg>(...args);
	const sourceDir = source_ ?? (await source());
	if (bootstrap)
		return tg.directory({
			"bin/meson": tg.file(
				'#!/bin/sh\nexec python3 "$(dirname "$0")/../lib/meson/meson.py" "$@"\n',
				{ executable: true },
			),
			"lib/meson": sourceDir,
		});
	const pythonArtifact = await python.self({ build, host });

	// Run meson.py from the source directory through python's package path, so that meson records `python meson.py` as the command that build backends invoke.
	const meson = await std.wrap(
		tg`exec ${pythonArtifact}/bin/python3 ${sourceDir}/meson.py "$@"`,
		{ build, host },
	);
	return tg.directory({ "bin/meson": meson });
}

export default self;

type Options = {
	parallel?: boolean;
};

export type BuildArg = std.cc.BuildArg & Options;
export type ResolvedArg = std.cc.ResolvedBuildArg & Options;

export function arg(...args: tg.Args<BuildArg>): Promise<ResolvedArg> {
	return std.cc.buildArg(...args);
}

function buildTools(arg: std.cc.EnvArg) {
	const host = arg.build ?? arg.host;
	return std.env.compose(
		std.cc.env(arg),
		tg.build(self, { host }),
		tg.build(ninja.self, { host }),
	);
}

export type ShellArg = Omit<Parameters<typeof buildTools>[0], "host"> & {
	host?: string;
};

export async function shell(...args: tg.Args<ShellArg>) {
	const arg = await std.packages.applyArgs<ShellArg>(...args);
	return std.shell(buildTools(arg));
}

/** Construct a meson package build target. */
export async function build(...args: tg.Args<BuildArg>) {
	const resolved = await arg(...args);
	const {
		build,
		buildDir = "build",
		checksum,
		debug = false,
		env: userEnv,
		host,
		network = false,
		order,
		parallel = true,
		phases: userPhases,
		prefixPath = tg`${tg.output}`,
		processName,
		source,
	} = resolved;
	const env = await std.env.compose(
		resolved.bootstrap ? null : buildTools({ ...resolved, env: null }),
		userEnv ?? null,
	);

	// Configure with the plain build type, so that the compiler environment's flags apply unchanged, forbid subproject downloads, and describe the host machine when cross-compiling.
	const crossArgs = build !== host ? [tg`--cross-file=${crossFile(host)}`] : [];
	const configure = {
		command: "meson",
		args: [
			"setup",
			buildDir,
			tg.template(source),
			tg`--prefix=${prefixPath}`,
			"--libdir=lib",
			"--buildtype=plain",
			"--wrap-mode=nodownload",
			...crossArgs,
		],
	};
	const jobs = parallel ? "$(nproc)" : "1";
	const defaultPhases = {
		configure,
		build: {
			command: "meson",
			args: ["compile", "-C", buildDir, `-j${jobs}`],
		},
		install: {
			command: "meson",
			args: ["install", "-C", buildDir],
		},
		fixup: {
			command: await std.pkgconfig.shellNormalizeCommand(),
		},
	};
	const phases = await std.phases.arg(defaultPhases, userPhases);

	// The build runs on the `build` machine.
	const output = await std.phases
		.run({
			...std.args.optional("bootstrap", resolved.bootstrap),
			...std.args.optional("sandbox", resolved.sandbox),
			checksum: checksum ?? null,
			debug,
			env,
			host: std.triple.archAndOs(build),
			network,
			phases,
			...(order !== undefined && order !== null ? { order } : {}),
			...(processName !== undefined && processName !== null
				? { processName }
				: {}),
		})
		.then(tg.Directory.expect);
	return std.directory.withRun(output, resolved.run);
}

/** A supplied environment must be sufficient even with bootstrap enabled. */
export async function testSuppliedTools() {
	const source = await tg.directory({
		"meson.build": tg.file(
			"project('hello', 'c')\nexecutable('hello', 'main.c', install: true)\n",
		),
		"main.c": tg.file("int main(void) { return 0; }\n"),
	});
	const output = await build({
		bootstrap: true,
		source,
		env: shell({ host: std.triple.host() }),
		phases: { install: { post: 'test -x "$TANGRAM_OUTPUT/bin/hello"' } },
	});
	await std.build`${output}/bin/hello`;
}

export async function test() {
	await testSuppliedTools();
	const spec = std.assert.defaultSpec(metadata);
	await std.assert.pkg(self, spec);
	await testBuild();
	await testPhaseOverrides();
	return true;
}

/** Check that the build helper compiles, installs, and runs a C program that links a shared library, which makes the backend invoke meson internally. */
export async function testBuild() {
	const source = tg.directory({
		"meson.build": `project('hello', 'c')\ngreet = shared_library('greet', 'greet.c', install: true)\nexecutable('hello', 'main.c', link_with: greet, install: true)\n`,
		"greet.c": `#include <stdio.h>\nvoid greet(void) { puts("hello from meson"); }\n`,
		"main.c": `void greet(void);\nint main(void) { greet(); return 0; }\n`,
	});
	const output = await build({ source });
	const hello = await output.get("bin/hello").then(tg.File.expect);
	const stdout = await std.build`${hello} > ${tg.output}`
		.then(tg.File.expect)
		.then((file) => file.text);
	tg.assert(stdout.trim() === "hello from meson");
	return true;
}

/** Check that phase mutations survive argument resolution and apply to the default phases. */
export async function testPhaseOverrides() {
	const source = tg.directory({
		"meson.build": `project('phase-overrides')
run_command('sh', '-c', 'test "$MESON_PHASE_TEST" = 1', check: true)
custom_target('fail', output: 'fail', command: ['sh', '-c', 'exit 1'], build_by_default: true)
install_data('message', install_dir: 'share')
`,
		message: "phase overrides preserved\n",
	});
	const resolved = await arg({
		phases: {
			configure: {
				command: tg.Mutation.prefix("env MESON_PHASE_TEST=1", " "),
			},
			// Skip the deliberately failing target during compilation and installation.
			build: tg.Mutation.unset(),
			install: { args: ["--no-rebuild"] },
		},
		source,
	});
	const output = await build(resolved);
	const message = await output.get("share/message").then(tg.File.expect);
	tg.assert((await message.text) === "phase overrides preserved\n");
	return true;
}

/** Create a meson cross file that names the host's toolchain and machine. */
function crossFile(host: string) {
	const prefix = `${std.sdk.canonicalTriple(host)}-`;
	const cpu = std.triple.arch(host);
	const system = std.triple.os(host);
	return tg.file(
		`[binaries]\nc = '${prefix}cc'\ncpp = '${prefix}c++'\nar = '${prefix}ar'\nstrip = '${prefix}strip'\npkg-config = 'pkg-config'\n\n[host_machine]\nsystem = '${system}'\ncpu_family = '${cpu}'\ncpu = '${cpu}'\nendian = 'little'\n`,
	);
}
