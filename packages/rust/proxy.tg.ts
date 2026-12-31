import { compiler } from "./compiler.tg.ts";
import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };
import dash from "dash" with { source: "../dash.tg.ts" };
import { libclang } from "llvm" with { source: "../llvm" };
import openssl from "openssl" with { source: "../openssl.tg.ts" };
import pkgconf from "pkgconf" with { source: "../pkgconf.tg.ts" };
import xz from "xz" with { source: "../xz.tg.ts" };

import { cargo, VERSION } from "./tangram.ts";
import { rustTriple, tools as rustTools } from "./tools.tg.ts";

import cargoToml from "./tgrustc/Cargo.toml" with { type: "file" };
import cargoLock from "./tgrustc/Cargo.lock" with { type: "file" };
import src from "./tgrustc/src" with { type: "directory" };

import probeFixture from "./tgrustc/tests/probe" with { type: "directory" };
import tests from "./tests" with { type: "directory" };

/** Bundle std's Rust workspace so the proxy support dependency resolves within this source. */
export async function source() {
	return tg.directory({
		"rust/tgrustc": {
			"Cargo.toml": cargoToml,
			"Cargo.lock": cargoLock,
			src,
		},
		std: std.rustSource,
	});
}

export async function proxy(...args: tg.Args<cargo.Arg>) {
	return cargo.build(
		{
			source: source(),
			manifestSubdir: "rust/tgrustc",
			// Cargo compiles the proxy and its dependencies in this sandbox.
			memory: { min: 4 * 1024 ** 3, max: 4 * 1024 ** 3 },
			proxy: false,
			useCargoVendor: true,
		},
		...args,
	);
}

/** Configure the proxy for the Cargo process and its build scripts. */
export async function buildEnv(arg: cargo.ResolvedArg) {
	const settings: std.env.EnvObject = {};
	if (arg.sandbox) {
		settings.TGRUSTC_HOST_CARGO = "0";
		if (
			arg.source instanceof tg.Directory &&
			arg.proxy !== false &&
			arg.passthrough !== true &&
			(!arg.bootstrap || arg.env)
		) {
			settings.TGRUSTC_RUNNER_WORKSPACE = await tg.build(
				filterRunnerWorkspace,
				arg.source,
			);
		}
	}
	if (arg.proxyMemory !== undefined)
		settings.TGRUSTC_MEMORY = JSON.stringify(arg.proxyMemory);
	if (arg.passthrough !== undefined)
		settings.TGRUSTC_PASSTHROUGH = arg.passthrough ? "1" : "0";
	return settings;
}

/** Replace every Rust source file in a source directory with an empty placeholder. A workspace member's build script runs against this tree with its own crate grafted back in, so editing another crate's Rust code does not change the build script's inputs. */
export async function filterRunnerWorkspace(
	source: tg.Directory,
): Promise<tg.Directory> {
	const placeholder = await tg.file("");

	async function filter(dir: tg.Directory): Promise<tg.Directory> {
		const entries: Record<string, tg.Unresolved<tg.Artifact>> = {};
		for await (const [name, artifact] of dir) {
			if (artifact instanceof tg.Directory && name !== "node_modules")
				entries[name] = filter(artifact);
			else if (artifact instanceof tg.File && name.endsWith(".rs"))
				entries[name] = placeholder;
			else entries[name] = artifact;
		}
		return tg.directory(entries);
	}

	return filter(source);
}

/** Provide the development environment for the remote-cache fixture. */
export function runProcMacroDeps() {
	return std.env(rustTools(), { TGRUSTC_PASSTHROUGH: "1" });
}

/** Phase-4: workspace with proc-macro crate + crates.io deps. */
export async function testProcMacroDeps() {
	const source = await tests
		.get("hello-proc-macro-deps")
		.then(tg.Directory.expect);

	const result = await cargo.build({
		source,
		captureStderr: true,
		env: {
			CARGO_BUILD_PIPELINING: "false",
		},
	});
	console.log("testProcMacroDeps result", result.id);

	const out = await $`app | tee ${tg.output}`.env(result).then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "Hello from Greeter!",
		`unexpected output: ${text}`,
	);
	return result;
}

/** Phase-3: single crate with build.rs that writes generated.rs into OUT_DIR. */
export async function testCodegen() {
	const source = await tests.get("hello-codegen").then(tg.Directory.expect);

	const result = await cargo.build({
		source,
		proxyMemory: { min: 256 * 1024 ** 2, max: 1024 ** 3 },
	});
	console.log("testCodegen result", result.id);

	const out = await $`hello-codegen | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "generated at build time",
		`unexpected output: ${text}`,
	);
	return result;
}

/** A crate whose build script exports a path inside OUT_DIR with `cargo:rustc-env`, as mime_guess does. */
export async function testCodegenEnv() {
	const source = await tests.get("hello-codegen-env").then(tg.Directory.expect);

	const result = await cargo.build({ source, proxy: true });
	console.log("testCodegenEnv result", result.id);

	const out = await $`hello-codegen-env | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "generated at build time",
		`unexpected output: ${text}`,
	);
	return result;
}

/** By default the proxy handles both workspace members and dependencies. */
export function testWorkspace() {
	return workspace({}, false);
}

/** A packaged build can select local workspace compilation. */
export function testWorkspaceMode2() {
	return workspace({ passthrough: true }, true);
}

/** A development environment can select the same mode for all Cargo commands. */
export function testPassthrough() {
	return workspace({ env: { TGRUSTC_PASSTHROUGH: "1" } }, true);
}

async function workspace(options: cargo.Arg, local: boolean) {
	const result = await cargo.build({
		source: tests.get("hello-workspace").then(tg.Directory.expect),
		captureStderr: true,
		...options,
	});
	const stats = crateStats((await parseStats(result)) ?? []);
	const crates = new Set(stats.map((s) => s.crate_name));
	tg.assert(crates.has("bytes"), "the proxy should compile the dependency");
	for (const member of ["cli", "greeting"]) {
		tg.assert(
			crates.has(member) === !local,
			`unexpected proxy mode for ${member}`,
		);
	}
	const out = await $`cli | tee ${tg.output}`.env(result).then(tg.File.expect);
	tg.assert((await out.text).trim() === "Hello from a workspace!");
	return result;
}

/** Phase-1 probe: build a tiny single-bin cargo project with tgrustc as RUSTC_WRAPPER. */
export async function testProbe() {
	const result = await cargo.build({
		source: probeFixture,
	});
	console.log("testProbe result", result.id);

	const out = await $`probe | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await out.text;
	tg.assert(text.trim() === "hi from tgrustc", `unexpected output: ${text}`);
	return result;
}

/** A host Cargo configuration can name an unavailable linker. A sandboxed Cargo build can supply its own linker and flags. */
export async function testLinkerSelection() {
	const target = rustTriple(std.triple.host());
	const host = await std.build`
		cp -R ${probeFixture} work
		chmod -R u+w work
		cd work
		export CARGO_HOME="$PWD/.cargo"
		mkdir -p "$CARGO_HOME"
		cat > "$CARGO_HOME/config.toml" <<'EOF'
[target.${target}]
linker = "/missing/host-cc"
rustflags = ["-C", "link-arg=-fuse-ld=missing"]
EOF
		cargo build --offline
		target/debug/probe > "${tg.output}"
	`
		.env(rustTools())
		.then(tg.File.expect);
	tg.assert((await host.text).trim() === "hi from tgrustc");

	const targetLinker = `CARGO_TARGET_${target.replaceAll("-", "_").toUpperCase()}_LINKER`;
	const linker = tg.file(
		`#!/bin/sh
selected=false
for arg do
	shift
	case "$arg" in
		-fuse-ld=project) selected=true ;;
		--project-linker) ;;
		*) set -- "$@" "$arg" ;;
	esac
done
"$selected" || exit 1
exec "$${targetLinker}" "$@"
`,
		{ executable: true },
	);
	const build = await cargo.build({
		source: probeFixture,
		proxy: true,
		env: {
			RUSTFLAGS: tg`-Clinker=${linker} -Clink-arg=-fuse-ld=project -Clink-arg=--project-linker`,
		},
	});
	const output = await $`probe > ${tg.output}`.env(build).then(tg.File.expect);
	tg.assert((await output.text).trim() === "hi from tgrustc");
}

/** Run Cargo in a writable workspace with the caller's environment and return the program's output. */
async function hostBuild(
	source: tg.Directory,
	executable: string,
	env: std.env.Arg,
) {
	const output = await std.build`
		cp -R ${source} work
		chmod -R u+w work
		cd work
		export HOME="$PWD"
		cargo build --offline
		target/debug/${executable} > "${tg.output}"
	`
		.env(rustTools(), env)
		.then(tg.File.expect);
	return (await output.text).trim();
}

/** The compiler can read the argument file that the caller supplies in RUSTFLAGS. */
export async function testHostCallerArgumentFile() {
	const fixture = await tests
		.get("indirect-workspace-dependency")
		.then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"top/src/main.rs": tg.file`
			fn main() {
				let source = if cfg!(argument_file) { "the argument file" } else { "no argument file" };
				println!("{}: {}", middle::middle_value(), source);
			}
		`,
	});
	const text = await hostBuild(source, "top", {
		RUSTFLAGS: await tg`@${tg.file("--cfg=argument_file\n")}`,
	});
	tg.assert(text === "43: the argument file", `unexpected output: ${text}`);
}

/** A compilation of a host build links the library that the linker finds through `LIBRARY_PATH` in the caller's shell, which rustc does not report reading. The library stands in for zlib, which the SDK also provides on macOS, so that the linker would select the SDK's zlib without the variable. */
export async function testHostCallerLibraryPath() {
	const fixture = await tests
		.get("indirect-workspace-dependency")
		.then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"top/src/main.rs": tg.file`
			#[link(name = "z")]
			extern "C" {
				fn zlibVersion() -> *const std::ffi::c_char;
			}

			fn main() {
				let version = unsafe { std::ffi::CStr::from_ptr(zlibVersion()) };
				println!("{}: {}", middle::middle_value(), version.to_str().unwrap());
			}
		`,
	});
	const library = await std.build`
		echo 'const char *zlibVersion(void) { return "the caller library"; }' > z.c
		cc -c z.c -o z.o
		mkdir -p ${tg.output}
		ar rcs ${tg.output}/libz.a z.o
	`
		.env(std.sdk())
		.then(tg.Directory.expect);
	const text = await hostBuild(source, "top", { LIBRARY_PATH: library });
	tg.assert(text === "43: the caller library", `unexpected output: ${text}`);
}

/** A build script and a procedural macro can read the caller's variables without reporting them to Cargo or rustc. Cargo's configuration and the build script can still override the caller's values. */
export async function testHostCargoVariables() {
	const fixture = await tests.get("hello-proc-macro").then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		".cargo/config.toml": tg.file`
			[env]
			FROM_CONFIG = { value = "declared", force = true }
		`,
		"app/build.rs": tg.file`
			fn main() {
				let value = std::env::var("SCRIPT_INPUT").unwrap_or_default();
				println!("cargo::rustc-env=FROM_SCRIPT={value}");
			}
		`,
		"app/src/main.rs": tg.file`
			fn main() {
				println!("{}", derive_hello::declared!());
			}
		`,
		"derive-hello/src/lib.rs": tg.file`
			use proc_macro::TokenStream;

			#[proc_macro]
			pub fn declared(_: TokenStream) -> TokenStream {
				let read = |name: &str| std::env::var(name).unwrap_or_else(|_| "unset".to_owned());
				let text = format!("{} {} {}", read("FROM_CONFIG"), read("FROM_SCRIPT"), read("MACRO_INPUT"));
				format!("{text:?}").parse().unwrap()
			}
		`,
	});
	for (const value of ["first", "second"]) {
		const text = await hostBuild(source, "app", {
			FROM_CONFIG: "caller",
			FROM_SCRIPT: "caller",
			MACRO_INPUT: `macro-${value}`,
			SCRIPT_INPUT: `script-${value}`,
		});
		tg.assert(
			text === `declared script-${value} macro-${value}`,
			`unexpected output: ${text}`,
		);
	}
}

/** Assert that an executable of each build prints the expected line. */
async function assertPrints(
	executable: string,
	expectations: Array<[tg.Directory, string]>,
) {
	for (const [result, expected] of expectations) {
		const output = await $`${executable} | tee ${tg.output}`
			.env(result)
			.then(tg.File.expect);
		const text = (await output.text).trim();
		tg.assert(text === expected, `unexpected output: ${text}`);
	}
}

/** Assert whether each named crate's compilation, or its build script's run for the event `runner_complete`, is unchanged in the second of two builds, which is a cache hit with the command of the first build, or otherwise a cache miss with another command. */
async function assertUnchanged(
	first: tg.Directory,
	second: tg.Directory,
	expectations: Record<string, boolean>,
	eventName?: string,
) {
	const stats = async (result: tg.Directory) =>
		crateStats((await parseStats(result, eventName)) ?? []);
	const before = await stats(first);
	const after = await stats(second);
	for (const [name, unchanged] of Object.entries(expectations)) {
		const old = getCrateStatus(before, name);
		const status = getCrateStatus(after, name);
		const same = old !== undefined && old.command_id === status?.command_id;
		tg.assert(
			status?.cached === unchanged && same === unchanged,
			`expected ${name} to be ${unchanged ? "unchanged" : "compiled again"}, got cached=${status?.cached} with the command ${status?.command_id} after ${old?.command_id}`,
		);
	}
}

/** The statistics of the compilations of crates, without Cargo's probes of the compiler, which name no crate or the crate `___`. */
function crateStats(stats: Array<RustcStats>) {
	return stats.filter(
		(s) => s.crate_name !== "___" && s.crate_name !== "unknown",
	);
}

/** Legacy fixture: hello-world with build.rs, OUT_DIR, include_bytes!, itoa vendored. */
export async function testHello() {
	const result = await cargo.build({
		source: tests.get("hello-world").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testHello result", result.id);

	const out = await $`hello-world | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "hello, proxy!\n128\nHello, build!",
		`unexpected output: ${text}`,
	);
}

/** Legacy fixture: single proc-macro crate (no external deps). */
export async function testProcMacro() {
	const result = await cargo.build({
		source: tests.get("hello-proc-macro").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testProcMacro result", result.id);

	const out = await $`app | tee ${tg.output}`.env(result).then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "Hello from Greeter!",
		`unexpected output: ${text}`,
	);
}

/** A procedural macro reads a file relative to the consuming crate when Cargo starts rustc in that directory. */
export async function testProcMacroWorkingDirectory() {
	const fixture = await tests.get("hello-proc-macro").then(tg.Directory.expect);
	const source = tg.directory({
		"Cargo.lock": fixture.get("Cargo.lock"),
		"Cargo.toml": tg.file`
			[package]
			name = "app"
			version = "0.1.0"
			edition = "2021"

			[dependencies]
			derive-hello = { path = "derive-hello" }
		`,
		"derive-hello/Cargo.toml": fixture.get("derive-hello/Cargo.toml"),
		"derive-hello/src/lib.rs": tg.file`
			use proc_macro::TokenStream;

			#[proc_macro]
			pub fn greeting(_: TokenStream) -> TokenStream {
				let text = std::fs::read_to_string("src/greeting.txt").unwrap();
				format!("{text:?}").parse().unwrap()
			}
		`,
		"src/greeting.txt": tg.file("Hello from the crate!"),
		"src/main.rs": tg.file`
			fn main() {
				println!("{}", derive_hello::greeting!());
			}
		`,
	});
	const result = await cargo.build({ source, proxy: true });
	const output = await $`app > ${tg.output}`.env(result).then(tg.File.expect);
	tg.assert((await output.text).trim() === "Hello from the crate!");
}

/** Legacy fixture: same as testProcMacroDeps but via the proxy=true flow. */
export async function testProcMacroWithDeps() {
	const result = await cargo.build({
		source: tests.get("hello-proc-macro-deps").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testProcMacroWithDeps result", result.id);

	const out = await $`app | tee ${tg.output}`.env(result).then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "Hello from Greeter!",
		`unexpected output: ${text}`,
	);
}

/** Legacy smoke test: invoke the wrapper directly to print rustc --version. */
export async function testProxyCompiles() {
	const version = await $`tgrustc rustc - --version | tee ${tg.output}`
		.env(proxy())
		.env(compiler())
		.then(tg.File.expect);
	const versionText = await version.text;
	tg.assert(
		versionText.trim().includes(VERSION),
		`unexpected version output: ${versionText}`,
	);
}

/** Only installed compiler outputs can make metadata available to Cargo. */
export async function testProxyMetadata() {
	const rustc = std.wrap(tg`
		status=0
		pipeline=false
		while [ "$#" -gt 0 ]; do
			case "$1" in
				--out-dir) shift; out=$1 ;;
				--json=artifacts) pipeline=true ;;
				--fail) status=17 ;;
			esac
			shift
		done
		printf 'provisional' > "$out/libprobe.rmeta"
		printf '{"$message_type":"artifact","artifact":"%s/libprobe.rmeta","emit":"metadata"}\\n' "$out" >&2
		if "$pipeline"; then
			# Leave the compiler running while its metadata child completes.
			sleep 2
		else
			printf 'final' > "$out/libprobe.rmeta"
		fi
		echo "compiler diagnostic" >&2
		exit "$status"
	`);
	const toolchain = tg.directory({ "bin/rustc": rustc });
	await std.build`
		compile() {
			tgrustc rustc --crate-name probe --crate-type lib --emit=metadata,link --out-dir "$@" -
		}
		# The cache can index a completed command after its first replay starts.
		run_probe() {
			log="$1.log"
			for attempt in 1 2 3; do
				compile "$@" 2> "$log" || { cat "$log" >&2; exit 1; }
				case "$1" in
					*/second|*/replay) grep -q 'cached=true' "$log" || { sleep 1; continue; } ;;
				esac
				return
			done
			cat "$log" >&2
			exit 1
		}
		for dir in "$PWD/first" "$PWD/second"; do
			run_probe "$dir"
			test "$(cat "$dir/libprobe.rmeta")" = final
			test "$(grep -c '"emit":"metadata"' "$dir.log")" = 1
			grep -F '"artifact":"'"$dir"'/libprobe.rmeta"' "$dir.log"
			grep -F 'compiler diagnostic' "$dir.log"
			grep -F 'proxy_complete crate_name=probe' "$dir.log"
		done
		status=0
		compile "$PWD/failed" --fail 2> failed.log || status=$?
		test "$status" = 17
		grep -F 'compiler diagnostic' failed.log
		if grep -F '"emit":"metadata"' failed.log; then exit 1; fi
		test ! -e failed/libprobe.rmeta

		# An eligible library can report the child outcome before code generation ends.
		for dir in "$PWD/early" "$PWD/replay"; do
			run_probe "$dir" --json=artifacts
			test "$(cat "$dir/libprobe.rmeta")" = provisional
			test "$(grep -c '"emit":"metadata"' "$dir.log")" = 1
			grep -F '"artifact":"'"$dir"'/libprobe.rmeta"' "$dir.log"
			grep -F 'compiler diagnostic' "$dir.log"
			test ! -e "$dir/.tangram-outputs"
			if grep -F 'cached=false' "$dir.log"; then
				head -1 "$dir.log" | grep -F '"emit":"metadata"'
			fi
		done

		# An early notification never overrides a later compiler failure.
		status=0
		compile "$PWD/late" --json=artifacts --fail 2> late.log || status=$?
		test "$status" = 17
		grep -F 'compiler diagnostic' late.log
		if grep -F 'cached=false' late.log; then
			test "$(grep -c '"emit":"metadata"' late.log)" = 1
		fi
		test ! -e late/libprobe.rmeta
		test ! -e late/.tangram-outputs/libprobe.rmeta
		touch "${tg.output}"
	`.env(proxy(), { TGRUSTC_SANDBOX_TOOLCHAIN: toolchain });
}

/** Legacy fixture: links against a custom pkgconfig-provided dylib. */
export async function testPkgconfig() {
	const host = std.triple.host();
	const os = std.triple.os(host);
	const dylibExt = os === "darwin" ? "dylib" : "so";

	const fixture = await tests.get("hello-c-dylib").then(tg.Directory.expect);

	let externalLibDir = await std.build`
		mkdir -p ${tg.output}/lib
		mkdir -p ${tg.output}/include
		gcc -shared -fPIC ${fixture}/src/lib.c -o ${tg.output}/lib/libexternal.${dylibExt}
		cp ${fixture}/src/lib.h ${tg.output}/include/lib.h`
		.env(std.sdk())
		.then(tg.Directory.expect);

	externalLibDir = await tg.directory(externalLibDir, {
		["lib/pkgconfig/external.pc"]: tg.file`
				prefix=/tmp/external-pkgconfig-prefix
				exec_prefix=\${prefix}
				libdir=\${exec_prefix}/lib
				includedir=\${prefix}/include

				Name: external
				Description: Example shared library
				Version: 1.0.0
				Libs: -L\${libdir} -lexternal
				Cflags: -I\${includedir}`,
	});

	const result = await cargo.build({
		source: fixture,
		phases: { prepare: { post: "set -x" } },
		env: std.env.arg(pkgconf(), externalLibDir),
		parallelJobs: 1,
		proxy: true,
		verbose: true,
	});
	console.log("testPkgconfig result", result.id);

	const out = await $`myapp | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "You passed the number: 42",
		`unexpected output: ${text}`,
	);
}

/** Legacy fixture: links against system openssl via openssl-sys. */
export async function testOpenSSL() {
	const result = await cargo.build({
		source: tests.get("hello-openssl").then(tg.Directory.expect),
		env: std.env.arg(openssl(), pkgconf()),
		parallelJobs: 1,
		proxy: true,
		verbose: true,
	});
	console.log("testOpenSSL result", result.id);

	const out = await $`hello-openssl | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "Hello, from a crate that links against libssl!",
		`unexpected output: ${text}`,
	);
}

/** Legacy fixture: bindgen requires libclang from LLVM. */
export async function testBindgen() {
	// `clang-sys` searches `LIBCLANG_PATH`, not the `LIBRARY_PATH` an artifact contributes.
	const result = await cargo.build({
		source: tests.get("hello-bindgen").then(tg.Directory.expect),
		proxy: true,
		env: { LIBCLANG_PATH: tg`${await libclang()}/lib` },
	});
	console.log("testBindgen result", result.id);

	const out = await $`hello-bindgen | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await out.text;
	tg.assert(text.trim() === "6 * 7 = 42", `unexpected output: ${text}`);
}

/** Legacy fixture: build script reads MY_BUILD_VAR; different values bust cache. */
export async function testBuildScriptEnvDep() {
	const source = await tests.get("hello-env-dep").then(tg.Directory.expect);
	const build1 = await cargo.build({
		source,
		proxy: true,
		env: { MY_BUILD_VAR: "first_value" },
	});
	console.log("testBuildScriptEnvDep build1 result", build1.id);
	const out1 = await $`hello-env-dep | tee ${tg.output}`
		.env(build1)
		.then(tg.File.expect);
	tg.assert(
		(await out1.text).includes("first_value"),
		"first_value not present in build1 output",
	);

	const build2 = await cargo.build({
		source,
		proxy: true,
		env: { MY_BUILD_VAR: "second_value" },
	});
	console.log("testBuildScriptEnvDep build2 result", build2.id);
	const out2 = await $`hello-env-dep | tee ${tg.output}`
		.env(build2)
		.then(tg.File.expect);
	tg.assert(
		(await out2.text).includes("second_value"),
		"second_value not present in build2 output",
	);
}

/** Legacy fixture: build script reads a file from the source tree. */
export async function testBuildScriptFileDep() {
	const result = await cargo.build({
		source: tests.get("hello-file-dep").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testBuildScriptFileDep result", result.id);

	const out = await $`hello-file-dep | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	tg.assert(
		(await out.text).includes("hello from config file"),
		`unexpected output: ${await out.text}`,
	);
}

/** Legacy fixture: cross-compile proc-macro (proc macros build for host; bin builds for target). */
export async function testProcMacroCross() {
	const hostTriple = std.triple.host();
	const hostArch = std.triple.arch(hostTriple);
	const targetArch = hostArch === "x86_64" ? "aarch64" : "x86_64";
	const targetTriple = std.triple.create(hostTriple, { arch: targetArch });

	const result = await cargo.build({
		source: tests.get("hello-proc-macro").then(tg.Directory.expect),
		proxy: true,
		target: targetTriple,
	});
	console.log("testProcMacroCross result", result.id);

	const app = await result.get("bin/app").then(tg.File.expect);
	tg.assert(app !== undefined, "cross-compiled bin/app should exist");
	return result;
}

/** Legacy fixture: tangram.ts with external import does not break the proxy. */
export async function testExternalTsImport() {
	const source = await tests.get("hello-workspace").then(tg.Directory.expect);
	const sourceWithTangram = tg.directory(source, {
		"tangram.ts": tg.file(`
import foo from "foo" with { source: "../external-package/foo.tg.ts" };
export default foo;
`),
	});

	const result = await cargo.build({
		source: sourceWithTangram,
		proxy: true,
	});

	const out = await $`cli | tee ${tg.output}`.env(result).then(tg.File.expect);
	tg.assert(
		(await out.text).trim() === "Hello from a workspace!",
		`unexpected output: ${await out.text}`,
	);
	return result;
}

/** Legacy fixture: crossterm — exercises CARGO_MANIFEST_DIR for proc-macros. */
export async function testProxyCrossterm() {
	const result = await cargo.build({
		source: tests.get("hello-crossterm").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testProxyCrossterm result", result.id);

	const out = await $`hello-crossterm | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	tg.assert(
		(await out.text).includes("crossterm"),
		`unexpected output: ${await out.text}`,
	);
	return result;
}

/** Legacy fixture: -L native paths from xz must not reference outer-build tmp. */
export async function testXzNative() {
	const result = await cargo.build({
		source: tests.get("xz-native").then(tg.Directory.expect),
		proxy: true,
		env: std.env.arg(xz()),
	});
	console.log("testXzNative result", result.id);
	return result;
}

/** Legacy fixture: vendored transitive deps via hashbrown's deps. */
export async function testVendoredTransitiveDeps() {
	const result = await cargo.build({
		source: tests.get("vendored-transitive").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testVendoredTransitiveDeps result", result.id);

	const out = await $`vendored-transitive | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	tg.assert(
		(await out.text).includes("Success!"),
		`unexpected output: ${await out.text}`,
	);
	return result;
}

/** Legacy fixture: `--extern alias=lib...` where alias differs from crate name. */
export async function testAliasedExtern() {
	const result = await cargo.build({
		source: tests.get("aliased-extern").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testAliasedExtern result", result.id);
	return result;
}

/** Legacy fixture: `pub use crate as alias` re-export. */
export async function testPubUseReexport() {
	const result = await cargo.build({
		source: tests.get("pub-use-reexport").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testPubUseReexport result", result.id);
	return result;
}

/** Legacy fixture: vendored pub-use stress for parallel compilation. */
export async function testVendoredPubUse() {
	const result = await cargo.build({
		source: tests.get("vendored-pub-use").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testVendoredPubUse result", result.id);

	const out = await $`vendored-pub-use | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	tg.assert(
		(await out.text).includes("all crates compiled successfully"),
		`unexpected output: ${await out.text}`,
	);
	return result;
}

/** A crate from outside of the workspace names its source as a dependency of its metadata and library, so that a dependent reads the source of its macros by store path. */
export async function testDependencyMacroSource() {
	const source = await tests
		.get("dependency-macro-source")
		.then(tg.Directory.expect);
	const result = await cargo.build({
		source,
		proxy: true,
		keepTargetDir: true,
	});
	console.log("testDependencyMacroSource result", result.id);

	const out = await $`dependency-macro-source | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	tg.assert(
		(await out.text).includes("dependency macro source: 1"),
		`unexpected output: ${await out.text}`,
	);

	// The metadata and the library of tracing name the source of tracing.
	const target = await result.get("target").then(tg.Directory.expect);
	for (const extension of [".rmeta", ".rlib"]) {
		const file = await findFile(
			target,
			(name) => name.startsWith("libtracing-") && name.endsWith(extension),
		);
		tg.assert(file !== undefined, `expected the ${extension} of tracing`);
		const dependencies = await file.dependencyObjects;
		tg.assert(
			dependencies.length === 1,
			`expected one dependency of the ${extension}, got ${dependencies.length}`,
		);
		const tracingSource = tg.Directory.expect(dependencies[0]);
		await tracingSource.get("src/macros.rs").then(tg.File.expect);
	}

	// A rebuild after an edit to the binary reuses the compilation of every dependency.
	await assertCacheHit({
		source,
		modifyPath: "src/main.rs",
		expectations: {
			dependency_macro_source: false,
			smallvec: true,
			tracing: true,
			tracing_core: true,
		},
	});
	return result;
}

/** Find a file in a directory and its subdirectories whose name matches. */
async function findFile(
	directory: tg.Directory,
	matches: (name: string) => boolean,
): Promise<tg.File | undefined> {
	for (const [name, artifact] of Object.entries(await directory.entries)) {
		if (artifact instanceof tg.File && matches(name)) {
			return artifact;
		}
		if (artifact instanceof tg.Directory) {
			const file = await findFile(artifact, matches);
			if (file !== undefined) {
				return file;
			}
		}
	}
	return undefined;
}

/** A workspace crate compiles through the proxy when it reaches a dependency's own dependency, which Cargo passes only as a search path and not as an extern. */
export async function testIndirectWorkspaceDependency() {
	const result = await cargo.build({
		source: tests
			.get("indirect-workspace-dependency")
			.then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testIndirectWorkspaceDependency result", result.id);

	const out = await $`top | tee ${tg.output}`.env(result).then(tg.File.expect);
	tg.assert(
		(await out.text).trim() === "result: 43",
		`Expected "result: 43", got "${(await out.text).trim()}"`,
	);
	return result;
}

/** Per-spawn observability from the wrapper's `proxy_complete` line. The three
 * timings split an invocation into preparation, the spawn itself, and
 * materialization; a failed compile reports `materialize_ms=0`. */
export type RustcStats = {
	crate_name: string;
	cached: boolean;
	prepare_ms: number;
	elapsed_ms: number;
	materialize_ms: number;
	process_id: string;
	command_id: string;
};

export async function parseStats(
	result: tg.Directory,
	eventName: string = "proxy_complete",
): Promise<Array<RustcStats> | undefined> {
	const stderrLog = await result
		.tryGet("cargo-stderr.log")
		.then((a) => (a instanceof tg.File ? a : undefined));
	if (!stderrLog) return undefined;

	const text = await stderrLog.text;
	const stats: Array<RustcStats> = [];
	for (const line of text.split("\n")) {
		if (!line.includes(eventName)) continue;
		const crateMatch = /crate_name=(\S+)/.exec(line);
		const cachedMatch = /cached=(true|false)/.exec(line);
		const prepareMatch = /prepare_ms=(\d+)/.exec(line);
		const elapsedMatch = /elapsed_ms=(\d+)/.exec(line);
		const materializeMatch = /materialize_ms=(\d+)/.exec(line);
		const processMatch = /process_id=(\S+)/.exec(line);
		const commandMatch = /command_id=(\S+)/.exec(line);
		if (crateMatch?.[1] && cachedMatch?.[1]) {
			stats.push({
				crate_name: crateMatch[1],
				cached: cachedMatch[1] === "true",
				prepare_ms: prepareMatch?.[1] ? parseInt(prepareMatch[1], 10) : 0,
				elapsed_ms: elapsedMatch?.[1] ? parseInt(elapsedMatch[1], 10) : 0,
				materialize_ms: materializeMatch?.[1]
					? parseInt(materializeMatch[1], 10)
					: 0,
				process_id: processMatch?.[1] ?? "",
				command_id: commandMatch?.[1] ?? "",
			});
		}
	}
	return stats.length > 0 ? stats : undefined;
}

export function summarizeStats(stats: Array<RustcStats>) {
	const hits = stats.filter((s) => s.cached).length;
	const misses = stats.filter((s) => !s.cached).length;
	const sum = (pick: (s: RustcStats) => number) =>
		stats.reduce((total, s) => total + pick(s), 0);
	const prepareMs = sum((s) => s.prepare_ms);
	const totalMs = sum((s) => s.elapsed_ms);
	const materializeMs = sum((s) => s.materialize_ms);
	return {
		hits,
		misses,
		prepareMs,
		totalMs,
		materializeMs,
		wallMs: prepareMs + totalMs + materializeMs,
		crates: stats.length,
	};
}

export function buildWithStats(...args: tg.Args<cargo.Arg>) {
	return cargo.build(...args, {
		proxy: true,
		captureStderr: true,
	});
}

function getCrateStatus(stats: Array<RustcStats>, name: string) {
	return stats.find((s) => s.crate_name === name);
}

type CacheTestConfig = {
	source: tg.Directory;
	modifyPath: string;
	expectations: Record<string, boolean>;
	buildArgs?: tg.Args<cargo.Arg>;
	tag?: string;
};

type CacheHitResult = {
	first: Array<RustcStats>;
	second: Array<RustcStats>;
	secondResult: tg.Directory;
};

const cacheTestArgs: cargo.Arg = {
	proxy: true,
	captureStderr: true,
};

async function assertCacheHit(
	config: CacheTestConfig,
): Promise<CacheHitResult> {
	const { source, modifyPath, expectations, buildArgs = [], tag } = config;
	const comment = `${tag ?? "cache test modification"} ${Date.now()}`;

	const firstResult = await cargo.build(
		{ source },
		...buildArgs,
		cacheTestArgs,
	);
	const firstStats = await parseStats(firstResult);

	const originalText = await source
		.get(modifyPath)
		.then(tg.File.expect)
		.then((f: tg.File) => f.text);
	const modifiedSource = tg.directory(source, {
		[modifyPath]: tg.file(`${originalText}\n// ${comment}\n`),
	});

	const secondResult = await cargo.build(
		{ source: modifiedSource },
		...buildArgs,
		cacheTestArgs,
	);
	const secondStats = await parseStats(secondResult);

	if (!secondStats) {
		throw new Error("Rebuild should have stats.");
	}
	if (!firstStats) {
		throw new Error("First build should have stats.");
	}

	for (const [crate_name, expectedCached] of Object.entries(expectations)) {
		const status = getCrateStatus(secondStats, crate_name);
		const label = expectedCached ? "cache hit" : "cache miss";
		tg.assert(
			status?.cached === expectedCached,
			`${crate_name} should be a ${label}, got cached=${status?.cached}`,
		);
	}

	return { first: firstStats, second: secondStats, secondResult };
}

export async function testCacheHitVendoredDeps() {
	const source = await tests.get("parallel-deps").then(tg.Directory.expect);
	await cargo.build({ source, proxy: true });
	await buildWithStats({ source });
	const { second, secondResult } = await assertCacheHit({
		source,
		modifyPath: "src/main.rs",
		expectations: {
			parallel_deps: false,
			aho_corasick: true,
			regex_syntax: true,
			memchr: true,
		},
	});
	tg.assert(summarizeStats(second).hits >= 2);
	const out = await $`parallel-deps | tee ${tg.output}`
		.env(secondResult)
		.then(tg.File.expect);
	tg.assert((await out.text).trim().length > 0);
}

export async function testCacheHitSharedDepsAcrossProjects() {
	await buildWithStats({
		source: tests.get("parallel-deps").then(tg.Directory.expect),
	});

	const baseSource = await tests.get("project-two").then(tg.Directory.expect);
	const mainRs = await baseSource.get("src/main.rs").then(tg.File.expect);
	const mainRsText = await mainRs.text;
	const source = tg.directory(baseSource, {
		src: { "main.rs": `${mainRsText}\n// ${Date.now()}\n` },
	});

	const result = await buildWithStats({ source });
	const stats = await parseStats(result);
	if (!stats) {
		throw new Error("Project 2 build should have stats.");
	}

	const expectations: Record<string, boolean> = {
		project_two: false,
		aho_corasick: true,
		regex_syntax: true,
		memchr: true,
	};
	for (const [name, expectedCached] of Object.entries(expectations)) {
		const status = getCrateStatus(stats, name);
		const label = expectedCached ? "cache hit" : "cache miss";
		tg.assert(
			status?.cached === expectedCached,
			`${name} should be a ${label}, got cached=${status?.cached}`,
		);
	}
	tg.assert(summarizeStats(stats).hits >= 3);

	const out = await $`project-two | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	tg.assert((await out.text).includes("project 2"));
}

/** A Cargo variable that names a file in a snapshot should depend on that file. An edit to another crate leaves both the library and its build script cached. */
export async function testSourceFileVariable() {
	const fixture = await tests.get("hello-workspace").then(tg.Directory.expect);
	const main = `
		fn main() {
			println!("{} {}", greeting::GREETING, include_str!(env!("WORKSPACE_MESSAGE")));
		}
	`;
	const source = await tg.directory(fixture, {
		".cargo/config.toml": tg.file`
			[env]
			WORKSPACE_MESSAGE = { value = "inputs/message.txt", relative = true }
		`,
		"inputs/message.txt": tg.file("first"),
		"packages/cli/src/main.rs": tg.file(main),
		"packages/greeting/build.rs": tg.file`
			fn main() {
				let path = std::env::var("WORKSPACE_MESSAGE").unwrap();
				let value = std::fs::read_to_string(&path).unwrap();
				println!("cargo::rerun-if-changed={path}");
				println!("cargo::rustc-env=GREETING={value}");
			}
		`,
		"packages/greeting/src/lib.rs": tg.file(
			'pub const GREETING: &str = env!("GREETING");\n',
		),
	});
	const edited = await tg.directory(source, {
		"packages/cli/src/main.rs": tg.file(`${main}\n// Edit the executable.\n`),
	});
	const changed = await tg.directory(edited, {
		"inputs/message.txt": tg.file("second"),
	});
	const env = { TEST_SOURCE_FILE: String(Date.now()) };
	const first = await buildWithStats({ source, env });
	const second = await buildWithStats({ source: edited, env });
	await assertUnchanged(first, second, {
		bytes: true,
		greeting: true,
		cli: false,
	});
	await assertUnchanged(first, second, { greeting: true }, "runner_complete");
	const third = await buildWithStats({ source: changed, env });
	await assertPrints("cli", [
		[first, "first first"],
		[second, "first first"],
		[third, "second second"],
	]);
}

export async function testCacheHitUnchangedWorkspaceCrates() {
	const source = await tests.get("hello-workspace").then(tg.Directory.expect);
	const { second, secondResult } = await assertCacheHit({
		source,
		modifyPath: "packages/cli/src/main.rs",
		expectations: {
			cli: false,
			greeting: true,
			bytes: true,
		},
	});
	tg.assert(summarizeStats(second).hits >= 2);
	const out = await $`cli | tee ${tg.output}`
		.env(secondResult)
		.then(tg.File.expect);
	tg.assert((await out.text).trim() === "Hello from a workspace!");
}

/** Cargo trims source and generated paths without making unchanged crates depend on the sandbox or the entire workspace. */
export async function testTrimPaths() {
	const fixture = await tests.get("hello-workspace").then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		".cargo/config.toml": tg.file`
			[profile.release]
			trim-paths = "object"
		`,
		"packages/greeting/build.rs": tg.file`
			fn main() {
				let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
				std::fs::write(out.join("generated.rs"), "pub const GENERATED: &str = file!();").unwrap();
			}
		`,
		"packages/greeting/src/lib.rs": tg.file`
			pub const SOURCE: &str = file!();
			include!(concat!(env!("OUT_DIR"), "/generated.rs"));
		`,
		"packages/cli/src/main.rs": tg.file`
			fn main() {
				println!("{}", file!());
				println!("{}", greeting::SOURCE);
				println!("{}", greeting::GENERATED);
			}
		`,
	});
	const { secondResult } = await assertCacheHit({
		source,
		modifyPath: "packages/cli/src/main.rs",
		expectations: { bytes: true, greeting: true, cli: false },
	});
	const output = await $`cli > ${tg.output}`
		.env(secondResult)
		.then(tg.File.expect);
	const [main, lib, generated] = (await output.text).trim().split("\n");
	tg.assert(main === "packages/cli/src/main.rs", `unexpected path: ${main}`);
	tg.assert(lib === "packages/greeting/src/lib.rs", `unexpected path: ${lib}`);
	tg.assert(
		generated?.startsWith("/cargo/build-dir/") &&
			generated.endsWith("/generated.rs"),
		`unexpected generated path: ${generated}`,
	);
}

export async function testMultiVersionCacheHit() {
	const source = await tests.get("multi-version").then(tg.Directory.expect);
	const { second } = await assertCacheHit({
		source,
		modifyPath: "crate-b/src/main.rs",
		expectations: {
			crate_a: true,
			crate_b: false,
		},
	});
	const unexpected = second.filter(
		(s) => !s.cached && s.crate_name !== "crate_b",
	);
	tg.assert(
		unexpected.length === 0,
		`Expected all crates except crate_b to be cache hits, misses: ${unexpected.map((s) => s.crate_name).join(", ")}.`,
	);
}

export async function testCacheHitWithDepVars() {
	const source = await tests.get("dep-var-cache").then(tg.Directory.expect);
	await assertCacheHit({
		source,
		modifyPath: "packages/app/src/main.rs",
		expectations: {
			app: false,
			consumer: true,
			lib_sys: true,
		},
	});
}

export async function testCacheHitWithPreScript() {
	const source = await tests.get("vendor-cache-hit").then(tg.Directory.expect);
	const nodeModulesBin = tg.directory({ ".gitkeep": tg.file("") });
	const pre = tg`export PATH="$PATH:${nodeModulesBin}"`;
	await assertCacheHit({
		source,
		modifyPath: "packages/app/src/main.rs",
		expectations: {
			app: false,
			lib: true,
			indexmap: true,
			once_cell: true,
			memchr: true,
		},
		buildArgs: [{ useCargoVendor: true, phases: { prepare: { post: pre } } }],
	});
}

export async function testSysLinkCache() {
	const source = await tests.get("sys-link-cache").then(tg.Directory.expect);
	await assertCacheHit({
		source,
		modifyPath: "packages/app/src/main.rs",
		expectations: {
			app: false,
			consumer: true,
			wrapper_sys: true,
			"build_script_build(wrapper_sys)": true,
		},
	});
}

/** Legacy fixture: workspace with a build script in a workspace member. */
export async function testWorkspaceBuildScript() {
	const result = await cargo.build({
		source: tests.get("workspace-build-script").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testWorkspaceBuildScript result", result.id);

	const out = await $`app | tee ${tg.output}`.env(result).then(tg.File.expect);
	tg.assert(
		(await out.text).includes("Built at:"),
		`unexpected output: ${await out.text}`,
	);
	return result;
}

/** Legacy fixture: cc-rs C-compile build script. */
export async function testCcRs() {
	const result = await cargo.build({
		source: tests.get("hello-cc-rs").then(tg.Directory.expect),
		proxy: true,
	});
	console.log("testCcRs result", result.id);

	const out = await $`hello-cc-rs | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await out.text;
	tg.assert(text.trim() === "10 + 32 = 42", `unexpected output: ${text}`);
}

/** Runner: build scripts execute inside a tangram sandbox through the launcher that the proxy leaves in place of each one. Asserts cache stability: modifying another workspace member's Rust code must keep the runner process for the `lib` build script a cache hit, because a build script's inputs are the filtered workspace with only its own crate in full. */
export async function testRunnerBuildScript() {
	const source = await tests
		.get("workspace-runner-cache")
		.then(tg.Directory.expect);

	const firstResult = await buildWithStats({ source });
	const firstRunnerStats = await parseStats(firstResult, "runner_complete");
	console.log(
		"runner first build stats",
		firstRunnerStats?.map((s) => `${s.crate_name}: cached=${s.cached}`),
	);
	tg.assert(
		firstRunnerStats?.some((s) => s.crate_name === "lib"),
		"expected the first build to run the lib build script through the runner",
	);

	const originalMain = await source
		.get("packages/app/src/main.rs")
		.then(tg.File.expect)
		.then((f: tg.File) => f.text);
	const modifiedSource = tg.directory(source, {
		"packages/app/src/main.rs": tg.file(
			`${originalMain}\n// runner cache test\n`,
		),
	});

	const secondResult = await buildWithStats({ source: modifiedSource });
	const secondRunnerStats = await parseStats(secondResult, "runner_complete");
	console.log(
		"runner second build stats",
		secondRunnerStats?.map((s) => `${s.crate_name}: cached=${s.cached}`),
	);
	tg.assert(
		secondRunnerStats?.some((s) => s.crate_name === "lib"),
		"expected the second build to run the lib build script through the runner",
	);
	for (const stat of secondRunnerStats ?? []) {
		tg.assert(
			stat.cached,
			`Build script runner for ${stat.crate_name} should be a cache hit, but was a miss.`,
		);
	}

	const output = await $`app | tee ${tg.output}`
		.env(secondResult)
		.then(tg.File.expect);
	tg.assert((await output.text).includes("Built at:"));
}

/** Cargo runs each test binary in the crate's directory and can reuse its result across workspace edits. */
export async function testRunnerTests() {
	const source = await tg.directory({
		"Cargo.toml": '[workspace]\nmembers = ["app"]\nresolver = "2"\n',
		"Cargo.lock":
			'version = 4\n[[package]]\nname = "test-app"\nversion = "0.1.0"\n',
		"app/Cargo.toml": tg.file`
			[package]
			name = "test-app"
			version = "0.1.0"
			edition = "2024"

			[features]
			extra = []

			[[bin]]
			name = "extra"
			path = "src/extra.rs"
			required-features = ["extra"]
		`,
		"app/src/extra.rs": "fn main() {}",
		"app/fixture": "first",
		"app/src/main.rs": tg.file`
			fn main() { print!("program"); }
			#[test]
			fn unit() {
				let cwd = std::env::current_dir().unwrap();
				assert_eq!(cwd, std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()));
				let value = std::fs::read_to_string("fixture").unwrap();
				assert_eq!(value, std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/fixture")).unwrap());
				eprintln!("unit: {value}");
			}
		`,
		"app/tests/integration.rs": tg.file`
			#[test]
			fn integration() {
				let extra = std::env::var("CARGO_BIN_EXE_extra").unwrap();
				assert_eq!(extra, env!("CARGO_BIN_EXE_extra"));
				assert!(!std::path::Path::new(&extra).exists());
				let output = std::process::Command::new(env!("CARGO_BIN_EXE_test-app")).current_dir("/").output().unwrap();
				assert!(output.status.success());
				assert_eq!(output.stdout, b"program");
				let dir = std::env::var("CARGO_MANIFEST_DIR").unwrap();
				let value = std::fs::read_to_string(format!("{dir}/fixture")).unwrap();
				std::fs::write(concat!(env!("CARGO_TARGET_TMPDIR"), "/result"), &value).unwrap();
				eprintln!("integration: {value}");
			}
		`,
	});
	const linux = std.triple.os(std.triple.host()) === "linux";
	const run = async (
		source: tg.Directory,
		value: string,
		...args: string[]
	) => {
		const result = await buildWithStats({
			source,
			subcommand: "test",
			testArgs: ["--nocapture", ...args],
		});
		tg.assert(!(await result.tryGet("bin/test-app")));
		const log = await result.get("cargo-stderr.log").then(tg.File.expect);
		const text = await log.text;
		tg.assert(text.includes(`unit: ${value}`), text);
		tg.assert(text.includes(`integration: ${value}`), text);
		const stats = (await parseStats(result, "test_complete")) ?? [];
		tg.assert(stats.length === (linux ? 2 : 0), text);
		return stats;
	};
	const first = await run(source, "first");
	if (!linux) return;
	const commands = new Set(first.map((stat) => stat.command_id));
	tg.assert(commands.size === 2);

	const edited = await tg.directory(source, {
		"unrelated.rs": "fn unrelated() {}",
	});
	const second = await run(edited, "first");
	tg.assert(
		second.every((stat) => stat.cached && commands.has(stat.command_id)),
	);

	const changed = await tg.directory(source, { "app/fixture": "second" });
	const third = await run(changed, "second");
	tg.assert(third.every((stat) => !commands.has(stat.command_id)));

	const withArgs = await run(source, "first", "--test-threads=1");
	tg.assert(withArgs.every((stat) => !commands.has(stat.command_id)));
}

/** A test finds the paths that Cargo and rustc gave it when the project configures its target and build directories. */
export async function testRunnerTestPaths() {
	const target = rustTriple(std.triple.host());
	const source = await tg.directory({
		".cargo/config.toml": `[build]
target = "${target}"
[target.wasm32-wasip1]
runner = "wasmtime"
[target.'cfg(any(target_os = "windows", target_os = "android"))']
runner = "other-platform"
[target.'cfg(windows)']
runner = "windows"
`,
		"Cargo.toml":
			'[package]\nname = "test-app"\nversion = "0.1.0"\nedition = "2024"\n',
		"Cargo.lock":
			'version = 4\n[[package]]\nname = "test-app"\nversion = "0.1.0"\n',
		"build.rs": tg.file`
			fn main() {
				let dir = std::env::var("OUT_DIR").unwrap();
				std::fs::write(format!("{dir}/generated"), "generated").unwrap();
				std::fs::write(format!("{dir}/libplugin.so"), "").unwrap();
				println!("cargo::rustc-env=GENERATED_PATH={dir}/generated");
				println!("cargo::rustc-link-search=native={dir}");
			}
		`,
		"src/lib.rs": tg.file`
			/// \`\`\`
			/// let output = std::env::var("TANGRAM_OUTPUT").unwrap();
			/// std::fs::write(format!("{output}/doctest"), "ran").unwrap();
			/// \`\`\`
			pub const GENERATED: &str = concat!(env!("OUT_DIR"), "/generated");
		`,
		"src/main.rs": "fn main() {}",
		"tests/integration.rs": tg.file`
			#[test]
			fn integration() {
				let generated = std::env::var("GENERATED_PATH").unwrap();
				for path in [test_app::GENERATED, concat!(env!("OUT_DIR"), "/generated"), &generated] {
					assert_eq!(std::fs::read_to_string(path).unwrap(), "generated");
				}
				std::fs::write(concat!(env!("CARGO_TARGET_TMPDIR"), "/result"), "").unwrap();
				let status = std::process::Command::new(env!("CARGO_BIN_EXE_test-app")).current_dir("/").status();
				assert!(status.unwrap().success());
			}
		`,
	});

	// Cargo only adds the build script's directory to the library path when it is in the target directory.
	const sharedDirectory = tg.directory(source, {
		"tests/library.rs": tg.file`
			#[test]
			fn library() {
				let paths = std::env::var_os("LD_LIBRARY_PATH").unwrap();
				assert!(std::env::split_paths(&paths).any(|path| path.join("libplugin.so").exists()));
			}
		`,
	});
	const separateDirectory = tg.directory(source, {
		".cargo/config.toml": `[build]\nbuild-dir = "/tmp/build"\ntarget = "${target}"\n`,
	});
	const results = await Promise.all(
		[sharedDirectory, separateDirectory].map((source) =>
			buildWithStats({ source, subcommand: "test" }),
		),
	);
	const stats = await Promise.all(
		results.map((result) => parseStats(result, "test_complete")),
	);
	for (const result of results) tg.File.assert(await result.get("doctest"));
	tg.assert(stats[0]?.length === 4 && stats[1]?.length === 3);

	const customTarget = await buildWithStats({
		source,
		subcommand: "test",
		phases: {
			prepare: {
				post: `cargo() { command cargo "$@" --target-dir '/tmp/custom target'; }`,
			},
		},
	});
	tg.assert((await parseStats(customTarget, "test_complete"))?.length === 3);
}

/** Passthrough tests can read other workspace files and write into the crate without modifying the snapshot. */
export async function testRunnerWritableWorkspace() {
	const source = tg.directory({
		"Cargo.toml": '[workspace]\nmembers = ["app"]\nresolver = "2"\n',
		"Cargo.lock": 'version = 4\n[[package]]\nname = "app"\nversion = "0.1.0"\n',
		fixture: "workspace",
		"app/Cargo.toml":
			'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2024"\n',
		"app/src/main.rs": tg.file`
			fn main() {}
			#[test]
			fn workspace() {
				let value = std::fs::read_to_string("../fixture").unwrap();
				std::fs::write("result", value).unwrap();
				assert_eq!(std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/result")).unwrap(), "workspace");
			}
		`,
	});
	const output = await buildWithStats({
		passthrough: true,
		source,
		subcommand: "test",
	});
	tg.assert(!(await parseStats(output, "test_complete")));
}

/** A runner in the project's configuration runs the tests in place of the proxy. */
export async function testRunnerConfigured() {
	const source = tg.directory({
		".cargo/config.toml":
			'[target.\'cfg(unix)\']\nrunner = ["env", "PROJECT_RUNNER=1"]\n',
		"Cargo.toml":
			'[package]\nname = "test-app"\nversion = "0.1.0"\nedition = "2024"\n',
		"Cargo.lock":
			'version = 4\n[[package]]\nname = "test-app"\nversion = "0.1.0"\n',
		"src/lib.rs": tg.file`
			/// \`\`\`
			/// assert_eq!(std::env::var("PROJECT_RUNNER").as_deref(), Ok("1"));
			/// \`\`\`
			pub fn example() {}
			#[test]
			fn unit() { assert_eq!(std::env::var("PROJECT_RUNNER").as_deref(), Ok("1")); }
		`,
	});
	const result = await buildWithStats({ source, subcommand: "test" });
	const log = await result.get("cargo-stderr.log").then(tg.File.expect);
	tg.assert(!(await log.text).includes("test_complete"));
}

/** Only a command input can supply a path to the test runner. */
export async function testRunnerArgumentInput() {
	const directory = await tg.directory({ fixture: "declared" });
	const reader = std.wrap('cat "$1"');
	const manifest = tg.directory({ "Cargo.toml": "" });
	const tools = await proxy();
	const output = await std.build`
		export CARGO_MANIFEST_DIR="${manifest}"
		"${tools}/bin/tgrustc" test "${reader}" "${directory}/fixture" > "${tg.output}"
	`.then(tg.File.expect);
	tg.assert((await output.text) === "declared");

	// This separate command contains the same text, but no directory input.
	await std.build`
		export CARGO_MANIFEST_DIR="${manifest}"
		proxy="${tools}"
		if "$proxy/bin/tgrustc" test "${reader}" "\${proxy%/*}/${directory.id}/fixture" 2> log; then exit 1; fi
		grep -F 'not a declared Cargo input' log
		touch "${tg.output}"
	`;
}

/** A dependency can compile its own generated path into a public constant. */
export async function testRunnerLibraryPath() {
	const source = await tg.directory({
		"Cargo.toml":
			'[package]\nname = "consumer"\nversion = "0.1.0"\nedition = "2024"\n[dependencies]\nproducer = { path = "producer" }\n[lib]\ndoctest = false\n',
		"Cargo.lock":
			'version = 4\n[[package]]\nname = "consumer"\nversion = "0.1.0"\ndependencies = ["producer"]\n[[package]]\nname = "producer"\nversion = "0.1.0"\n',
		"producer/Cargo.toml":
			'[package]\nname = "producer"\nversion = "0.1.0"\nedition = "2024"\n',
		"producer/build.rs": tg.file`
			fn main() {
				let dir = std::env::var("OUT_DIR").unwrap();
				std::fs::write(format!("{dir}/library-input"), "library-data").unwrap();
			}
		`,
		"producer/src/lib.rs":
			'pub const PATH: &str = concat!(env!("OUT_DIR"), "/library-input");',
		"src/lib.rs": tg.file`
			#[test]
			fn generated() {
				assert_eq!(std::fs::read_to_string(producer::PATH).unwrap(), "library-data");
			}
		`,
	});
	await buildWithStats({ source, subcommand: "test" });
}

/** Cargo does not pass OUT_DIR to the runner. The test has only the path rustc compiled into it. */
export async function testRunnerCompiledPath() {
	const source = await tg.directory({
		"Cargo.toml":
			'[package]\nname = "generated"\nversion = "0.1.0"\nedition = "2024"\n[lib]\ndoctest = false\n',
		"Cargo.lock":
			'version = 4\n[[package]]\nname = "generated"\nversion = "0.1.0"\n',
		"build.rs": tg.file`
			fn main() {
				let dir = std::env::var("OUT_DIR").unwrap();
				std::fs::write(format!("{dir}/message"), "hello").unwrap();
			}
		`,
		"src/lib.rs": tg.file`
			#[test]
			fn generated() {
				let path = concat!(env!("OUT_DIR"), "/message");
				assert_eq!(std::fs::read_to_string(path).unwrap(), "hello");
			}
		`,
	});
	const result = await buildWithStats({ source, subcommand: "test" });
	tg.assert((await parseStats(result, "test_complete"))?.length === 1);
}

/** Changing only a generated file invalidates a test that reads its path at runtime. */
export async function testRunnerGeneratedFile() {
	const binary = std.wrap(`cat "$GENERATED_PATH"`);
	return std.build`
		export CARGO_MANIFEST_DIR="${tg.directory({ fixture: "input" })}"
		dir="$PWD/custom build/debug/build/app/0123/out"
		mkdir -p "$dir"
		export GENERATED_PATH="$dir/generated"
		for value in first second; do
			printf %s "$value" > "$GENERATED_PATH"
			result=$("${proxy()}/bin/tgrustc" test "${binary}")
			test "$result" = "$value"
		done
		touch "${tg.output}"
	`.then(tg.File.expect);
}

/** The runner replays both streams and the original exit code for a cached test failure. */
export async function testRunnerFailure() {
	const binary = std.wrap(`printf '%s' "$1"
printf 'the test failed\n' >&2
exit 37`);
	const output = await std.build`
		export CARGO_MANIFEST_DIR="${tg.directory({ fixture: "input" })}"
		for run in first second; do
			status=0
			"${proxy()}/bin/tgrustc" test "${binary}" "test output" > stdout 2> stderr || status=$?
			cat stderr >&2
			test "$status" = 37
			test "$(cat stdout)" = "test output"
			grep -qx "the test failed" stderr
			grep 'test_complete ' stderr >> "${tg.output}"
		done
	`.then(tg.File.expect);
	return output;
}

/** A sandboxed runner translates a cached link search path to the store that Cargo can read. */
export async function testRunnerStorePath() {
	const library = await tg.directory({ "library.txt": "cached library" });
	// Reproduce the output of a build script cached in a sandbox with a different store mount.
	const script = std.wrap(`printf %s /producer/store > "$TANGRAM_OUTPUT/store"
echo "cargo:rustc-link-search=native=/producer/store/${library.id}"`);
	const output = await std.build`
		export CARGO_MANIFEST_DIR="${library}"
		export OUT_DIR="$PWD/out"
		mkdir "$OUT_DIR"
		directive=$("${proxy()}/bin/tgrustc" runner "${script}")
		# The file still exists, but the second command receives only the path in stdout.
		export CARGO_MANIFEST_DIR="${tg.directory({ other: "other" })}"
		for attempt in first replay; do
			if "${proxy()}/bin/tgrustc" runner "${script}" > directives 2> log; then exit 1; fi
			grep -F 'undeclared artifact' log
			test ! -s directives
		done
		grep -F 'cached=true' log
		cat "\${directive#cargo:rustc-link-search=native=}/library.txt" > "${tg.output}"
	`.then(tg.File.expect);
	tg.assert((await output.text) === "cached library");
}

/** Regression: NODE_PATH must reach build scripts unmangled. */
export async function testRunnerEnvPassthrough() {
	// Unique source per invocation — a cached result would be a false negative.
	const baseSource = await tests
		.get("runner-env-passthrough")
		.then(tg.Directory.expect);
	const mainRs = await baseSource.get("src/main.rs").then(tg.File.expect);
	const mainRsText = await mainRs.text;
	const source = tg.directory(baseSource, {
		src: { "main.rs": `${mainRsText}\n// ${Date.now()}\n` },
	});

	const result = await cargo.build({
		source,
		proxy: true,
		env: {
			NODE_PATH: "/some/node/modules",
		},
	});
	console.log("testRunnerEnvPassthrough result", result.id);

	const output = await $`runner-env-passthrough | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text.includes("NODE_PATH was:"),
		"Build script should have received NODE_PATH.",
	);
}

/** Regression: tools at `$NODE_PATH/.bin/<tool>` (a npm/bun pattern) must be
 *  reachable from a build script via PATH, and symlinks inside that dir must
 *  resolve through the checkin. */
export async function testRunnerPathTools() {
	// Fake `node_modules` with a `.bin` symlink, mimicking npm/bun layout.
	const toolFile = tg.file("tool output from my-tool\n");
	const nodeModules = tg.directory({
		"my-tool-pkg": {
			"tool.sh": toolFile,
		},
		".bin": {
			"my-tool": tg.symlink("../my-tool-pkg/tool.sh"),
		},
	});

	const baseSource = await tests
		.get("runner-path-tools")
		.then(tg.Directory.expect);
	const mainRs = await baseSource.get("src/main.rs").then(tg.File.expect);
	const mainRsText = await mainRs.text;
	const source = tg.directory(baseSource, {
		node_modules: nodeModules,
		src: { "main.rs": `${mainRsText}\n// ${Date.now()}\n` },
	});

	const result = await cargo.build({
		source,
		proxy: true,
		phases: {
			prepare: {
				post: `export NODE_PATH="$TGRUSTC_SOURCE_DIR/node_modules" && export PATH="$PATH:$NODE_PATH/.bin"`,
			},
		},
	});
	console.log("testRunnerPathTools result", result.id);

	const output = await $`runner-path-tools | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text.includes("tool output from my-tool"),
		"Build script should have run my-tool from NODE_PATH/.bin.",
	);
}

/** Regression: rustc cfg probes via RUSTC_WRAPPER must work from a build
 *  script (rustix/getrandom/etc. use `cargo:rustc-cfg=...` after probing). */
export async function testRunnerCfgProbe() {
	const baseSource = await tests
		.get("runner-cfg-probe")
		.then(tg.Directory.expect);
	const mainRs = await baseSource.get("src/main.rs").then(tg.File.expect);
	const mainRsText = await mainRs.text;
	const source = tg.directory(baseSource, {
		src: { "main.rs": `${mainRsText}\n// ${Date.now()}\n` },
	});

	const result = await cargo.build({
		source,
		proxy: true,
	});
	console.log("testRunnerCfgProbe result", result.id);

	const output = await $`runner-cfg-probe | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text.includes("probe passed"),
		"Build script cfg probe via RUSTC_WRAPPER should succeed in runner mode.",
	);
}

/** Regression: runner sandbox lacks /usr/bin/env; std.wrap'd binaries with an
 *  explicit interpreter must still resolve via PATH. */
export async function testRunnerPathExec() {
	const host = await std.triple.host();
	const dashBin = await dash({ host })
		.then((d) => d.get("bin/dash"))
		.then(tg.File.expect);
	const script = tg.file({
		contents: '#!/usr/bin/env sh\necho "hello from exec tool"\n',
		executable: true,
	});
	const tool = await std.wrap(script, { interpreter: dashBin, host });
	const toolDir = tg.directory({ bin: { "my-exec-tool": tool } });

	// Unique source per invocation — a cached result would be a false negative.
	const baseSource = await tests
		.get("runner-path-exec")
		.then(tg.Directory.expect);
	const mainRs = await baseSource.get("src/main.rs").then(tg.File.expect);
	const mainRsText = await mainRs.text;
	const source = tg.directory(baseSource, {
		src: { "main.rs": `${mainRsText}\n// ${Date.now()}\n` },
	});

	const result = await cargo.build({
		source,
		proxy: true,
		env: std.env.arg(toolDir, {}),
	});
	console.log("testRunnerPathExec result", result.id);

	const output = await $`runner-path-exec | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text.includes("hello from exec tool"),
		"Build script should have executed the tool from PATH.",
	);
}

/** Build script in a workspace member reads a sibling workspace file via
 *  `CARGO_MANIFEST_DIR/..`. The runner sandbox must expose the workspace root,
 *  not only the per-crate manifest dir. */
export async function testRunnerWorkspaceRootAccess() {
	const source = await tests
		.get("workspace-root-access")
		.then(tg.Directory.expect);
	const result = await cargo.build({ source, proxy: true });
	console.log("testRunnerWorkspaceRootAccess result", result.id);

	const output = await $`app | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text.includes("workspace-level shared configuration"),
		`expected output to include workspace config, got: ${text}`,
	);
}

/** Modifying a workspace member must not invalidate the runner cache for
 *  unrelated sibling crates. */
export async function testRunnerCacheHitWorkspace() {
	const source = await tests
		.get("workspace-runner-cache")
		.then(tg.Directory.expect);
	await assertCacheHit({
		source,
		modifyPath: "packages/app/src/main.rs",
		expectations: {
			lib: true,
		},
	});
}

/** Runner: a build script that exports a path into `OUT_DIR` relative to its manifest directory, which a macro such as `rust-embed`'s requires to stay relative under its `compression` feature, runs through the runner, and the crate that reads the path compiles through the proxy. */
export async function testRunnerRelativeOutDir() {
	const source = await tests
		.get("runner-relative-out-dir")
		.then(tg.Directory.expect);
	const result = await buildWithStats({ source });
	console.log("testRunnerRelativeOutDir result", result.id);
	const runnerStats = await parseStats(result, "runner_complete");
	tg.assert(
		runnerStats?.some((s) => s.crate_name === "app"),
		"expected the app build script to run through the runner",
	);

	const output = await $`app | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text.trim() === "hello from the output directory",
		`unexpected output: ${text}`,
	);
	return result;
}

/** A workspace crate that includes a file from outside of its directory compiles through the proxy. Changing that file recompiles the crate, and changing another crate does not. */
export async function testIncludeOutsideCrate() {
	const source = await tests
		.get("workspace-include-outside-crate")
		.then(tg.Directory.expect);
	const result = await buildWithStats({ source });
	console.log("testIncludeOutsideCrate result", result.id);
	const stats = await parseStats(result);
	tg.assert(
		stats !== undefined && getCrateStatus(stats, "app") !== undefined,
		"expected app to compile through the proxy",
	);

	const output = await $`app | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text.trim() === "hello from outside the crate",
		`unexpected output: ${text}`,
	);

	await assertCacheHit({
		source,
		modifyPath: "shared/message.txt",
		expectations: { app: false },
	});
	await assertCacheHit({
		source,
		modifyPath: "packages/other/src/lib.rs",
		expectations: { app: true, other: false },
	});
	return result;
}

/** The build script of a workspace's root package compiles from only the files that rustc reads for it, although the root package's directory holds the whole workspace. Changing the root package's own source or a member's source recompiles that crate, and keeps the build script's compilation a cache hit. */
export async function testRootBuildScriptCacheHit() {
	const source = await tests
		.get("workspace-root-build-script")
		.then(tg.Directory.expect);
	const { secondResult } = await assertCacheHit({
		source,
		modifyPath: "src/main.rs",
		expectations: {
			app: false,
			"build_script_build(app)": true,
		},
	});
	const output = await $`app | tee ${tg.output}`
		.env(secondResult)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text.trim() === "hello from the root build script!",
		`unexpected output: ${text}`,
	);
	await assertCacheHit({
		source,
		modifyPath: "packages/greeting/src/lib.rs",
		expectations: {
			greeting: false,
			"build_script_build(app)": true,
		},
	});
}

/** Stable: build scripts run through the runner on the stable toolchain. */
export async function testStableRunner() {
	const result = await cargo.build({
		source: tests.get("hello-cc-rs").then(tg.Directory.expect),
		captureStderr: true,
		channel: "stable",
		proxy: true,
	});
	console.log("testStableRunner result", result.id);
	const runnerStats = await parseStats(result, "runner_complete");
	tg.assert(
		runnerStats?.some((s) => s.crate_name === "hello-cc-rs"),
		"expected the hello-cc-rs build script to run through the runner",
	);

	const out = await $`hello-cc-rs | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await out.text;
	tg.assert(text.trim() === "10 + 32 = 42", `unexpected output: ${text}`);
	return result;
}

/** In passthrough mode the workspace and build scripts run locally. */
export async function testStableLinkerPassthrough() {
	const result = await cargo.build({
		source: tests.get("hello-proc-macro-deps").then(tg.Directory.expect),
		captureStderr: true,
		channel: "stable",
		env: { TANGRAM_LINKER_PASSTHROUGH: "1" },
		passthrough: true,
		proxy: true,
	});
	console.log("testStableLinkerPassthrough result", result.id);
	tg.assert(!(await parseStats(result, "runner_complete"))?.length);
	await result.get("bin/app").then(tg.File.expect);
	return result;
}

/** Stable: a proxied build sets no `RUSTC_BOOTSTRAP` in Cargo's environment, so a stable Cargo would reject any unstable option that the build passed. The fixture asserts this while it builds. The crate compiles directly and its build script runs directly, because both belong to the passthrough project, so both see Cargo's own environment. */
export async function testStableBootstrapEnv() {
	const result = await cargo.build({
		source: tests.get("stable-bootstrap-env").then(tg.Directory.expect),
		channel: "stable",
		passthrough: true,
		proxy: true,
	});
	console.log("testStableBootstrapEnv result", result.id);

	await result.get("bin/stable-bootstrap-env").then(tg.File.expect);
	return result;
}

/** Runner: a build script that the proxy compiled runs directly when its package is named in `TGRUSTC_RUNNER_PASSTHROUGH`. The fixture's build script asserts that it runs directly. */
export async function testRunnerPassthrough() {
	const result = await cargo.build({
		source: tests.get("runner-passthrough").then(tg.Directory.expect),
		captureStderr: true,
		env: { TGRUSTC_RUNNER_PASSTHROUGH: "runner-passthrough" },
		proxy: true,
	});
	console.log("testRunnerPassthrough result", result.id);
	const runnerStats = await parseStats(result, "runner_complete");
	tg.assert(
		runnerStats === undefined,
		"expected no build script to run through the runner",
	);
	const compileStats = await parseStats(result);
	tg.assert(
		compileStats?.some(
			(s) => s.crate_name === "build_script_build(runner_passthrough)",
		),
		"expected the build script to compile through the proxy",
	);

	const output = await $`runner-passthrough | tee ${tg.output}`
		.env(result)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(text.trim() === "ran directly", `unexpected output: ${text}`);
	return result;
}

export async function test() {
	const linux = std.triple.os(std.triple.host()) === "linux";
	await Promise.all([
		testProbe(),
		testLinkerSelection(),
		testHostCallerArgumentFile(),
		testHostCallerLibraryPath(),
		testHostCargoVariables(),
		testWorkspace(),
		testCodegen(),
		testCodegenEnv(),
		testProcMacroDeps(),
		testWorkspaceMode2(),
		testHello(),
		testProcMacro(),
		testProcMacroWithDeps(),
		testProcMacroWorkingDirectory(),
		testProcMacroCross(),
		testProxyCrossterm(),
		testExternalTsImport(),
		testPassthrough(),
		testXzNative(),
		testVendoredTransitiveDeps(),
		testAliasedExtern(),
		testPubUseReexport(),
		testVendoredPubUse(),
		testDependencyMacroSource(),
		testIndirectWorkspaceDependency(),
		testCcRs(),
		testProxyCompiles(),
		testProxyMetadata(),
		testPkgconfig(),
		testOpenSSL(),
		testBindgen(),
		testBuildScriptEnvDep(),
		testBuildScriptFileDep(),
		testWorkspaceBuildScript(),
		testIncludeOutsideCrate(),
		testRunnerRelativeOutDir(),
		testRunnerBuildScript(),
		testRunnerConfigured(),
		testRunnerFailure(),
		testRunnerArgumentInput(),
		testRunnerCompiledPath(),
		testRunnerLibraryPath(),
		testRunnerGeneratedFile(),
		linux ? testRunnerTestPaths() : null,
		testRunnerTests(),
		testRunnerWritableWorkspace(),
		testRunnerStorePath(),
		testRunnerCfgProbe(),
		testRunnerEnvPassthrough(),
		testRunnerPathTools(),
		testRunnerPassthrough(),
		testRunnerPathExec(),
		testRunnerWorkspaceRootAccess(),
		testRunnerCacheHitWorkspace(),
		testStableRunner(),
		testStableLinkerPassthrough(),
		testStableBootstrapEnv(),
		testCacheHitVendoredDeps(),
		testCacheHitSharedDepsAcrossProjects(),
		testCacheHitUnchangedWorkspaceCrates(),
		testTrimPaths(),
		testSourceFileVariable(),
		testMultiVersionCacheHit(),
		testCacheHitWithDepVars(),
		testCacheHitWithPreScript(),
		testSysLinkCache(),
		testRootBuildScriptCacheHit(),
	]);
	return true;
}
