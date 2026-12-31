import * as std from "./tangram.ts";

/** Make pkg-config paths relative to the .pc file. Some generators omit exec_prefix. */
export function shellNormalizeCommand(): PromiseLike<tg.Template> {
	return tg`find ${tg.output} -name '*.pc' -type f -exec sed -i \
  -e 's|^prefix=.*|prefix=$'"{pcfiledir}"'/../..|' \
  -e 's|^exec_prefix=.*|exec_prefix=$'"{prefix}"'|' \
  -e 's|^libdir=.*/lib64$|libdir=$'"{prefix}"'/lib64|' \
  -e 's|^libdir=.*/lib$|libdir=$'"{prefix}"'/lib|' \
  -e 's|^includedir=.*/include$|includedir=$'"{prefix}"'/include|' \
  {} \\;`;
}

export async function test() {
	const output = await std
		.build(std.shBootstrap`
			mkdir -p ${tg.output}/lib/pkgconfig
			cd ${tg.output}/lib/pkgconfig
			printf '%s\\n' prefix=/usr exec_prefix=/usr libdir=/usr/lib includedir=/usr/include > example.pc
			printf '%s\\n' prefix=/usr libdir=/usr/lib64 > meson.pc
			${shellNormalizeCommand()}
		`)
		.then(tg.Directory.expect);
	const example = await output
		.get("lib/pkgconfig/example.pc")
		.then(tg.File.expect);
	tg.assert(
		(await example.text) ===
			"prefix=${pcfiledir}/../..\nexec_prefix=${prefix}\nlibdir=${prefix}/lib\nincludedir=${prefix}/include\n",
	);
	const meson = await output.get("lib/pkgconfig/meson.pc").then(tg.File.expect);
	tg.assert(
		(await meson.text) ===
			"prefix=${pcfiledir}/../..\nlibdir=${prefix}/lib64\n",
	);
	return true;
}
