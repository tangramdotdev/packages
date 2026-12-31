import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as perl from "perl" with { source: "./perl" };
import * as python from "python" with { source: "./python" };
import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://www.freedesktop.org/wiki/Software/XKeyboardConfig/",
	license: "MIT",
	name: "xkeyboard-config",
	repository:
		"https://gitlab.freedesktop.org/xkeyboard-config/xkeyboard-config",
	version: "2.48",
	tag: "xkeyboard-config/2.48",
};

export function source() {
	const { name, version } = metadata;
	const base =
		"https://xorg.freedesktop.org/archive/individual/data/xkeyboard-config";
	const checksum =
		"sha256:b77041324f0109f77161ee43743fe04baa485866af8460d31e476ad3f7648fd5";
	return std.download
		.extractArchive({ base, checksum, extension: ".tar.xz", name, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		perl: { build: perl.self, kind: "buildtime" },
		python: { build: python.self, kind: "buildtime" },
	});
}

export type Arg = meson.BuildArg & std.deps.Arg<typeof deps>;

export function self(...args: tg.Args<Arg>) {
	return meson.build(
		{
			deps,
			source: source(),
			phases: {
				configure: { args: ["-Dnls=false"] },
				install: {
					post: tg`
						mkdir -p ${tg.output}/lib
						mv ${tg.output}/share/pkgconfig ${tg.output}/lib/
						sed -i 's|${tg.output}|\${pcfiledir}/../..|g' ${tg.output}/lib/pkgconfig/xkeyboard-config-2.pc
						ln -sfn ../xkeyboard-config-2 ${tg.output}/share/X11/xkb
					`,
				},
			},
		},
		...args,
	);
}

export default self;

export async function test() {
	const pkg = await tg.build(self);
	await pkg.get("lib/pkgconfig/xkeyboard-config-2.pc").then(tg.File.expect);
	await pkg.get("share/xkeyboard-config-2/rules/evdev").then(tg.File.expect);
	await pkg.get("share/xkeyboard-config-2/symbols/us").then(tg.File.expect);
	return true;
}
