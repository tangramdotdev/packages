import grep from "gnugrep" with { source: "./gnugrep.tg.ts" };
import * as m4 from "m4" with { source: "./m4.tg.ts" };
import * as perl from "perl" with { source: "./perl" };
import * as std from "std" with { source: "./std" };
import { $ } from "std" with { source: "./std" };
import * as zlib from "zlib-ng" with { source: "./zlib-ng.tg.ts" };

export const metadata = {
	builds: { exports: ["default", "self", "runtime"] },
	homepage: "https://www.gnu.org/software/autoconf/",
	license: "GPL-3.0-or-later",
	name: "autoconf",
	repository: "https://git.savannah.gnu.org/git/autoconf.git",
	run: "autoconf",
	version: "2.73",
	tag: "autoconf/2.73",
	provides: {
		binaries: [
			"autoconf",
			"autoheader",
			"autom4te",
			"autoreconf",
			"autoscan",
			"autoupdate",
			"ifnames",
		],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:9fd672b1c8425fac2fa67fa0477b990987268b90ff36d5f016dae57be0d6b52e";
	return std.download.fromGnu({
		name,
		version,
		checksum,
		compression: "xz",
	});
}

export function deps() {
	return std.deps({
		perl: { build: perl.self, kind: "buildtime" },
		zlib: zlib.self,
	});
}

export type Arg = std.autotools.Arg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const options = await std.autotools.arg(
		{
			source: source(),
			deps,
		},
		...args,
	);
	const { config, ...arg }: typeof options & Pick<Arg, "config"> = options;

	// Resolve the Perl interpreter for the installed scripts.
	const { perl: perlArtifact } = await std.deps.artifacts(deps, arg);
	tg.assert(perlArtifact !== undefined);

	let autoconf = await std.autotools.build(arg);

	// Patch the autom4te.cfg file.
	autoconf = await patchAutom4teCfg(autoconf, {
		...std.args.optional("env", arg.env),
		...std.args.optional("sdk", arg.sdk),
	});

	const shareDirectory = await autoconf.get("share").then(tg.Directory.expect);
	const macroDirectory = await tg`${shareDirectory}/autoconf`;
	const interpreter = await tg.symlink({
		artifact: perlArtifact,
		path: "bin/perl",
	});

	// Override the absolute M4 path that configure wrote into the Perl scripts.
	const m4Artifact = m4.self({ build: arg.build, host: arg.host });
	const env = {
		autom4te_perllibdir: macroDirectory,
		AUTOM4TE_CFG:
			config === undefined
				? tg`${macroDirectory}/autom4te.cfg`
				: tg.file(config),
		M4: tg.Mutation.setIfUnset(tg`${m4Artifact}/bin/m4`),
		M4PATH: tg.Mutation.suffix(macroDirectory, ":"),
		PERL5LIB: tg.Mutation.suffix(macroDirectory, ":"),
	};
	const autom4te = await std.wrap(
		tg.symlink({
			artifact: autoconf,
			path: "bin/autom4te",
		}),
		{
			interpreter,
			args: ["-B", macroDirectory],
			env: std.env.arg(
				grep({ build: arg.build, host: arg.host }),
				m4Artifact,
				env,
				{ AC_MACRODIR: tg.Mutation.suffix(macroDirectory, ":") },
			),
		},
	);

	// Run every script with the packaged Perl interpreter, including autoconf.
	const wrapScript = (name: string, extra?: tg.Unresolved<std.env.Arg>) =>
		std.wrap(autoconf.get(`bin/${name}`).then(tg.File.expect), {
			interpreter,
			env: std.env.compose(env, { AUTOM4TE: autom4te }, extra ?? null),
		});
	const autoconfScript = wrapScript("autoconf", {
		trailer_m4: tg.Mutation.setIfUnset(
			tg`${macroDirectory}/autoconf/trailer.m4`,
		),
	});
	const autoheader = wrapScript("autoheader");

	return tg.directory(autoconf, {
		bin: {
			autoconf: autoconfScript,
			autoheader,
			autom4te,
			autoreconf: wrapScript("autoreconf", {
				AUTOCONF: autoconfScript,
				AUTOHEADER: autoheader,
			}),
			autoscan: wrapScript("autoscan"),
			autoupdate: wrapScript("autoupdate"),
			ifnames: wrapScript("ifnames"),
		},
	});
}

export async function patchAutom4teCfg(
	autoconf: tg.Directory,
	...args: tg.Args<{ env?: std.env.Arg; sdk?: std.sdk.Arg }>
): Promise<tg.Directory> {
	const arg = await std.packages.applyArgs<{
		env?: std.env.Arg;
		sdk?: std.sdk.Arg;
	}>(...args);
	const autom4teCfg = await autoconf.get("share/autoconf/autom4te.cfg");
	tg.assert(autom4teCfg instanceof tg.File);

	const lines = (await autom4teCfg.text).split("\n");

	// This patch step needs a real compiler, so an `sdk: "none"` argument contributes nothing here.
	const sdkArg = std.sdk.argObject(arg.sdk);

	let contents = tg``;
	for (const line of lines) {
		let newLine: PromiseLike<tg.Template> | string = line;
		if (line.includes("args: --prepend-include")) {
			newLine = tg`args: -B '${autoconf}/share/autoconf'`;
		}
		contents = tg`${contents}${newLine}\n`;
	}

	const patchedAutom4teCfg = await $`
			cat <<'EOF' | tee ${tg.output}
			${contents}
		`
		.env(arg.env ?? {})
		.env(std.sdk(...(sdkArg !== undefined ? [sdkArg] : [])))
		.then(tg.File.expect);

	return tg.directory(autoconf, {
		["share/autoconf/autom4te.cfg"]: patchedAutom4teCfg,
	});
}

export default self;

/** Build a `bin` directory with the executables, which depend only on the files that they load at run time, so that a bundle or an image of them does not hold the toolchain that built them. */
export async function runtime(...args: tg.Args<Arg>) {
	const directory = await std.wrap.runtimeBin(await self(...args));

	return directory;
}

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	await std.assert.pkg(self, spec);

	const autoconf = await self();
	const output = await std.build`
		printf '%s\\n' 'AC_INIT([probe], [1.0])' 'AC_OUTPUT' > configure.ac
		${autoconf}/bin/autoconf
		./configure --version > ${tg.output}
	`.then(tg.File.expect);
	tg.assert((await output.text).includes("probe configure 1.0"));

	return true;
}
