import firefox from "firefox" with {
	source: "../../../packages/firefox.tg.ts",
};
import * as std from "std" with { source: "../../../packages/std" };

export function env() {
	return browser("--new-window");
}

export default env;

export function project() {
	return browser("--private-window");
}

async function browser(mode: string) {
	const pkg = await tg.build(firefox);
	const executable = tg.symlink({ artifact: pkg, path: "bin/firefox" });
	const browse = std.wrap(executable, { args: [mode], interpreter: null });
	return std.env(pkg, tg.directory({ "bin/browse": browse }));
}
