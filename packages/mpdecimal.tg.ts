import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://www.bytereef.org/mpdecimal/index.html",
	license: "Simplified BSD",
	name: "mpdecimal",
	version: "4.0.1",
	tag: "mpdecimal/4.0.1",
	provides: {
		headers: ["mpdecimal.h", { name: "decimal.hh", language: "c++" as const }],
		libraries: ["mpdec", "mpdec++"],
	},
};

async function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:96d33abb4bb0070c7be0fed4246cd38416188325f820468214471938545b1ac8";
	const base = `https://www.bytereef.org/software/mpdecimal/releases`;
	const extension = ".tar.gz";
	return std.download
		.extractArchive({
			checksum,
			base,
			name,
			version,
			extension,
		})
		.then(tg.Directory.expect)
		.then(std.directory.unwrap);
}

export type Arg = std.autotools.Arg;

export function self(...args: tg.Args<Arg>) {
	return std.autotools.build({ source: source() }, ...args);
}

export default self;

export async function test() {
	const spec = {
		...std.assert.defaultSpec(metadata),
		libraries: std.assert.libraries(metadata.provides.libraries, {
			"mpdec++": {
				language: "c++",
				testSource: `
					#include <decimal.hh>
					int main() {
						decimal::Decimal x("42");
						return x == decimal::Decimal(42) ? 0 : 1;
					}
				`,
			},
		}),
	};
	return await std.assert.pkg(self, spec);
}
