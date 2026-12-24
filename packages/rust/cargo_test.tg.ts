import openssl from "openssl" with { source: "../openssl.tg.ts" };
import pkgconf from "pkgconf" with { source: "../pkgconf.tg.ts" };
import * as std from "std" with { source: "../std" };
import { $ } from "std" with { source: "../std" };
import { arg, build } from "./cargo.tg.ts";
import { projectChannel } from "./compiler.tg.ts";
import { rustTriple, tools, type ToolchainArg } from "./tools.tg.ts";
import tests from "./tests" with { type: "directory" };

function developmentEnv(...args: tg.Args<ToolchainArg>) {
	return std.shell(tools(...args));
}

export async function test() {
	await Promise.all([
		testProjectChannel(),
		testTargetSelection(),
		testMemory(),
		testDependencyOverrides(),
		testConfig(),
		testDevelopmentOverrides(),
		testDevelopmentWorkspace(),
		testInTreeOutsideImport(),
		testInTreeSiblingFile(),
		testNestedCargoOffline(),
		testUnwrapped(),
		testUnwrappedProxy(),
		testUnwrappedHost(),
		testHostEnv(),
		testUnwrappedHostTargets(),
		testUnwrappedBuildScript(),
		testUnwrappedCross(),
		testUnwrappedCrossProxy(),
		testStaticLibrary(),
		testUnproxiedWorkspace(),
		testUnproxiedWorkspaceCross(),
		testVendorDependencies(),
		testWarmEnvironment(),
		testWarmSearchPath(),
		testWarmTargetDir(),
		testWarmTargetSymlink(),
	]);
	return true;
}

/** A workspace with two members, and a dependency outside of the workspace. */
function developmentWorkspace() {
	const manifest = (name: string, dependencies = "") =>
		tg.file(
			`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n${dependencies}`,
		);
	return tg.directory({
		"dependency/Cargo.toml": manifest("dependency"),
		"dependency/src/lib.rs": tg.file("pub fn one() -> u32 {\n    1\n}\n"),
		"workspace/Cargo.toml": tg.file(
			'[workspace]\nmembers = ["app", "member"]\nresolver = "2"\n',
		),
		"workspace/app/Cargo.toml": manifest(
			"app",
			'dependency = { path = "../../dependency" }\nmember = { path = "../member" }\n',
		),
		"workspace/app/src/main.rs": tg.file(
			'fn main() {\n    println!("{}", dependency::one() + member::two());\n}\n',
		),
		"workspace/member/Cargo.toml": manifest("member"),
		"workspace/member/src/lib.rs": tg.file("pub fn two() -> u32 {\n    2\n}\n"),
	});
}

/** The development environment compiles every crate through the proxy, Clippy checks the workspace directly, and both succeed wherever Cargo runs. */
export async function testDevelopmentWorkspace() {
	const binary = await std.build`
		cp -R ${developmentWorkspace()} source
		chmod -R u+w source
		ln -s source link
		root="$PWD"
		export CARGO_HOME="$root/cargo-home"
		export CARGO_TARGET_DIR="$root/target"
		check() {
			directory="$1"
			shift
			for subcommand in clippy build; do
				rm -rf "$CARGO_TARGET_DIR"
				(cd "$directory" && cargo "$subcommand" --offline "$@") 2> log || { cat log; exit 1; }
				cat log
				grep -q 'proxy_complete crate_name=dependency' log
				if [ "$subcommand" = build ]; then
					grep -q 'proxy_complete crate_name=member' log
					grep -q 'proxy_complete crate_name=app' log
				else
					test "$(grep -c proxy_complete log)" = 1
				fi
			done
		}
		(cd source/workspace && cargo fmt --all --check)
		check "$root/source/workspace"
		check "$root/source/workspace/app"
		check "$root/link/workspace"
		check "$root/link/workspace/app"
		check "$root" --manifest-path source/workspace/app/Cargo.toml
		check "$root" --manifest-path=link/workspace/Cargo.toml
		test "$("$CARGO_TARGET_DIR/debug/app")" = 3
		cp "$CARGO_TARGET_DIR/debug/app" "${tg.output}"
	`
		.env(developmentEnv())
		.then(tg.File.expect);
	tg.assert(
		await std.wrap.Manifest.tryRead(binary),
		"Cargo did not produce a wrapped executable",
	);
	return binary;
}

/** The caller can replace the linker and turn off the proxy of the development environment, and a bootstrap build retains an explicitly configured toolchain. */
export async function testDevelopmentOverrides() {
	const host = rustTriple(std.triple.host()).toUpperCase().replaceAll("-", "_");
	const linker = `CARGO_TARGET_${host}_LINKER`;
	await std.build`
		cp -R ${developmentWorkspace()} source
		chmod -R u+w source
		root="$PWD"
		export CARGO_HOME="$root/cargo-home"
		cat > linker <<EOF
#!/bin/sh
echo linked >> "$root/linked"
exec cc "\\$@"
EOF
		chmod +x linker
		cd source/workspace
		RUSTC_WRAPPER= ${linker}="$root/linker" cargo build --offline
		test -s "$root/linked"
		test "$(target/debug/app)" = 3
		rm -rf target
		RUSTC_WRAPPER= cargo check --offline 2> log || { cat log; exit 1; }
		cat log
		if grep -q proxy_complete log; then exit 1; fi

		printf '%s\\n' '#!/bin/sh' 'echo called >> "$CARGO_HOME/wrapped"' 'exec "$@"' > "$root/wrapper"
		chmod +x "$root/wrapper"
		RUSTC_WRAPPER="$root/wrapper" cargo check --offline --target-dir other
		test -s "$CARGO_HOME/wrapped"
		echo passed > ${tg.output}
	`.env(developmentEnv());

	const source = await tests.get("hello-world").then(tg.Directory.expect);
	for (const proxy of [false, true]) {
		const output = await build({
			captureStderr: true,
			bootstrap: true,
			env: developmentEnv({ proxy }),
			source,
		});
		const log = await output
			.get("cargo-stderr.log")
			.then(tg.File.expect)
			.then((file) => file.text);
		tg.assert(
			log.includes("proxy_complete") === proxy,
			`expected the build to honor proxy: ${proxy}`,
		);
	}
	return true;
}

export async function testUnwrapped(arg?: { proxy?: boolean }) {
	const fixture = await tests.get("hello-file-dep").then(tg.Directory.expect);
	const config = await fixture.get("data/config.txt").then(tg.File.expect);
	const outputs: Record<string, tg.Directory> = {};
	const proxy = arg?.proxy ?? false;
	for (const key of [
		"RUSTFLAGS",
		"CARGO_ENCODED_RUSTFLAGS",
		"build",
		`target.${rustTriple(std.triple.host())}`,
		"target.'cfg(all())'",
	]) {
		const fromEnv = key === "RUSTFLAGS" || key === "CARGO_ENCODED_RUSTFLAGS";
		const source = await tg.directory(fixture, {
			".cargo/config.toml": tg.file(
				fromEnv
					? '[build]\nrustflags = ["--cfg=ignored_config"]\n'
					: `[${key}]\nrustflags = ["--cfg=unwrapped_test"]\n`,
			),
			"src/main.rs": tg.file`
				#[cfg(not(unwrapped_test))]
				compile_error!("the caller's Rust flags must be preserved");
				fn main() {
					print!("{}", include_str!(concat!(env!("OUT_DIR"), "/config_embedded.txt")));
				}
			`,
		});
		const arg = {
			channel: "stable",
			env: fromEnv ? { [key]: "--cfg=unwrapped_test" } : {},
			proxy,
			source,
			unwrapped: { glibcVersion: "2.39" as const },
		};
		const output = await build(arg);
		outputs[key] = output;
		const executable = await output
			.get("bin/hello-file-dep")
			.then(tg.File.expect);
		tg.assert((await std.wrap.Manifest.read(executable)) === undefined);
		tg.assert(Object.keys(await executable.dependencies).length === 0);
		const stdout = await $`${std.wrap(executable)} > ${tg.output}`.then(
			tg.File.expect,
		);
		tg.assert((await stdout.text) === (await config.text));
	}

	return tg.directory(outputs);
}

export async function testUnwrappedProxy() {
	return testUnwrapped({ proxy: true });
}

/** An unwrapped build reuses Cargo's target directory and makes the caller's variables available to build scripts. */
export async function testUnwrappedHost() {
	const env = developmentEnv({ unwrapped: { glibcVersion: "2.39" } });
	const source = tests.get("unwrapped-host").then(tg.Directory.expect);
	const target = rustTriple(std.triple.host());
	const output = await std.build`
		cp -R ${source} work
		chmod -R u+w work
		cd work
		export HOME="$PWD"
		export CALLER_VARIABLE=original
		export CALLER_REPORTED_VARIABLE=reported

		build() {
			log="${tg.output}/$1"
			if ! cargo build --offline --target ${target} -v > "$log" 2>&1; then
				cat "$log" >&2
				exit 1
			fi
			"\${CARGO_TARGET_DIR:-target/reused directory}/${target}/debug/app" >> "$log"
		}

		run_test() {
			log="${tg.output}/$1"
			if ! cargo test --offline --target ${target} --test program -- --nocapture > "$log" 2>&1; then
				cat "$log" >&2
				exit 1
			fi
		}

		mkdir -p "${tg.output}"
		build initial

		# Require the build script to have read the caller's variable that it reports. Cargo keeps what a build script writes to its stderr in a file beside its output directory.
		if ! find "$PWD/target" -name stderr -exec grep -h 'caller_reported_variable' {} + | grep -qx 'caller_reported_variable=reported'; then
			echo "expected the build script to read the caller's variable that it reports" >&2
			exit 1
		fi

		# An unreported variable is visible to a fresh build script. Changing it alone keeps the existing target fresh.
		CALLER_VARIABLE=changed CARGO_TARGET_DIR="$PWD/target/caller" build caller
		if ! find "$PWD/target/caller" -name stderr -exec grep -h 'caller_variable=' {} + | grep -qx 'caller_variable=changed'; then
			echo "expected the build script to read the variable from the caller" >&2
			exit 1
		fi
		CALLER_VARIABLE=changed build unchanged
		echo resame > shared/same.txt
		build same
		echo relinked > shared/linked.txt
		build linked
		echo reread > shared/read.txt
		build read
		sed -i s/original/edited/ packages/message/src/lib.rs
		build source
		echo reincluded > shared/included.txt
		build included
		sed -i s/generated/regenerated/ packages/codegen/src/lib.rs
		build dependency
		build unchanged-again
		CARGO_TARGET_DIR="$PWD/target/new" build new-target
		run_test test
		sed -i 's/{}, {GENERATED}/{}; {GENERATED}/' packages/app/src/main.rs
		run_test test-edited
	`
		.env(env)
		.then(tg.Directory.expect);

	const log = async (name: string) =>
		await output
			.get(name)
			.then(tg.File.expect)
			.then((file) => file.text);
	for (const [name, message] of [
		["initial", "original, generated read read linked, included"],
		["caller", "original, generated read read linked, included"],
		["same", "original, generated read resame linked, included"],
		["linked", "original, generated read resame relinked, included"],
		["read", "original, generated reread resame relinked, included"],
		["source", "edited, generated reread resame relinked, included"],
		["included", "edited, generated reread resame relinked, reincluded"],
		["dependency", "edited, regenerated reread resame relinked, reincluded"],
		["new-target", "edited, regenerated reread resame relinked, reincluded"],
	] as const) {
		const text = await log(name);
		tg.assert(text.trim().endsWith(message), `unexpected output: ${text}`);
	}
	for (const name of ["unchanged", "unchanged-again"]) {
		const text = await log(name);
		const fresh = text.match(/^ *Fresh /gm)?.length;
		tg.assert(
			fresh === 3 && !/^ *(Compiling|Dirty) /m.test(text),
			`expected every unit to be fresh: ${text}`,
		);
	}
	for (const [name, separator] of [
		["test", ","],
		["test-edited", ";"],
	] as const) {
		const message = `edited${separator} regenerated reread resame relinked, reincluded`;
		const text = await log(name);
		tg.assert(text.includes(message), `unexpected output: ${text}`);
	}

	return output;
}

/** Verify phase state, quoting, environment composition and native output. */
export async function testHostEnv() {
	const literal = "a 'quote' \"$HOME\" $(exit 1)";
	const result = await build({
		source: tests.get("hello-world").then(tg.Directory.expect),
		env: { CARGO_BUILD_JOBS: "1", LITERAL: literal, RUSTFLAGS: "--cfg=caller" },
		parallelJobs: 2,
		verbose: true,
		phases: [
			{ prepare: { post: 'export SAVED="$LITERAL"' } },
			{
				build: {
					pre: 'test "$CARGO_BUILD_JOBS" = 2\ntest "$RUSTFLAGS" = "--cfg=caller -v"',
				},
			},
			{ install: { post: 'printf %s "$SAVED" > "$TANGRAM_OUTPUT/variable"' } },
		],
	});
	tg.assert(
		(await result
			.get("variable")
			.then(tg.File.expect)
			.then((file) => file.text)) === literal,
	);
}

/** Unwrapped host builds for two targets share a target directory. Cargo considers every unit fresh when the target changes back. */
export async function testUnwrappedHostTargets() {
	const host = std.sdk.canonicalTriple(std.triple.host());
	const arch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const crossTarget =
		std.triple.os(host) === "linux"
			? `${arch}-unknown-linux-gnu`
			: `${arch}-apple-darwin`;

	const native = developmentEnv({ unwrapped: true });
	const cross = developmentEnv({ unwrapped: true, target: crossTarget });
	const source = tests.get("unwrapped-host").then(tg.Directory.expect);
	const output = await std.build`
		cp -R ${source} work
		chmod -R u+w work
		cd work
		export HOME="$PWD"

		build() {
			log="${tg.output}/$1"
			case "$1" in
				native*) set -- ${native} cargo build --offline --target ${host} ;;
				*) set -- ${cross} cargo build --offline --target ${crossTarget} ;;
			esac
			if ! "$@" -v > "$log" 2>&1; then
				cat "$log" >&2
				exit 1
			fi
		}

		mkdir -p "${tg.output}"
		build native
		build cross
		build native-again
		build cross-again
		for target in ${rustTriple(host)} ${rustTriple(crossTarget)}; do
			test -x "target/reused directory/$target/debug/app"
		done
	`.then(tg.Directory.expect);
	for (const name of ["native-again", "cross-again"]) {
		const text = await output
			.get(name)
			.then(tg.File.expect)
			.then((file) => file.text);
		const fresh = text.match(/^ *Fresh /gm)?.length;
		tg.assert(
			fresh === 3 && !/^ *(Compiling|Dirty) /m.test(text),
			`expected every unit to be fresh: ${text}`,
		);
	}

	return output;
}

/** Cargo must still find a library outside OUT_DIR after the target moves. */
export async function testWarmSearchPath() {
	const fixture = await tests.get("hello-file-dep").then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"build.rs": tg.file`
			use std::{env, fs, path::PathBuf, process::Command};
			fn main() {
				println!("cargo:rerun-if-changed=build.rs");
				let path = PathBuf::from(env::var_os("CARGO_TARGET_DIR").unwrap()).join("shared libraries");
				fs::create_dir_all(&path).unwrap();
				fs::write(path.join("answer.c"), "int answer(void) { return 42; }").unwrap();
				let status = Command::new("sh").current_dir(&path).args(["-ec", "cc -c answer.c && ar rcs libanswer.a answer.o"]).status().unwrap();
				assert!(status.success());
				println!("cargo:rustc-link-search=native={}", path.display());
				println!("cargo:rustc-link-lib=static=answer");
			}
		`,
		"src/main.rs": tg.file("fn main() {}"),
	});
	// Move the target even on hosts where the sandbox always uses the same temporary directory.
	const options = {
		captureStderr: true,
		env: { CARGO_TERM_VERBOSE: "true" },
		phases: {
			prepare: {
				pre: 'export TMPDIR="${TMPDIR:-/tmp}/$BUILD_ROOT"\nmkdir -p "$TMPDIR"',
			},
		},
		profile: "dev",
		proxy: false,
	};
	const first = await build(options, {
		env: { BUILD_ROOT: "first" },
		keepTargetDir: true,
		source,
	});
	const result = await build(options, {
		env: { BUILD_ROOT: "second" },
		source: tg.directory(source, {
			"src/main.rs": tg.file`
				extern "C" { fn answer() -> i32; }
				fn main() { println!("{}", unsafe { answer() }); }
			`,
		}),
		warmTargetDir: first.get("target").then(tg.Directory.expect),
	});
	const stdout = await $`${result}/bin/hello-file-dep > ${tg.output}`.then(
		tg.File.expect,
	);
	tg.assert((await stdout.text).trim() === "42");
	const log = await result.get("cargo-stderr.log").then(tg.File.expect);
	tg.assert(
		(await log.text).match(/^ *Running \`/gm)?.length === 1,
		"Cargo should relink the crate without running the build script again",
	);
	return true;
}

/** A build script's link to a store directory must still resolve when Cargo recompiles the crate without running the script again. */
export async function testWarmTargetSymlink() {
	await Promise.all([false, true].map((proxy) => warmTargetSymlinkCase(proxy)));
	return true;
}

async function warmTargetSymlinkCase(proxy: boolean) {
	const fixture = await tests.get("hello-file-dep").then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"build.rs": tg.file`
			fn main() {
				println!("cargo:rerun-if-changed=build.rs");
				let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
				let data = std::env::var_os("TEST_DATA").unwrap();
				std::os::unix::fs::symlink(data, out.join("data")).unwrap();
				std::os::unix::fs::symlink("data/config.txt", out.join("config_embedded.txt")).unwrap();
			}
		`,
	});
	const data = await fixture.get("data").then(tg.Directory.expect);
	const arg = {
		captureStderr: true,
		env: { CARGO_TERM_VERBOSE: "true", TEST_DATA: await tg`${data}` },
		profile: "dev",
		proxy,
	};
	const first = await build(arg, { keepTargetDir: true, source });
	const warmTargetDir = await first.get("target").then(tg.Directory.expect);
	const edited = await tg.directory(source, {
		"src/main.rs": tg.file`
			fn main() {
				print!("edited {}", include_str!(concat!(env!("OUT_DIR"), "/config_embedded.txt")));
			}
		`,
	});
	const second = await build(arg, { source: edited, warmTargetDir });
	const output = await $`${second}/bin/hello-file-dep > ${tg.output}`.then(
		tg.File.expect,
	);
	const config = await data.get("config.txt").then(tg.File.expect);
	tg.assert((await output.text) === `edited ${await config.text}`);
	const log = await second.get("cargo-stderr.log").then(tg.File.expect);
	const commands = (await log.text)
		.split("\n")
		.filter((line) => /^ *Running `/.test(line));
	tg.assert(
		commands.length === 1 &&
			commands[0]?.includes("--crate-name hello_file_dep"),
		"Cargo should recompile the crate without running the build script again",
	);
}

/** Cargo rebuilds only the packages whose compiler or build script inputs changed. */
export async function testWarmEnvironment() {
	await Promise.all([false, true].map((proxy) => warmEnvironmentCase(proxy)));
	return true;
}

async function warmEnvironmentCase(proxy: boolean) {
	const fixture = await tests
		.get("indirect-workspace-dependency")
		.then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		".cargo/config.toml": tg.file`
			[env]
			WORKSPACE_CONFIG = { value = "Cargo.toml", relative = true }
		`,
		"top/build.rs": tg.file`
			fn main() {
				// Linux sandboxes can keep the absolute path stable across builds.
				#[cfg(target_os = "linux")]
				println!("cargo::rerun-if-env-changed=WORKSPACE_CONFIG");
				println!("cargo::rerun-if-env-changed=BUILD_VERSION");
				let version = std::env::var("BUILD_VERSION").unwrap_or_default();
				println!("cargo::rustc-env=FROM_SCRIPT={version}");
			}
		`,
		"top/src/main.rs": tg.file`
			fn main() {
				println!("{} {} {}", middle::middle_value(), env!("COMMIT"), env!("FROM_SCRIPT"));
			}
		`,
	});
	const arg = {
		captureStderr: true,
		env: { CARGO_TERM_VERBOSE: "true", COMMIT: "first", BUILD_VERSION: "one" },
		profile: "dev",
		proxy,
		source,
	};
	const first = await build(arg, { keepTargetDir: true });
	const warmTargetDir = await first.get("target").then(tg.Directory.expect);
	const check = async (
		env: Record<string, string>,
		expected: string,
		expectedFresh = ["leaf", "middle"],
	) => {
		const output = await build(arg, { env, warmTargetDir });
		const stdout = await $`${output}/bin/top > ${tg.output}`.then(
			tg.File.expect,
		);
		const text = (await stdout.text).trim();
		tg.assert(text === expected, `expected "${expected}", got "${text}"`);
		const log = await output.get("cargo-stderr.log").then(tg.File.expect);
		const fresh = [...(await log.text).matchAll(/^ *Fresh (\S+) v/gm)]
			.map((match) => match[1])
			.sort();
		tg.assert(
			JSON.stringify(fresh) === JSON.stringify(expectedFresh),
			`expected the fresh crates to be ${JSON.stringify(expectedFresh)} for "${expected}", got ${JSON.stringify(fresh)}`,
		);
	};
	await check({ COMMIT: "second" }, "43 second one");
	await check({ BUILD_VERSION: "two" }, "43 first two");
	await check({ UNUSED: "changed" }, "43 first one", ["leaf", "middle", "top"]);
}

/** Experimental. A build starts from the target directory of an earlier build, with the proxy and without it. */
export async function testWarmTargetDir() {
	await Promise.all([false, true].map((proxy) => warmTargetDirCase(proxy)));
	return true;
}

/** Build a workspace, and build it again from the earlier target directory without a change, after an edit to a library, after an edit to a file that only the library's build script reads, after the edit to the library is undone, to run the tests, and with another environment. Cargo considers every unit fresh when nothing changed, and compiles exactly the units that an edit affects. */
async function warmTargetDirCase(proxy: boolean) {
	// Give the library a build script that reads a file of its package without naming it, so that Cargo runs the build script again when any file of the package changes.
	const fixture = await tests.get("hello-workspace").then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"packages/greeting/build.rs": tg.file`
			fn main() {
				let suffix = std::fs::read_to_string("suffix.txt").unwrap();
				println!("cargo:rustc-env=GREETING_SUFFIX={}", suffix.trim());
			}
		`,
		"packages/greeting/src/lib.rs": tg.file(
			'pub const GREETING: &str = concat!("Hello from a workspace", env!("GREETING_SUFFIX"));\n',
		),
		"packages/greeting/suffix.txt": tg.file("!\n"),
	});
	const editedLibrary = await tg.directory(source, {
		"packages/greeting/src/lib.rs": tg.file(
			'pub const GREETING: &str = concat!("Hello from an edited workspace", env!("GREETING_SUFFIX"));\n',
		),
	});
	const editedSuffix = await tg.directory(source, {
		"packages/greeting/suffix.txt": tg.file("?\n"),
	});
	const arg = {
		captureStderr: true,
		env: { CARGO_TERM_VERBOSE: "true" },
		profile: "dev",
		proxy,
	};

	// Build the workspace and keep its target directory, which holds no data of incremental compilation.
	const first = await build(arg, { keepTargetDir: true, source });
	const target = await first.get("target").then(tg.Directory.expect);
	tg.assert(
		!(await containsDirectory(target, "incremental")),
		"the target directory should not hold the data of incremental compilation",
	);

	// Build the workspace again from the target directory, without a change, after each edit, and after the edit to the library is undone.
	const unchanged = await build(arg, { source, warmTargetDir: target });
	const library = await build(arg, {
		keepTargetDir: true,
		source: editedLibrary,
		warmTargetDir: target,
	});
	const suffix = await build(arg, {
		source: editedSuffix,
		warmTargetDir: target,
	});
	const undone = await build(arg, {
		source,
		warmTargetDir: await library.get("target").then(tg.Directory.expect),
	});

	// Cargo should find every unit fresh when only an unused variable changes.
	const environment = await build(arg, {
		env: { TANGRAM_WARM_TARGET_DIR_TEST: "1" },
		source,
		warmTargetDir: target,
	});

	// Check the output of each build, the units that Cargo compiled, and the compilations that went through the proxy.
	const all = ["bytes", "cli", "greeting"];
	const edited = ["cli", "greeting"];
	const cases: Array<{
		compiled: Array<string>;
		crates: Array<string>;
		message: string | undefined;
		name: string;
		output: tg.Directory;
	}> = [
		{
			compiled: all,
			crates: ["build_script_build", ...all],
			message: "Hello from a workspace!",
			name: "first",
			output: first,
		},
		{
			compiled: [],
			crates: [],
			message: "Hello from a workspace!",
			name: "unchanged",
			output: unchanged,
		},
		{
			compiled: edited,
			crates: edited,
			message: "Hello from an edited workspace!",
			name: "library",
			output: library,
		},
		{
			compiled: edited,
			crates: edited,
			message: "Hello from a workspace?",
			name: "suffix",
			output: suffix,
		},
		{
			compiled: edited,
			crates: edited,
			message: "Hello from a workspace!",
			name: "undone",
			output: undone,
		},
		{
			compiled: [],
			crates: [],
			message: "Hello from a workspace!",
			name: "environment",
			output: environment,
		},
	];
	const earlierLines = new Set<string>();
	for (const { compiled, crates, message, name, output } of cases) {
		const description = `the ${name} build with proxy=${proxy}`;
		if (message !== undefined) {
			const stdout = await $`${output}/bin/cli > ${tg.output}`.then(
				tg.File.expect,
			);
			const text = (await stdout.text).trim();
			tg.assert(text === message, `${description} printed "${text}"`);
		}
		const log = await output
			.get("cargo-stderr.log")
			.then(tg.File.expect)
			.then((file) => file.text);
		const lines = log.split("\n");

		// Check the packages that Cargo compiled and those that it found fresh.
		const packages = (status: string) =>
			[...log.matchAll(new RegExp(`^ *${status} (\\S+) v`, "gm"))]
				.map((match) => match[1])
				.sort();
		const fresh = all.filter((name) => !compiled.includes(name));
		tg.assert(
			JSON.stringify(packages("Compiling")) === JSON.stringify(compiled) &&
				JSON.stringify(packages("Fresh")) === JSON.stringify(fresh),
			`${description} should compile ${compiled} and find ${fresh} fresh: ${log}`,
		);

		// Check the crates that Cargo ran the compiler or the proxy for, which it reports with `Running`.
		const running = lines
			.filter((line) => /^ *Running `/.test(line))
			.flatMap((line) => /--crate-name (\S+)/.exec(line)?.[1] ?? [])
			.sort();
		tg.assert(
			JSON.stringify(running) === JSON.stringify(crates),
			`${description} should run the compiler for ${crates}, but ran it for ${running}: ${log}`,
		);
		if (name === "unchanged") {
			tg.assert(
				!lines.some((line) => /^ *Running `/.test(line)),
				`${description} should run no command: ${log}`,
			);
		}

		// Check the crates that went through the proxy. Cargo replays the stderr of a fresh unit, so a line that an earlier build printed is a replay.
		if (proxy) {
			const proxied = lines
				.filter(
					(line) =>
						line.startsWith("proxy_complete ") && !earlierLines.has(line),
				)
				.flatMap((line) => /crate_name=(\w+)/.exec(line)?.[1] ?? [])
				.sort();
			tg.assert(
				JSON.stringify(proxied) === JSON.stringify(crates),
				`${description} should compile ${crates} through the proxy, but compiled ${proxied}: ${log}`,
			);
		}
		for (const line of lines) {
			earlierLines.add(line);
		}
	}

	// A build that finds every unit fresh installs the executable of the earlier build with its dependencies.
	const executable = async (output: tg.Directory) =>
		(await output.get("bin/cli").then(tg.File.expect)).id;
	tg.assert(
		(await executable(unchanged)) === (await executable(first)),
		"a build that finds every unit fresh should install the same executable",
	);

	return true;
}

/** Whether a directory contains a directory with a name at any depth. */
async function containsDirectory(
	directory: tg.Directory,
	name: string,
): Promise<boolean> {
	for await (const [entryName, artifact] of directory) {
		if (artifact instanceof tg.Directory) {
			if (entryName === name || (await containsDirectory(artifact, name))) {
				return true;
			}
		}
	}
	return false;
}

export async function testUnwrappedBuildScript() {
	// An unwrapped build script spawns the compiler through fork and exec, as the cc crate does, and unwinds a caught panic.
	const source = tg.directory({
		"Cargo.toml": tg.file`
			[package]
			name = "unwrapped-build-script"
			version = "0.1.0"
			edition = "2021"
		`,
		"Cargo.lock": tg.file`
			version = 4

			[[package]]
			name = "unwrapped-build-script"
			version = "0.1.0"
		`,
		"build.rs": tg.file`
			use std::{os::unix::process::CommandExt as _, process::{Command, Stdio}};
			fn main() {
				let mut command = Command::new("cc");
				command.arg("--version").stdout(Stdio::null());
				unsafe { command.pre_exec(|| Ok(())) };
				assert!(command.status().unwrap().success());
				assert!(std::panic::catch_unwind(|| panic!("caught")).is_err());
			}
		`,
		"src/main.rs": tg.file`fn main() {}`,
	});
	await build({ source, unwrapped: { glibcVersion: "2.39" } });
	return true;
}

export async function testUnwrappedCross(arg?: { proxy?: boolean }) {
	// A cross build compiles C for the target in a build script, against the deployment glibc's headers on Linux, and links the build script for the build machine.
	const host = std.sdk.canonicalTriple(std.triple.host());
	const os = std.triple.os(host);
	const arch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const target =
		os === "linux" ? `${arch}-unknown-linux-gnu` : `${arch}-apple-darwin`;
	const output = await build({
		channel: "stable",
		host,
		proxy: arg?.proxy ?? false,
		source: unwrappedCrossSource(),
		target,
		unwrapped: { glibcVersion: "2.35" },
	});
	const executable = await output
		.get("bin/unwrapped-cross")
		.then(tg.File.expect);
	const metadata = await std.file.executableMetadata(executable);
	tg.assert(
		os === "linux"
			? metadata.format === "elf" && metadata.arch === arch
			: metadata.format === "mach-o" && metadata.arches.includes(arch),
	);

	return output;
}

export async function testUnwrappedCrossProxy() {
	return testUnwrappedCross({ proxy: true });
}

export async function testUnwrappedCrossDarwin(arg?: { proxy?: boolean }) {
	// A Linux build machine builds the unwrapped cross fixture for both macOS architectures with the LLVM cross toolchain.
	const host = std.sdk.canonicalTriple(std.triple.host());
	if (std.triple.os(host) !== "linux") {
		return true;
	}
	const outputs: Record<string, tg.Directory> = {};
	for (const arch of ["aarch64", "x86_64"] as const) {
		const target = `${arch}-apple-darwin`;
		const output = await build({
			channel: "stable",
			host,
			proxy: arg?.proxy ?? false,
			source: unwrappedCrossSource(),
			target,
			unwrapped: true,
		});
		const executable = await output
			.get("bin/unwrapped-cross")
			.then(tg.File.expect);
		const metadata = await std.file.executableMetadata(executable);
		tg.assert(
			metadata.format === "mach-o" && metadata.arches.includes(arch),
			`expected a Mach-O executable for ${arch}`,
		);
		outputs[target] = output;
	}

	return tg.directory(outputs);
}

export async function testUnwrappedCrossDarwinProxy() {
	return testUnwrappedCrossDarwin({ proxy: true });
}

/** A crate whose build script compiles C for the target through the `CC_`, `AR_`, and `CFLAGS_` variables for the target. */
function unwrappedCrossSource() {
	return tg.directory({
		".cargo/config.toml": tg.file`[build]
rustflags = ["--cfg=unwrapped_test"]
`,
		"Cargo.toml": tg.file`
			[package]
			name = "unwrapped-cross"
			version = "0.1.0"
			edition = "2021"
		`,
		"Cargo.lock": tg.file`
			version = 4

			[[package]]
			name = "unwrapped-cross"
			version = "0.1.0"
		`,
		"answer.c": tg.file`
			#include <stdlib.h>
			int answer(void) { return (int)strtol("42", NULL, 10); }
		`,
		"build.rs": tg.file`
			use std::{env, process::Command};
			fn main() {
				let target = env::var("TARGET").unwrap().replace('-', "_");
				let out = env::var("OUT_DIR").unwrap();
				let cc = env::var(format!("CC_{target}")).unwrap();
				let ar = env::var(format!("AR_{target}")).unwrap();
				let flags = env::var(format!("CFLAGS_{target}")).unwrap();
				assert!(!env::var("CFLAGS").unwrap_or_default().contains("--sysroot"));
				let script = format!("{cc} {flags} -c answer.c -o {out}/answer.o && {ar} rcs {out}/libanswer.a {out}/answer.o");
				assert!(Command::new("sh").arg("-c").arg(script).status().unwrap().success());
				println!("cargo:rustc-link-search=native={out}");
				println!("cargo:rustc-link-lib=static=answer");
			}
		`,
		"src/main.rs": tg.file`
			#[cfg(not(unwrapped_test))]
			compile_error!("the caller's Rust flags must be preserved");
			unsafe extern "C" {
				fn answer() -> i32;
			}
			fn main() {
				println!("{}", unsafe { answer() });
			}
		`,
	});
}

export async function testNestedCargoOffline() {
	// A build script runs Cargo, as shadow-rs does, and the nested invocation fails promptly without network access instead of retrying the network.
	const source = tg.directory({
		"Cargo.toml": tg.file`
			[package]
			name = "nested-cargo-offline"
			version = "0.1.0"
			edition = "2021"

			[dependencies]
			itoa = "1"
		`,
		"Cargo.lock": tg.file`
			version = 4

			[[package]]
			name = "itoa"
			version = "1.0.14"
			source = "registry+https://github.com/rust-lang/crates.io-index"
			checksum = "d75a2a4b1b190afb6f5425f10f6a8f959d2ea0b9c2b1d79553551850539e4674"

			[[package]]
			name = "nested-cargo-offline"
			version = "0.1.0"
			dependencies = [
			 "itoa",
			]
		`,
		"build.rs": tg.file`
			use std::{process::Command, time::{Duration, Instant}};
			fn main() {
				let start = Instant::now();
				Command::new(std::env::var("CARGO").unwrap()).arg("tree").output().unwrap();
				assert!(start.elapsed() < Duration::from_secs(5), "the nested cargo invocation retried the network");
			}
		`,
		"src/main.rs": tg.file`fn main() {}`,
	});
	await build({ source });
	return true;
}

export async function testStaticLibrary() {
	// A build of a crate with a static library and an executable installs both, and a C program links the library.
	const source = tg.directory({
		"Cargo.toml": tg.file`
			[package]
			name = "static-library"
			version = "0.1.0"
			edition = "2021"

			[lib]
			crate-type = ["staticlib"]
		`,
		"Cargo.lock": tg.file`
			version = 4

			[[package]]
			name = "static-library"
			version = "0.1.0"
		`,
		"src/lib.rs": tg.file`
			#[unsafe(no_mangle)]
			pub extern "C" fn answer() -> i32 {
				42
			}
		`,
		"src/main.rs": tg.file`fn main() {}`,
	});
	const output = await build({ source });
	const library = await output
		.get("lib/libstatic_library.a")
		.then(tg.File.expect);
	const executable = await output.tryGet("bin/static-library");
	tg.assert(
		executable instanceof tg.File,
		"the build should still install the executable",
	);
	const program = tg.file`
		#include <stdio.h>
		int answer(void);
		int main(void) {
			printf("%d", answer());
			return 0;
		}
	`;
	const stdout = await $`
		cc -x c ${program} -x none ${library} -o program
		./program > ${tg.output}
	`
		.env(std.sdk())
		.then(tg.File.expect);
	tg.assert((await stdout.text) === "42");

	// A build without a static library has no library directory.
	const plain = await build({
		source: tg.directory(source, {
			"Cargo.toml": tg.file`
				[package]
				name = "static-library"
				version = "0.1.0"
				edition = "2021"
			`,
		}),
	});
	const libraries = await plain.tryGet("lib");
	tg.assert(
		!(libraries instanceof tg.Directory),
		"a build without a static library should not have a library directory",
	);

	return true;
}

export async function testConfig() {
	const fixture = await tests.get("cargo-config").then(tg.Directory.expect);
	const nested = await tg.directory({
		".cargo": fixture.get(".cargo"),
		project: tg.directory(fixture, {
			".cargo/config.toml": tg.file(`
[env]
TANGRAM_CONFIG_MESSAGE = { value = "message.txt", relative = true }
`),
			"message.txt": tg.file("nested\n"),
		}),
	});
	const sources = [
		{ manifestSubdir: undefined, message: "configured", source: fixture },
		{ manifestSubdir: "project", message: "nested", source: nested },
	];

	// Exercise the project configuration with immutable and copied sources.
	for (const buildInTree of [false, true]) {
		for (const { manifestSubdir, message, source } of sources) {
			const arg = {
				buildInTree,
				env: { TANGRAM_CONFIG_OVERRIDE: "environment" },
				...std.args.optional("manifestSubdir", manifestSubdir),
				profile: "configured",
				source,
			};
			const output = await build(arg);
			const stdout = await $`
				${output}/bin/cargo-config > ${tg.output}
			`.then(tg.File.expect);
			const text = await stdout.text;
			tg.assert(
				text.trim() === `${message} environment 128`,
				`unexpected output: ${text}`,
			);
		}
	}

	return true;
}

/** A proxied build of a copy of the source compiles a source whose root module imports a path outside of the source, which the copy does not hold. */
export async function testInTreeOutsideImport() {
	const fixture = await tests.get("hello-workspace").then(tg.Directory.expect);
	const outside = await tg.file("export default 1;\n");
	const source = await tg.directory(fixture, {
		"tangram.ts": tg.file({
			contents:
				'import value from "../outside.tg.ts";\nexport default value;\n',
			dependencies: { "../outside.tg.ts": outside },
		}),
	});
	const output = await build({ buildInTree: true, proxy: true, source });
	tg.File.assert(await output.get("bin/cli"));

	return true;
}

/** A proxied build of a copy of the source runs a build script that reads a file from outside of its crate. */
export async function testInTreeSiblingFile() {
	const fixture = await tests.get("hello-workspace").then(tg.Directory.expect);
	const source = await tg.directory(fixture, {
		"packages/greeting/build.rs": tg.file`
			fn main() {
				let greeting = std::fs::read_to_string("../../greeting.txt").unwrap();
				println!("cargo:rustc-env=GREETING={}", greeting.trim());
			}
		`,
		"packages/greeting/src/lib.rs": tg.file(
			'pub const GREETING: &str = env!("GREETING");\n',
		),
		"greeting.txt": tg.file("Hello from the workspace root!\n"),
	});
	const output = await build(
		{ buildInTree: true, proxy: true, source },
		{ run: "cli" },
	);
	const stdout = await $`${output}/bin/run > ${tg.output}`.then(tg.File.expect);
	const text = (await stdout.text).trim();
	tg.assert(
		text === "Hello from the workspace root!",
		`unexpected output: ${text}`,
	);

	return true;
}

export async function testUnproxiedWorkspace() {
	const helloWorkspace = await build({
		source: tests.get("hello-workspace").then(tg.Directory.expect),
		captureStderr: true,
		env: {
			TANGRAM_LINKER_TRACING: "tgld=trace",
		},
		phases: { prepare: { post: "set -x" } },
		proxy: false,
		timings: true,
		verbose: true,
	});
	tg.File.assert(await helloWorkspace.get("cargo-stderr.log"));
	tg.Directory.assert(await helloWorkspace.get("cargo-timings"));

	const helloOutput = await $`
		${helloWorkspace}/bin/cli >> ${tg.output}
	`.then(tg.File.expect);
	const helloText = await helloOutput.text;
	tg.assert(helloText.trim() === "Hello from a workspace!");

	const helloOpenssl = build({
		source: tests.get("hello-openssl").then(tg.Directory.expect),
		env: std.env.arg(openssl(), pkgconf(), {
			TANGRAM_LINKER_TRACING: "tgld=trace",
		}),
		proxy: false,
	});

	const openSslOutput = await $`
		${helloOpenssl}/bin/hello-openssl >> ${tg.output}
	`.then(tg.File.expect);
	const openSslText = await openSslOutput.text;
	tg.assert(
		openSslText.trim() === "Hello, from a crate that links against libssl!",
	);
	return true;
}

export async function testUnproxiedWorkspaceCross() {
	// Cross-compile for the other architecture of the host's operating system.
	const host = std.sdk.canonicalTriple(std.triple.host());
	const arch = std.triple.arch(host) === "x86_64" ? "aarch64" : "x86_64";
	const target =
		std.triple.os(host) === "linux"
			? `${arch}-unknown-linux-gnu`
			: `${arch}-apple-darwin`;
	const helloWorkspace = build({
		host,
		target,
		source: tests.get("hello-workspace").then(tg.Directory.expect),
		env: {
			TANGRAM_LINKER_TRACING: "tgld=trace",
		},
		phases: { prepare: { post: "set -x" } },
		proxy: false,
		verbose: true,
	});
	return helloWorkspace;
}

/** Build the same offline package with both vendoring strategies and a conflicting project source. */
export async function testVendorDependencies() {
	const source = await tests.get("cargo-config").then(tg.Directory.expect);
	for (const useCargoVendor of [false, true]) {
		const output = await build({
			profile: "configured",
			source,
			useCargoVendor,
		});
		const stdout = await $`${output}/bin/cargo-config > ${tg.output}`.then(
			tg.File.expect,
		);
		tg.assert((await stdout.text).trim() === "configured config 128");
	}

	return true;
}

/** Honor named channels and use the package's stable compiler for numeric project pins. */
export async function testProjectChannel() {
	for (const channel of [
		"1.90",
		"1.95.0",
		"1.97.1",
		"stable",
		"beta",
		"nightly",
		"nightly-2026-10-12",
	]) {
		const source = await tg.directory({
			"rust-toolchain.toml": tg.file(`[toolchain]\nchannel = "${channel}"\n`),
		});
		const expected = channel.startsWith("1.") ? "stable" : channel;
		tg.assert((await projectChannel(source)) === expected);
	}
	tg.assert((await projectChannel(await tg.directory())) === undefined);
	return true;
}

/** Merge the dependency overrides by name unless the caller replaces or clears the entire map. */
export async function testDependencyOverrides() {
	const source = await tg.directory();
	const base = { source, dependencies: { pcre2: false, openssl: true } };
	const merged = await arg(base, { dependencies: { openssl: "host" } });
	tg.assert(merged.dependencies?.pcre2 === false);
	tg.assert(merged.dependencies.openssl === "host");

	const replaced = await arg(base, {
		dependencies: tg.Mutation.set({ openssl: false }),
	});
	tg.assert(replaced.dependencies?.openssl === false);
	tg.assert(replaced.dependencies.pcre2 === undefined);
	const cleared = await arg(base, { dependencies: tg.Mutation.unset() });
	tg.assert(cleared.dependencies === undefined);
}

/** Reserve memory for sandboxed Cargo independently of its compiler processes. */
export async function testMemory() {
	const source = await tg.directory();
	const options = await arg({ source });
	tg.assert(typeof options.memory === "object" && options.memory !== null);
	tg.assert(options.memory.min === 1024 ** 3);
	tg.assert(options.memory.max === 4 * 1024 ** 3);
	tg.assert(options.proxyMemory === undefined);
	tg.assert((await arg({ source: "." })).memory === undefined);

	const memory = 2 * 1024 ** 3;
	const proxyMemory = { min: 256 * 1024 ** 2 };
	const custom = await arg(options, { memory, proxyMemory });
	tg.assert(custom.memory === memory);
	tg.assert(
		typeof custom.proxyMemory === "object" &&
			custom.proxyMemory?.min === proxyMemory.min,
	);
	const cleared = await arg(custom, { memory: null, proxyMemory: null });
	tg.assert(cleared.memory === null && cleared.proxyMemory === null);
}

/** Validate source and target ownership before installing a toolchain. */
export async function testTargetSelection() {
	const snapshot = await tg.directory();
	for (const bootstrap of [true, false]) {
		for (const source of [snapshot, "."]) {
			for (const targetDir of [false, true, "target/custom"]) {
				const options = { source, targetDir, bootstrap };
				const isolated = source === snapshot && targetDir === false;
				tg.assert((await arg(options)).sandbox === isolated);
				tg.assert((await arg(options, { sandbox: false })).sandbox === false);
				if (!isolated) {
					let rejected = false;
					try {
						await arg(options, { sandbox: true });
					} catch {
						rejected = true;
					}
					tg.assert(rejected);
				}
			}
		}
	}
}
