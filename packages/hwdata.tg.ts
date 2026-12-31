import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://github.com/vcrhonek/hwdata",
	license: "GPL-2.0-or-later OR XFree86-1.0",
	name: "hwdata",
	repository: "https://github.com/vcrhonek/hwdata",
	version: "0.414",
	tag: "hwdata/0.414",
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:553944a95d4ffedab13745a16a9fa552394f05b273b4a8318b11b0d456b23159";
	return std.download.fromGithub({
		checksum,
		owner: "vcrhonek",
		repo: name,
		source: "tag",
		tag: `v${version}`,
	});
}

export type Arg = std.autotools.Arg;

export function self(...args: tg.Args<Arg>) {
	return std.autotools.build(
		{
			buildInTree: true,
			source: source(),
			phases: {
				configure: { args: ["--disable-blacklist"] },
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
	const output = await tg.build(self);
	await output.get("lib/pkgconfig/hwdata.pc").then(tg.File.expect);
	for (const name of ["pci.ids", "pnp.ids", "usb.ids"]) {
		await output.get(`share/hwdata/${name}`).then(tg.File.expect);
	}
	return true;
}
