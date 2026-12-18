import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };

import * as autotools from "./autotools";
import type { Arg as BuildArg } from "./common";
import * as cmake from "./cmake";
import * as go from "./go";
import * as js from "./js";
import * as python from "./python";
import * as ruby from "./ruby";
import * as rust from "./rust";

import ccAutotoolsTest from "./tests/cc-autotools" with { type: "directory" };
import cmakeTest from "./tests/cmake" with { type: "directory" };
import goTest from "./tests/go" with { type: "directory" };
import jsNodeTest from "./tests/js-node" with { type: "directory" };
import jsPlainTest from "./tests/js-plain" with { type: "directory" };
import pythonTest from "./tests/python" with { type: "directory" };
import pythonPlainTest from "./tests/python-plain" with { type: "directory" };
import pythonPyprojectTest from "./tests/python-pyproject" with { type: "directory" };
import pythonUvTest from "./tests/python-uv" with { type: "directory" };
import rubyPlainTest from "./tests/ruby-plain" with { type: "directory" };
import rustCargoTest from "./tests/rust-cargo" with { type: "directory" };
import rustPlainTest from "./tests/rust-plain" with { type: "directory" };

export const metadata = {
	name: "autobuild",
	version: "0.0.0",
	tag: "autobuild/0.0.0",
};

const builders = {
	"cc-autotools": autotools,
	cmake,
	go,
	"js-node": { build: js.node, shell: js.shell },
	"js-plain": { build: js.plain, shell: js.shell },
	python,
	"python-plain": { build: python.plain, shell: python.shell },
	"python-pyproject": python,
	"python-uv": { build: python.uvProject, shell: python.uvShell },
	"ruby-plain": { build: ruby.plain, shell: ruby.shell },
	"rust-cargo": { build: rust.cargo, shell: rust.shell },
	"rust-plain": { build: rust.plain, shell: rust.shell },
};

export type Kind = keyof typeof builders;
export type Arg = BuildArg & { kind?: Kind };

export async function build(...args: tg.Args<Arg>) {
	const { kind, ...arg } = await tg.Args.apply<
		Arg,
		tg.ValueOrMaybeMutationMap<Arg>,
		Arg
	>({
		args,
		map: (arg) => arg,
		reduce: {
			source: "set",
			env: (a, b) => std.env.compose(a ?? null, b ?? null),
		},
	});
	tg.assert(arg.source, "provide a source directory");
	const builder = builders[kind ?? (await detectKind(arg.source))];
	return builder.build(arg);
}

export default build;

export type ShellArg = {
	build?: string | null;
	host?: string | null;
	kind?: Kind;
	source: tg.Directory;
};

export async function shell(...args: tg.Args<ShellArg>) {
	const { build, host, kind, source } = await std.packages.applyArgs<ShellArg>(
		...args,
	);
	tg.assert(source, "provide a source directory");
	const builder = builders[kind ?? (await detectKind(source))];
	return builder.shell({ build, host });
}

export async function detectKind(source: tg.Directory): Promise<Kind> {
	const entries = await source.entries;
	const hasFile = (name: string) => entries[name] instanceof tg.File;
	const hasFileWithExtension = (extension: string) =>
		Object.entries(entries).some(
			([name, entry]) => entry instanceof tg.File && name.endsWith(extension),
		);

	if (hasFile("Cargo.toml")) return "rust-cargo";
	if (hasFile("CMakeLists.txt")) return "cmake";
	const configure = entries["configure"];
	if (
		hasFile("configure.ac") ||
		(configure instanceof tg.File && (await configure.executable))
	)
		return "cc-autotools";
	if (hasFile("package.json")) return "js-node";
	if (hasFile("pyproject.toml") && hasFile("uv.lock")) return "python-uv";
	if (hasFile("pyproject.toml")) return "python-pyproject";
	if (hasFile("setup.py") || hasFile("setup.cfg")) return "python";
	if (hasFile("go.mod") || entries["vendor"] instanceof tg.Directory)
		return "go";

	if (hasFileWithExtension(".py")) return "python-plain";
	if (hasFileWithExtension(".rb")) return "ruby-plain";
	if (hasFileWithExtension(".rs")) return "rust-plain";
	if (hasFileWithExtension(".js")) return "js-plain";

	throw new Error("failed to detect project kind");
}

export async function test() {
	const kinds = Object.keys(builders) as Kind[];
	await Promise.all(kinds.map(testKind));
	await testBootstrap();

	return true;
}

const fixtures: Record<Kind, [tg.Directory, string, string?]> = {
	"cc-autotools": [ccAutotoolsTest, "bin/test"],
	cmake: [cmakeTest, "bin/test"],
	go: [goTest, "bin/hello"],
	"js-node": [jsNodeTest, "bin/test"],
	"js-plain": [jsPlainTest, "index.js"],
	python: [pythonTest, "bin/demo-text", "Hello world!"],
	"python-plain": [pythonPlainTest, "main.py"],
	"python-pyproject": [pythonPyprojectTest, "bin/test"],
	"python-uv": [pythonUvTest, "bin/test"],
	"ruby-plain": [rubyPlainTest, "main.rb"],
	"rust-cargo": [rustCargoTest, "bin/test"],
	"rust-plain": [rustPlainTest, "bin/main"],
};

export async function testKind(kind: Kind) {
	const [source, file, expected = "Hello, world!"] = fixtures[kind];
	const detected = await detectKind(source);
	tg.assert(detected === kind, `expected ${kind}, got ${detected}`);
	const output = await build(
		{ source },
		{ run: file.replace(/^bin\//, "") },
	).then(tg.Directory.expect);
	tg.assert((await output.get(file)).id === (await output.get("bin/run")).id);
	const stdout = await $`${output}/bin/run > ${tg.output}`.then(tg.File.expect);
	const text = (await stdout.text).trim();
	tg.assert(
		text === expected,
		`expected ${expected} from ${kind}, got ${text}`,
	);
	return true;
}

/** Check host launchers and explicitly supplied interpreters after detection. */
export async function testBootstrap() {
	for (const [source, file, interpreter] of [
		[jsPlainTest, "index.js", "node"],
		[pythonPlainTest, "main.py", "python3"],
		[rubyPlainTest, "main.rb", "ruby"],
	] as const) {
		const host = await build({ source, bootstrap: true });
		const script = await host.get(file).then(tg.File.expect);
		tg.assert(
			(await script.text).startsWith(`#!/usr/bin/env ${interpreter}\n`),
		);
		const tools = await shell({ source });
		const supplied = await build({ source, bootstrap: true, env: tools });
		const result = await std.build`${host}/${file} > ${tg.output}
			${supplied}/${file} >> ${tg.output}`
			.env(tools)
			.then(tg.File.expect);
		tg.assert((await result.text) === "Hello, world!\nHello, world!\n");
	}
	return true;
}
