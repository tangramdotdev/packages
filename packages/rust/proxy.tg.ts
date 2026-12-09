import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };
import dash from "dash" with { source: "../dash.tg.ts" };
import { libclang } from "llvm" with { source: "../llvm" };
import openssl from "openssl" with { source: "../openssl.tg.ts" };
import pkgconf from "pkgconf" with { source: "../pkgconf.tg.ts" };
import xz from "xz" with { source: "../xz.tg.ts" };

import { cargo, rustTriple, self, VERSION } from "./tangram.ts";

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
			proxy: false,
			profile: "dev",
			useCargoVendor: true,
		},
		...args,
	);
}

/** Cargo run command that wires tgrustc as RUSTC_WRAPPER over the
 *  hello-proc-macro-deps fixture. Used by test-remote-cache.nu: cargo runs on
 *  the host (target/ on host), only rustc invocations spawn sandbox processes.
 *  Each sandbox process must produce a portable cache key for cross-machine
 *  reuse, which is what the remote-cache test validates.
 *
 *  `TGRUSTC_SANDBOX_TOOLCHAIN` and `TGRUSTC_SANDBOX_SDK` override what the
 *  wrapper places inside the sub-sandbox. The host rustup toolchain is not
 *  sandbox-safe (its rustc has a host-system ELF interpreter); the
 *  `std.wrap`-ed `self()` toolchain is. The SDK provides `cc` for rustc's
 *  linker step on final binaries. */
export async function runProcMacroDeps() {
	const wrapper = await proxy();
	const source = await tests
		.get("hello-proc-macro-deps")
		.then(tg.Directory.expect);
	const host = std.triple.host();
	const rustHost = rustTriple(host);
	const sandboxToolchain = await self({ host: rustHost, channel: "stable" });
	const sdkArgs: Array<std.sdk.ArgObject> = [
		{ host: rustHost, target: rustHost },
	];
	if (std.triple.os(rustHost) === "linux") {
		sdkArgs.push({ toolchain: "gnu" });
	}
	const sandboxSdk = await std.sdk(...sdkArgs);
	return cargo.run({
		source,
		proxy: false,
		env: {
			RUSTC_WRAPPER: tg`${wrapper}/bin/tgrustc`,
			TGRUSTC_SANDBOX_TOOLCHAIN: sandboxToolchain,
			TGRUSTC_SANDBOX_SDK: sandboxSdk,
		},
		pre: 'export TGRUSTC_PASSTHROUGH_PROJECT_DIR="$PWD"',
	});
}

/** Phase-4: workspace with proc-macro crate + crates.io deps. */
export async function testProcMacroDeps() {
	const wrapper = await proxy();
	const source = await tests
		.get("hello-proc-macro-deps")
		.then(tg.Directory.expect);

	const result = await cargo.build({
		source,
		proxy: false,
		captureStderr: true,
		env: {
			RUSTC_WRAPPER: tg`${wrapper}/bin/tgrustc`,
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
	const wrapper = await proxy();
	const source = await tests.get("hello-codegen").then(tg.Directory.expect);

	const result = await cargo.build({
		source,
		proxy: false,
		env: {
			RUSTC_WRAPPER: tg`${wrapper}/bin/tgrustc`,
		},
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

/** Phase-5: hello-workspace with proxy + passthrough. Workspace members compile via passthrough on host rustc; vendored deps go through tangram sandbox processes. */
export async function testWorkspaceMode2() {
	const wrapper = await proxy();
	const source = await tests.get("hello-workspace").then(tg.Directory.expect);

	const result = await cargo.build({
		source,
		proxy: false,
		captureStderr: true,
		verbose: true,
		env: {
			RUSTC_WRAPPER: tg`${wrapper}/bin/tgrustc`,
		},
		pre: tg`export TGRUSTC_PASSTHROUGH_PROJECT_DIR="$TGRUSTC_SOURCE_DIR"`,
	});
	console.log("testWorkspaceMode2 result", result.id);

	const stderrLog = await result
		.tryGet("cargo-stderr.log")
		.then((a) => (a instanceof tg.File ? a : undefined));
	if (stderrLog) {
		const text = await stderrLog.text;
		console.log("cargo stderr (first 4000 chars):\n", text.slice(0, 4000));
	}

	const out = await $`cli | tee ${tg.output}`.env(result).then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "Hello from a workspace!",
		`unexpected output: ${text}`,
	);
	return result;
}

/** Phase-2: workspace with cli + greeting lib. Exercises --extern and -L. */
export async function testWorkspace() {
	const wrapper = await proxy();
	const source = await tests.get("hello-workspace").then(tg.Directory.expect);

	const result = await cargo.build({
		source,
		proxy: false,
		captureStderr: true,
		verbose: true,
		env: {
			RUSTC_WRAPPER: tg`${wrapper}/bin/tgrustc`,
		},
	});
	console.log("testWorkspace result", result.id);

	const stderrLog = await result
		.tryGet("cargo-stderr.log")
		.then((a) => (a instanceof tg.File ? a : undefined));
	if (stderrLog) {
		const text = await stderrLog.text;
		console.log("cargo stderr (first 4000 chars):\n", text.slice(0, 4000));
	}

	const out = await $`cli | tee ${tg.output}`.env(result).then(tg.File.expect);
	const text = await out.text;
	tg.assert(
		text.trim() === "Hello from a workspace!",
		`unexpected output: ${text}`,
	);
	return result;
}

/** Phase-1 probe: build a tiny single-bin cargo project with tgrustc as RUSTC_WRAPPER. */
export async function testProbe() {
	const wrapper = await proxy();

	const result = await cargo.build({
		source: probeFixture,
		proxy: false,
		env: {
			RUSTC_WRAPPER: tg`${wrapper}/bin/tgrustc`,
		},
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
	const command = await cargo.run({ source: probeFixture, passthrough: false });
	const script = tg.Template.expect((await command.args)[1]?.value);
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
		bash -c "$HOST_CARGO" -- build --offline
		target/debug/probe > "${tg.output}"
	`
		.env(self(), { HOST_CARGO: script })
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

/** A crate of a host build that reads a variable of the caller's shell with `option_env!` sees the caller's value, also when rustc escapes the variable's name in its dependency information, and a change to the value compiles only that crate again. */
export async function testHostCallerVariable() {
	const fixture = await tests
		.get("indirect-workspace-dependency")
		.then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"top/src/main.rs": tg.file`
			fn main() {
				println!("{}: {} {}", middle::middle_value(), option_env!("CALLER_VARIABLE").unwrap_or("unset"), option_env!(r"ESCAPED\\NAME").unwrap_or("unset"));
			}
		`,
	});
	// Use a new value in each run of the test, so that the compilation that reads it cannot be cached.
	const value = `second-${Date.now()}`;
	const output = await hostBuilds({
		caller: { "ESCAPED\\NAME": "escaped" },
		executable: "top",
		first: "CALLER_VARIABLE=first",
		second: `CALLER_VARIABLE=${value}`,
		source,
	});
	for (const [name, expected] of [
		["first", "first"],
		["second", value],
	] as const) {
		const stdout = await output.get(`${name}/stdout`).then(tg.File.expect);
		const text = (await stdout.text).trim();
		tg.assert(text === `43: ${expected} escaped`, `unexpected output: ${text}`);
	}
	const second = await output.get("second").then(tg.Directory.expect);
	await assertCached(second, { leaf: true, middle: true, top: false });
}

/** A crate of a host build that requires a variable of the caller's shell with `env!` fails to compile without it, and compiles again with only the variables that its dependency information names. It sees the caller's value, and every crate is a cache hit after the caller's other variables and the host entries of its `PATH` change. */
export async function testHostCallerRequiredVariable() {
	const fixture = await tests
		.get("indirect-workspace-dependency")
		.then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"top/src/main.rs": tg.file`
			fn main() {
				println!("{}: {}", middle::middle_value(), env!("CALLER_VARIABLE"));
			}
		`,
	});
	const output = await hostBuilds({
		executable: "top",
		first: "CALLER_VARIABLE=value UNRELATED=first",
		second: 'CALLER_VARIABLE=value UNRELATED=second PATH="$PATH:/changed"',
		source,
	});
	for (const name of ["first", "second"]) {
		const stdout = await output.get(`${name}/stdout`).then(tg.File.expect);
		const text = (await stdout.text).trim();
		tg.assert(text === "43: value", `unexpected output: ${text}`);
	}
	const second = await output.get("second").then(tg.Directory.expect);
	await assertCached(second, { leaf: true, middle: true, top: true });
}

/** A compilation whose arguments name a file of more arguments, which the proxy does not read, leaves the caller's variables out like every other compilation. `RUSTFLAGS` gives every compilation the file, which sets a configuration that the executable reports, so that the test shows that rustc read the file in the sandbox. Every crate is a cache hit after the caller's variables and the host entries of its `PATH` change. */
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
	const env = {
		RUSTFLAGS: await tg`@${tg.file("--cfg=argument_file\n")}`,
	};
	// Use a new value in each run of the test, so that a compilation that keeps the caller's variables cannot be a cache hit of an earlier run.
	const unrelated = `second-${Date.now()}`;
	const output = await hostBuilds({
		env,
		executable: "top",
		first: "UNRELATED=first",
		second: `UNRELATED=${unrelated} PATH="$PATH:/changed"`,
		source,
	});
	for (const name of ["first", "second"]) {
		const stdout = await output.get(`${name}/stdout`).then(tg.File.expect);
		const text = (await stdout.text).trim();
		tg.assert(text === "43: the argument file", `unexpected output: ${text}`);
	}
	const second = await output.get("second").then(tg.Directory.expect);
	await assertCached(second, { leaf: true, middle: true, top: true });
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
	const assignment = await tg`LIBRARY_PATH=${library}`;
	const output = await hostBuilds({
		executable: "top",
		first: assignment,
		second: assignment,
		source,
	});
	for (const name of ["first", "second"]) {
		const stdout = await output.get(`${name}/stdout`).then(tg.File.expect);
		const text = (await stdout.text).trim();
		tg.assert(text === "43: the caller library", `unexpected output: ${text}`);
	}
}

/** A procedural macro of a host build reads with `std::env::var`, which rustc does not report, the variables that Cargo sets from the `[env]` table of its configuration and from a build script's `cargo::rustc-env`, also when the caller's shell holds the same values. */
export async function testHostCargoVariables() {
	const fixture = await tests.get("hello-proc-macro").then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		".cargo/config.toml": tg.file`
			[env]
			FROM_CONFIG = { value = "declared", force = true }
		`,
		"app/build.rs": tg.file`
			fn main() {
				println!("cargo::rustc-env=FROM_SCRIPT=declared");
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
				let text = format!("{} {}", read("FROM_CONFIG"), read("FROM_SCRIPT"));
				format!("{text:?}").parse().unwrap()
			}
		`,
	});
	const output = await hostBuilds({
		executable: "app",
		first: "FROM_CONFIG=declared FROM_SCRIPT=declared",
		second: "FROM_CONFIG=caller FROM_SCRIPT=caller",
		source,
	});
	for (const name of ["first", "second"]) {
		const stdout = await output.get(`${name}/stdout`).then(tg.File.expect);
		const text = (await stdout.text).trim();
		tg.assert(text === "declared declared", `unexpected output: ${text}`);
	}
}

/** A crate of a sandboxed build that reads a tracked variable with `option_env!` sees its value, which the crate's first compilation without the variable cannot report as unset, and a change to the value compiles only that crate again. The other crates keep their commands. */
export async function testTrackedVariable() {
	const source = await trackedSource(
		"testTrackedVariable",
		`println!("{}: {}", middle::middle_value(), option_env!("TRACKED_VARIABLE").unwrap_or("unset"));`,
	);
	// Use new values in each run of the test, so that the compilation that reads them cannot be cached.
	const stamp = Date.now();
	const [first, second] = await trackedBuilds(
		source,
		{ TRACKED_VARIABLE: `first-${stamp}` },
		{ TRACKED_VARIABLE: `second-${stamp}` },
	);
	await assertPrints("top", [
		[first, `43: first-${stamp}`],
		[second, `43: second-${stamp}`],
	]);
	await assertUnchanged(first, second, {
		leaf: true,
		middle: true,
		top: false,
	});
}

/** A crate of a sandboxed build that requires a tracked variable with `env!` fails to compile without it, compiles again with it, and sees its value. A change to the value compiles only that crate again. */
export async function testTrackedRequiredVariable() {
	const source = await trackedSource(
		"testTrackedRequiredVariable",
		`println!("{}: {}", middle::middle_value(), env!("TRACKED_VARIABLE"));`,
	);
	const stamp = Date.now();
	const [first, second] = await trackedBuilds(
		source,
		{ TRACKED_VARIABLE: `first-${stamp}` },
		{ TRACKED_VARIABLE: `second-${stamp}` },
	);
	await assertPrints("top", [
		[first, `43: first-${stamp}`],
		[second, `43: second-${stamp}`],
	]);
	await assertUnchanged(first, second, {
		leaf: true,
		middle: true,
		top: false,
	});
}

/** A variable that a sandboxed build does not track reaches every compilation, also when the build tracks another variable. */
export async function testUntrackedVariable() {
	const source = await trackedSource(
		"testUntrackedVariable",
		`println!("{}: {}", middle::middle_value(), option_env!("UNTRACKED_VARIABLE").unwrap_or("unset"));`,
	);
	const stamp = Date.now();
	const [first, second] = await trackedBuilds(
		source,
		{ TRACKED_VARIABLE: "value", UNTRACKED_VARIABLE: `first-${stamp}` },
		{ TRACKED_VARIABLE: "value", UNTRACKED_VARIABLE: `second-${stamp}` },
	);
	await assertPrints("top", [
		[first, `43: first-${stamp}`],
		[second, `43: second-${stamp}`],
	]);
	await assertUnchanged(first, second, {
		leaf: false,
		middle: false,
		top: false,
	});
}

/** A build script of a sandboxed build receives a tracked variable only if it reports reading it with `cargo::rerun-if-env-changed`, and then sees its value. A build script that does not report it runs with the same command after the value changes. */
export async function testTrackedBuildScriptVariable() {
	const source = await tg.directory(
		await trackedSource(
			"testTrackedBuildScriptVariable",
			`println!("{}: {}", middle::middle_value(), env!("FROM_SCRIPT"));`,
		),
		{
			"leaf/build.rs": tg.file`
				fn main() {}
			`,
			"top/build.rs": tg.file`
				fn main() {
					println!("cargo::rerun-if-env-changed=TRACKED_VARIABLE");
					let value = std::env::var("TRACKED_VARIABLE").unwrap_or_else(|_| "unset".to_owned());
					println!("cargo::rustc-env=FROM_SCRIPT={value}");
				}
			`,
		},
	);
	const stamp = Date.now();
	const [first, second] = await trackedBuilds(
		source,
		{ TRACKED_VARIABLE: `first-${stamp}` },
		{ TRACKED_VARIABLE: `second-${stamp}` },
	);
	await assertPrints("top", [
		[first, `43: first-${stamp}`],
		[second, `43: second-${stamp}`],
	]);
	await assertUnchanged(
		first,
		second,
		{ leaf: true, top: false },
		"runner_complete",
	);
	await assertUnchanged(first, second, { leaf: true, middle: true });
}

/** A crate of a host build that reads a tracked variable that the build declares sees its value, and a change to the value compiles only that crate again, although a declared variable that the build does not track reaches every compilation. */
export async function testHostTrackedVariable() {
	const source = await trackedSource(
		"testHostTrackedVariable",
		`println!("{}: {}", middle::middle_value(), option_env!("TRACKED_VARIABLE").unwrap_or("unset"));`,
	);
	const stamp = Date.now();
	const output = await hostBuilds({
		env: { TRACKED_VARIABLE: `first-${stamp}` },
		executable: "top",
		first: "",
		second: "",
		secondEnv: { TRACKED_VARIABLE: `second-${stamp}` },
		source,
		trackedEnv: ["TRACKED_VARIABLE"],
	});
	for (const name of ["first", "second"]) {
		const stdout = await output.get(`${name}/stdout`).then(tg.File.expect);
		const text = (await stdout.text).trim();
		tg.assert(text === `43: ${name}-${stamp}`, `unexpected output: ${text}`);
	}
	const first = await output.get("first").then(tg.Directory.expect);
	const second = await output.get("second").then(tg.Directory.expect);
	await assertUnchanged(first, second, {
		leaf: true,
		middle: true,
		top: false,
	});
}

/** A compilation of a host build can read the sources of the crates from outside of the workspace that it depends on, also the source of a crate whose macro it uses through another crate, so that rustc shows the line of the macro in an error. Rustc does not see the variables that name the sources. A source that the server does not have is left out of the compilation and of the record that named it, and a dependency that has no record is named in a message. */
export async function testDependencySources() {
	const fixture = await tests
		.get("dependency-sources")
		.then(tg.Directory.expect);
	const source = await fixture.get("app").then(tg.Directory.expect);

	// Give each crate of the vendor directory the checksum that the lockfile records for it.
	const checksums = {
		inner: "33bf6fbd7cd8379785a21e233d8e09f824e7bab459168a96312c1c882c1d7e1f",
		upstream:
			"1581e27de87bffae0bd4d745cd7964e68528d7a83e2e4c259a782d275df6f558",
	};
	const vendor = await tg.directory(
		await fixture.get("vendor").then(tg.Directory.expect),
		...Object.entries(checksums).map(([name, checksum]) => ({
			[`${name}/.cargo-checksum.json`]: tg.file(
				JSON.stringify({ files: {}, package: checksum }),
			),
		})),
	);

	// Create the sources of the executable that the later builds compile.
	const main = (argument: string, comment: string) =>
		tg.file(
			`fn main() {\n\t// ${comment}\n\tprintln!("{} {}", upstream::value!(${argument}), option_env!("TGRUSTC_DEPENDENCY_SOURCES_0").unwrap_or("unset"));\n}\n`,
		);
	const command = await cargo.run({ passthrough: false, source });
	const script = tg.Template.expect((await command.args)[1]?.value);
	const message = "The line of the macro in the source of the inner crate.";

	// Require the proxy to remove a source that the server does not have from the record on macOS, where the server cannot start a process whose command names one. On Linux the server starts the process, which then cannot read the source.
	const removed =
		std.triple.os(std.triple.host()) === "darwin"
			? `if grep -Eq '^dir_[a-z0-9]*000000' "$upstream"; then fail "expected the record not to name the source that the server does not have" missing; fi; [ "$(wc -l < "$upstream")" -eq 2 ] || fail "expected the record to keep the sources that the server has" missing`
			: "";
	return await std.build`
		cp -R ${source} work
		cp -R ${vendor} vendor
		chmod -R u+w work vendor
		vendor="$PWD/vendor"
		cd work
		export HOME="$PWD"
		mkdir -p .cargo "${tg.output}"
		printf '[source.crates-io]\\nreplace-with = "vendored"\\n\\n[source.vendored]\\ndirectory = "%s"\\n' "$vendor" > .cargo/config.toml

		build() {
			bash -c "$HOST_CARGO" -- build --offline -v 2> "${tg.output}/$1"
		}

		fail() {
			echo "$1" >&2
			cat "${tg.output}/$2" >&2
			exit 1
		}

		record() {
			find target -path "*/.tangram-sources/lib$1-*"
		}

		# Build, and require the library of each crate from outside of the workspace to record its own source and the sources of its dependencies, and the executable to record nothing.
		build first || fail "expected the first build to succeed" first
		[ "$(target/debug/app)" = "42 unset" ] || fail "expected rustc not to see the variables that name the sources" first
		[ "$(wc -l < "$(record inner)")" -eq 1 ] || fail "expected the inner crate to record its source" first
		[ "$(wc -l < "$(record upstream)")" -eq 2 ] || fail "expected the upstream crate to record its source and the inner crate's" first
		[ -z "$(record app)" ] || fail "expected the executable to record nothing" first

		# Give the inner crate's macro an argument that it does not take, and require rustc to show the line of the macro that it tried to match, which it reads from the inner crate's source.
		cp ${main("1", "mismatched")} src/main.rs
		if build mismatched; then
			fail "expected the build to fail" mismatched
		fi
		grep -q "${message}" "${tg.output}/mismatched" || fail "expected rustc to show the line of the macro" mismatched

		# Name a source that the server does not have in the upstream crate's record, and require the build to succeed.
		upstream="$(record upstream)"
		head -n 1 "$upstream" | sed -E 's/^(dir_[a-z0-9]*)[a-z0-9]{6}/\\1000000/' >> "$upstream"
		cp ${main("answer", "missing")} src/main.rs
		build missing || fail "expected the build to succeed without the source that the server does not have" missing
		[ "$(target/debug/app)" = "42 unset" ] || fail "expected the executable to run" missing
		${removed}

		# Remove the upstream crate's record, and require the build to succeed and to name the crate.
		rm "$upstream"
		cp ${main("answer", "unrecorded")} src/main.rs
		build unrecorded || fail "expected the build to succeed without the record" unrecorded
		grep -q "no record of the sources of upstream" "${tg.output}/unrecorded" || fail "expected a message that names the crate without a record" unrecorded
	`
		.env(self(), { HOST_CARGO: script })
		.then(tg.Directory.expect);
}

/** The workspace of three crates in which only the executable `top` reads variables, with the given statement as the body of its `main`. The source of `leaf` names the test, so that no other test that runs at the same time compiles the same crates, because rustc writes the path of its sandbox into a library's metadata, and two compilations of one command that both miss the cache produce different libraries. */
async function trackedSource(test: string, statement: string) {
	const fixture = await tests
		.get("indirect-workspace-dependency")
		.then(tg.Directory.expect);
	const leaf = await fixture.get("leaf/src/lib.rs").then(tg.File.expect);
	return await tg.directory(fixture, {
		"leaf/src/lib.rs": tg.file(`${await leaf.text}// ${test}\n`),
		"top/src/main.rs": tg.file(`fn main() {\n\t${statement}\n}\n`),
	});
}

/** Build a source twice in a sandbox through the proxy with `TRACKED_VARIABLE` tracked, each time with the given variables, and return each build's output, which holds Cargo's stderr. */
async function trackedBuilds(
	source: tg.Directory,
	first: Record<string, string>,
	second: Record<string, string>,
) {
	const build = (env: Record<string, string>) =>
		cargo.build({
			captureStderr: true,
			env,
			proxy: true,
			source,
			trackedEnv: ["TRACKED_VARIABLE"],
		});
	return [await build(first), await build(second)] as const;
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

type HostBuildsArg = {
	/** The variables of the caller's environment in both builds, whose names the shell need not be able to assign. */
	caller?: Record<string, string>;

	/** The variables that the host build sets. */
	env?: std.env.Arg;

	/** The executable to run after each build. */
	executable: string;

	/** The variable assignments of the first build. */
	first: string | tg.Template;

	/** The variable assignments of the second build, which runs in a new target directory. */
	second: string | tg.Template;

	/** The variables that the second build sets in place of `env`. */
	secondEnv?: std.env.Arg;

	/** The source to build. */
	source: tg.Directory;

	/** The names of the variables that the builds track. */
	trackedEnv?: Array<string>;
};

/** Build a source twice with the command that `cargo.run` creates, on a host that a sandbox stands for, each time with the given variable assignments, the second time in a new target directory. Write each build's Cargo stderr and the output of its executable to a directory named for the build. Each crate compiles through the proxy. */
async function hostBuilds(arg: HostBuildsArg) {
	const {
		caller,
		env,
		executable,
		first,
		second,
		secondEnv,
		source,
		trackedEnv,
	} = arg;
	const script = async (env: std.env.Arg | undefined) => {
		const command = await cargo.run({
			...std.args.optional("env", env),
			passthrough: false,
			source,
			...std.args.optional("trackedEnv", trackedEnv),
		});
		return tg.Template.expect((await command.args)[1]?.value);
	};
	const scripts = {
		HOST_CARGO: await script(env),
		HOST_CARGO_SECOND: await script(secondEnv ?? env),
	};
	return await std.build`
		cp -R ${source} work
		chmod -R u+w work
		cd work
		export HOME="$PWD"

		build() {
			log="${tg.output}/$1"
			mkdir -p "$log"
			if ! bash -c "$HOST_CARGO" -- build --offline -v 2> "$log/cargo-stderr.log"; then
				cat "$log/cargo-stderr.log" >&2
				exit 1
			fi
			"\${CARGO_TARGET_DIR:-target}/debug/${executable}" > "$log/stdout"
		}

		${first} build first
		${second} CARGO_TARGET_DIR="$PWD/target/new" HOST_CARGO="$HOST_CARGO_SECOND" build second
	`
		.env(self(), scripts, caller ?? {})
		.then(tg.Directory.expect);
}

/** Assert whether each named crate's compilation in a build's statistics is a cache hit. */
async function assertCached(
	result: tg.Directory,
	expectations: Record<string, boolean>,
) {
	const stats = crateStats((await parseStats(result)) ?? []);
	for (const [name, cached] of Object.entries(expectations)) {
		const status = getCrateStatus(stats, name);
		tg.assert(
			status?.cached === cached,
			`expected ${name} to report cached=${cached}, got cached=${status?.cached}`,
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
		.env(self())
		.then(tg.File.expect);
	const versionText = await version.text;
	tg.assert(
		versionText.trim().includes(VERSION),
		`unexpected version output: ${versionText}`,
	);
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
		pre: "set -x",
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

/** Legacy fixture: passthrough mode + proxy. Old wrapper emitted "passthrough mode" /
 *  "spawned process" trace lines; new wrapper does not, so the trace-text
 *  assertions are dropped and only the binary output is checked. */
export async function testPassthrough() {
	const source = await tests.get("hello-workspace").then(tg.Directory.expect);
	const result = await cargo.build({
		source,
		proxy: true,
		env: { TGRUSTC_PASSTHROUGH_PROJECT_DIR: tg`${source}` },
	});

	const out = await $`${result}/bin/cli | tee ${tg.output}`.then(
		tg.File.expect,
	);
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
		buildArgs: [{ useCargoVendor: true, pre }],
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
		pre: `export NODE_PATH="$TGRUSTC_SOURCE_DIR/node_modules" && export PATH="$PATH:$NODE_PATH/.bin"`,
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

/** Stable: in a passthrough project that links without Tangram wrappers, the build scripts of vendored dependencies are still compiled through the proxy and run in the runner's sandbox. */
export async function testStableLinkerPassthrough() {
	const result = await cargo.build({
		source: tests.get("hello-proc-macro-deps").then(tg.Directory.expect),
		captureStderr: true,
		channel: "stable",
		env: { TANGRAM_LINKER_PASSTHROUGH: "1" },
		pre: tg`export TGRUSTC_PASSTHROUGH_PROJECT_DIR="$TGRUSTC_SOURCE_DIR"`,
		proxy: true,
	});
	console.log("testStableLinkerPassthrough result", result.id);
	const runnerStats = await parseStats(result, "runner_complete");
	tg.assert(
		runnerStats?.some((s) => s.crate_name === "proc-macro2"),
		"expected the proc-macro2 build script to run through the runner",
	);

	await result.get("bin/app").then(tg.File.expect);
	return result;
}

/** Stable: a proxied build sets no `RUSTC_BOOTSTRAP` in Cargo's environment, so a stable Cargo would reject any unstable option that the build passed. The fixture asserts this while it builds. The crate compiles directly and its build script runs directly, because both belong to the passthrough project, so both see Cargo's own environment. */
export async function testStableBootstrapEnv() {
	const result = await cargo.build({
		source: tests.get("stable-bootstrap-env").then(tg.Directory.expect),
		channel: "stable",
		pre: tg`export TGRUSTC_PASSTHROUGH_PROJECT_DIR="$TGRUSTC_SOURCE_DIR"`,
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
	await Promise.all([
		testProbe(),
		testLinkerSelection(),
		testHostCallerVariable(),
		testHostCallerRequiredVariable(),
		testHostCallerArgumentFile(),
		testHostCallerLibraryPath(),
		testHostCargoVariables(),
		testTrackedVariable(),
		testTrackedRequiredVariable(),
		testUntrackedVariable(),
		testTrackedBuildScriptVariable(),
		testHostTrackedVariable(),
		testDependencySources(),
		testWorkspace(),
		testCodegen(),
		testCodegenEnv(),
		testProcMacroDeps(),
		testWorkspaceMode2(),
		testHello(),
		testProcMacro(),
		testProcMacroWithDeps(),
		testProcMacroCross(),
		testProxyCrossterm(),
		testExternalTsImport(),
		testPassthrough(),
		testXzNative(),
		testVendoredTransitiveDeps(),
		testAliasedExtern(),
		testPubUseReexport(),
		testVendoredPubUse(),
		testIndirectWorkspaceDependency(),
		testCcRs(),
		testProxyCompiles(),
		testPkgconfig(),
		testOpenSSL(),
		testBindgen(),
		testBuildScriptEnvDep(),
		testBuildScriptFileDep(),
		testWorkspaceBuildScript(),
		testIncludeOutsideCrate(),
		testRunnerRelativeOutDir(),
		testRunnerBuildScript(),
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
		testMultiVersionCacheHit(),
		testCacheHitWithDepVars(),
		testCacheHitWithPreScript(),
		testSysLinkCache(),
		testRootBuildScriptCacheHit(),
	]);
	return true;
}
