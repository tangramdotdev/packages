import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as std from "std" with { source: "./std" };
import * as wayland from "wayland" with { source: "./wayland.tg.ts" };

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://wayland.freedesktop.org/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "wayland-protocols",
	repository: "https://gitlab.freedesktop.org/wayland/wayland-protocols",
	version: "1.49",
	tag: "wayland-protocols/1.49",
};

export function source() {
	const { name, repository, version } = metadata;
	const base = `${repository}/-/releases/${version}/downloads`;
	const checksum =
		"sha256:ec4c8f74942d6dff7ace8b4ce4764f0ef9ff618a935d974ea77edee2ad240b14";
	return std.download
		.extractArchive({ base, checksum, extension: ".tar.xz", name, version })
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export function deps() {
	return std.deps({
		wayland: { build: wayland.self, kind: "full" },
	});
}

export type Arg = meson.BuildArg & std.deps.Arg<typeof deps>;

export function self(...args: tg.Args<Arg>) {
	return meson.build(
		{
			deps,
			source: source(),
			phases: {
				configure: { args: ["-Dtests=false"] },
				// Put the data-only pkg-config file on the library search path.
				install: {
					post: tg`
						mkdir -p ${tg.output}/lib
						mv ${tg.output}/share/pkgconfig ${tg.output}/lib/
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
	await pkg
		.get("include/wayland-protocols/xdg-shell-enum.h")
		.then(tg.File.expect);
	const tools = std.cc.env({ extended: false, host: std.triple.host() });
	const header = await std.build`
		scanner=$(pkg-config --variable=wayland_scanner wayland-scanner)
		protocols=$(pkg-config --variable=pkgdatadir wayland-protocols)
		"$scanner" client-header "$protocols/stable/xdg-shell/xdg-shell.xml" ${tg.output}
	`
		.env(tools, wayland.self(), pkg)
		.then(tg.File.expect);
	tg.assert((await header.text).includes("struct xdg_surface"));
	return true;
}
