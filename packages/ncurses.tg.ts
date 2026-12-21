import * as std from "std" with { source: "./std" };

export const metadata = {
	builds: { exports: ["default", "self"] },
	homepage: "https://invisible-island.net/ncurses/",
	license: "https://invisible-island.net/ncurses/ncurses-license.html",
	name: "ncurses",
	version: "6.6",
	tag: "ncurses/6.6",
	provides: {
		headers: [
			"ncursesw/curses.h",
			{ name: "ncursesw/cursesw.h", language: "c++" as const },
			"ncursesw/eti.h",
			"ncursesw/form.h",
			"ncursesw/menu.h",
			"ncursesw/ncurses_dll.h",
			"ncursesw/panel.h",
			"ncursesw/term.h",
			"ncursesw/term_entry.h",
			"ncursesw/termcap.h",
			"ncursesw/unctrl.h",
		],
		libraries: [
			"formw",
			"menuw",
			"ncursesw",
			{ name: "ncurses++w", language: "c++" as const },
			"panelw",
		],
	},
};

export function source() {
	const { name, version } = metadata;
	const checksum =
		"sha256:355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11";
	return std.download.fromGnu({ name, version, checksum });
}

export type Arg = std.autotools.Arg;

export async function self(...args: tg.Args<Arg>) {
	const arg = await std.autotools.arg(
		{
			source: source(),
			env: {
				CFLAGS: tg.Mutation.suffix("-std=gnu17", " "),
				// We rename the shared objects after the build, let the LD proxy ignore missing libraries.
				TANGRAM_LINKER_DISALLOW_MISSING_LIBRARIES: "false",
			},
			phases: {
				configure: {
					args: [
						"--with-shared",
						"--with-cxx-shared",
						"--enable-widec",
						"--without-debug",
						"--enable-pc-files",
						tg`--with-pkg-config-libdir="${tg.output}/lib/pkgconfig"`,
						"--enable-symlinks",
						"--disable-home-terminfo",
						"--disable-rpath-hack",
						"--without-manpages",
					],
				},
				// Patch curses.h to always use the wide-character ABI.
				fixup: tg`sed -e 's/^#if.*XOPEN.*$/#if 1/' -i ${tg.output}/include/ncursesw/curses.h`,
			},
		},
		...args,
	);

	const os = std.triple.os(arg.host);
	const configureArgs: Array<string> = [];

	if (os === "darwin") {
		// Prevent calling xcrun. Compiling with `-Wl,-s` makes this unnecessary anyway.
		configureArgs.push("--disable-stripping");
	}
	if (arg.build !== arg.host) {
		// When cross-compiling, we cannot use the just-compiled `tic` executable built for the host to generate the database on the build machine.
		configureArgs.push("--disable-database", "--with-fallbacks");
	}

	let phases = arg.phases;
	if (configureArgs.length > 0) {
		phases = await std.phases.arg(phases ?? null, {
			configure: { args: configureArgs },
		});
	}

	let output = await std.autotools.build({
		...arg,
		...std.args.optional("phases", phases),
	});

	// Postprocess: create widechar symlinks and fix pkgconfig files.
	const libNames = ["form", "menu", "ncurses", "ncurses++", "panel"];
	const dylibExt = os === "darwin" ? "dylib" : "so";

	for (const libName of libNames) {
		const pc = tg.File.expect(await output.get(`lib/pkgconfig/${libName}w.pc`));
		const content = await pc.text;
		let lines = content.split("\n");
		lines = lines.map((line) => {
			if (line.startsWith("Libs:")) {
				// Replace library paths with the libdir.
				return line.replace(/-L(\/\S+)/g, "-L${libdir}");
			} else if (line.startsWith("Cflags:")) {
				// Strip include paths besides the `-I${includedir}` line.
				return line
					.split(/\s+/)
					.filter(
						(part) => !part.startsWith("-I") || part === "-I${includedir}",
					)
					.join(" ");
			} else {
				return line;
			}
		});
		output = await tg.directory(output, {
			[`lib/lib${libName}.${dylibExt}`]: tg.symlink(
				`lib${libName}w.${dylibExt}`,
			),
			[`lib/pkgconfig/${libName}w.pc`]: tg.file(lines.join("\n")),
			[`lib/pkgconfig/${libName}.pc`]: tg.symlink(`${libName}w.pc`),
		});
	}

	// Add links from curses to ncurses.
	output = await tg.directory(output, {
		[`lib/libcurses.${dylibExt}`]: tg.symlink(`libncurses.${dylibExt}`),
		[`lib/pkgconfig/curses.pc`]: tg.symlink(`ncurses.pc`),
	});

	return output;
}

export default self;

export async function test() {
	const spec = std.assert.defaultSpec(metadata);
	return await std.assert.pkg(self, spec);
}
