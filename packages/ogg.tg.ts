import * as std from "std" with { source: "./std" };
import * as cmake from "cmake" with { source: "./cmake" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://xiph.org/ogg",
	name: "ogg",
	version: "1.3.6",
	tag: "ogg/1.3.6",
	provides: {
		libraries: [{ name: "ogg", dylib: false }],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:5c8253428e181840cd20d41f3ca16557a9cc04bad4a3d04cce84808677fa1061";
	return std
		.download({
			url: `https://downloads.xiph.org/releases/ogg/libogg-${version}.tar.xz`,
			checksum,
			mode: "extract",
		})
		.then(tg.Directory.expect)
		.then((d) => d.get(`lib${name}-${version}`))
		.then(tg.Directory.expect);
}

export type Arg = cmake.BuildArg;

export function self(...args: tg.Args<Arg>) {
	return cmake.build(
		{
			source: source(),
		},
		...args,
	);
}

export function pkgConfig(...args: tg.Args<Arg>) {
	return std.env.arg({
		PKG_CONFIG_PATH: tg.Mutation.suffix(tg`${self(...args)}/lib/pkgconfig`, ":"),
	});
}

export default self;

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
