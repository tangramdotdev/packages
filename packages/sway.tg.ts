import * as jsonC from "json-c" with { source: "./json-c.tg.ts" };
import * as meson from "meson" with { source: "./meson.tg.ts" };
import * as pango from "pango" with { source: "./pango.tg.ts" };
import * as std from "std" with { source: "./std" };
import * as wlroots from "wlroots" with { source: "./wlroots.tg.ts" };
import * as xkeyboardConfig from "xkeyboard-config" with {
	source: "./xkeyboard-config.tg.ts",
};

export const metadata = {
	builds: {
		exports: ["default", "self"],
		hosts: ["aarch64-linux", "x86_64-linux"],
	},
	homepage: "https://swaywm.org/",
	hostPlatforms: ["aarch64-linux", "x86_64-linux"],
	license: "MIT",
	name: "sway",
	repository: "https://github.com/swaywm/sway",
	version: "1.12",
	tag: "sway/1.12",
	provides: { binaries: ["sway", "swaybar", "swaymsg", "swaynag"] },
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:a7b1becc217433c11c6284d36bcea0687b87b77b0ed26a384565292ec321f2b1";
	return std.download.fromGithub({
		checksum,
		owner: "swaywm",
		repo: name,
		source: "release",
		tag: version,
		version,
	});
}

export async function deps() {
	return {
		...(await pango.deps()),
		...(await wlroots.deps()),
		...(await std.deps({
			jsonC: jsonC.self,
			pango: pango.self,
			wlroots: wlroots.self,
		})),
	};
}

export type Arg = meson.BuildArg &
	std.deps.Arg<typeof deps> & {
		config?: tg.File.Arg;
	};

export async function self(...args: tg.Args<Arg>) {
	const { config, ...arg }: meson.ResolvedArg & Pick<Arg, "config"> =
		await meson.arg(
			{
				deps,
				source: source(),
				// Keep /etc/sway in the config search path and stage the installation in the output.
				prefixPath: "/",
				phases: {
					prepare:
						'export LDFLAGS="${LDFLAGS:-} -Wl,-rpath-link,$LIBRARY_PATH"',
					configure: {
						args: ["-Dauto_features=disabled", "-Ddefault-wallpaper=false"],
					},
					install: { args: [tg`--destdir=${tg.output}`] },
				},
			},
			...args,
		);
	std.assert.supportedHost(arg.host, metadata);
	const output = await meson.build(arg);
	const { libinput } = await std.deps.artifacts(deps, arg);
	tg.assert(libinput);
	const keyboard = await tg.build(xkeyboardConfig.self, { host: arg.host });

	const sway = await output.get("bin/sway").then(tg.File.expect);
	return tg.directory(output, {
		"bin/sway": std.wrap(sway, {
			args: config === undefined ? [] : ["--config", tg.file(config)],
			env: {
				LIBINPUT_QUIRKS_DIR: tg.Mutation.setIfUnset(
					tg`${libinput}/share/libinput`,
				),
				XKB_CONFIG_ROOT: tg.Mutation.setIfUnset(tg`${keyboard}/share/X11/xkb`),
			},
			host: arg.host,
		}),
	});
}

export default self;

export async function test() {
	const output = await self({
		config: `
			swaybg_command -
			output * mode 1280x800
			exec swaymsg -r -t get_outputs && swaymsg -q exit 2>/dev/null
		`,
	});
	const result = await std.build`
		export XDG_RUNTIME_DIR=$(mktemp -d)
		WLR_BACKENDS=headless WLR_RENDERER=pixman timeout 15 sway > ${tg.output}
	`
		.env(output)
		.then(tg.File.expect);
	const [display] = JSON.parse(await result.text);
	tg.assert(
		display.active &&
			display.current_mode.width === 1280 &&
			display.current_mode.height === 800,
	);
	return std.assert.pkg(self, {
		binaries: metadata.provides.binaries.map((name) => ({
			name,
			snapshot: metadata.version,
			exitOnErr: name !== "swaynag",
		})),
	});
}
