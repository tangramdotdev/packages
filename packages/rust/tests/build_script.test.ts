import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildScript, defaultTarget, type Features, type Options } from "../build_script.tg.ts";

function runApp(cwd: string, output: string, options: Options) {
	const phases = buildScript({ network: true, targetDir: "target", ...options });
	const result = Bun.spawnSync(["sh", "-eu", "-c", Object.values(phases).join("\n") + '\n"$TANGRAM_OUTPUT/bin/app"'], {
		cwd,
		env: { ...process.env, CARGO_NET_OFFLINE: "true", TANGRAM_OUTPUT: join(cwd, output) },
	});
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return result.stdout.toString().trim();
}

test("Cargo forwards the test arguments, output and exit status without installing executables", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cargo-test-"));
	try {
		mkdirSync(join(cwd, "src"));
		writeFileSync(join(cwd, "Cargo.toml"), '[package]\nname="app"\nversion="1.0.0"\nedition="2024"\n');
		writeFileSync(join(cwd, "src/main.rs"), `fn main() {}
#[test] fn pass() { println!("the test ran"); }
#[test] fn fail() { panic!("the test failed"); }`);
		for (const name of ["pass", "fail"]) {
			const phases = buildScript({
				captureStderr: true,
				network: true,
				profile: "test",
				subcommand: "test",
				targetDir: "target",
				testArgs: [name, "--exact", "--nocapture"],
			});
			const output = join(cwd, name);
			const result = Bun.spawnSync(["sh", "-eu", "-c", Object.values(phases).join("\n")], {
				cwd,
				env: { ...process.env, CARGO_NET_OFFLINE: "true", TANGRAM_OUTPUT: output },
			});
			if (name === "pass") {
				expect(result.exitCode).toBe(0);
				expect(result.stdout.toString()).toContain("the test ran");
			} else {
				expect(result.exitCode).toBe(101);
				expect(result.stderr.toString()).toContain("the test failed");
			}
			expect(existsSync(join(output, "bin/app"))).toBe(false);
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("the Cargo wrapper only supplies a target runner for fully proxied sandboxed tests", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cargo-runner-"));
	try {
		const cargo = join(cwd, "cargo");
		const wrapper = join(import.meta.dir, "../cargo.sh");
		const runner = "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER";
		const target = "x86_64-unknown-linux-gnu";
		writeFileSync(cargo, `#!/bin/sh
if [ "$1" = locate-project ]; then exit 1; fi
if [ "$1" = -Z ]; then printf '%s\\n' "$CONFIG"; exit; fi
printf %s "$${runner}"`, { mode: 0o755 });
		const run = (command: string, env = {}, proxy = "/proxy", target = "x86_64-unknown-linux-gnu") => {
			const result = Bun.spawnSync(["bash", "-eu", wrapper, cargo, proxy, "", "", target, command], {
				cwd,
				env: { PATH: process.env.PATH, TGRUSTC_HOST_CARGO: "0", TGRUSTC_SOURCE_DIR: cwd, ...env },
			});
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			return result.stdout.toString();
		};
		expect(run("test")).toBe("/proxy test");
		expect(run("test", { [runner]: "/caller" })).toBe("/caller");
		expect(run("test", { TGRUSTC_HOST_CARGO: "1" })).toBe("");
		expect(run("test", { TGRUSTC_PASSTHROUGH: "1" })).toBe("");
		expect(run("test", { RUSTC_WRAPPER: "/caller" })).toBe("");
		expect(run("test", {}, "")).toBe("");
		expect(run("test", {}, "/proxy", "")).toBe("");
		for (const key of [`target.${target}`, `target.'cfg(unix)'`, `target."cfg(unix)"`]) {
			expect(run("test", { CONFIG: `${key}.linker = "cc"\n${key}.runner = "project"` })).toBe("");
		}
		expect(run("test", { CONFIG: `target.'cfg(unix)'.linker = "cc"\ntarget.wasm32-wasip1.runner = "wasmtime"` })).toBe("/proxy test");
		expect(run("build")).toBe("");
		expect(run("run")).toBe("");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Cargo selects between conditional runners from --config and the proxy", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cargo-conditional-runner-"));
	try {
		mkdirSync(join(cwd, "src"));
		writeFileSync(join(cwd, "Cargo.toml"), '[package]\nname="app"\nversion="1.0.0"\nedition="2024"\n');
		writeFileSync(join(cwd, "src/lib.rs"), '#[test] fn runner() { println!("runner={}", std::env::var("TEST_RUNNER").unwrap()); }');
		const proxy = join(cwd, "proxy");
		writeFileSync(proxy, `#!/bin/sh
if [ "$1" = test ]; then shift; export TEST_RUNNER=proxy; fi
exec "$@"`, { mode: 0o755 });
		const wrapper = join(import.meta.dir, "../cargo.sh");
		const target = Bun.spawnSync(["rustc", "-vV"]).stdout.toString().match(/^host: (.+)$/m)![1]!;
		const runner = (cfg: string) => `target.'cfg(${cfg})'.runner = ["env", "TEST_RUNNER=project"]`;
		for (const [config, expected] of [
			[["--config", runner("unix")], "project"],
			[[`--config=${runner("unix")}`], "project"],
			[["--config", runner('target_os = "windows"')], "proxy"],
		] as const) {
			const result = Bun.spawnSync(["bash", "-eu", wrapper, "cargo", proxy, "", "", target, "test", "--offline", "--tests", ...config, "--", "--nocapture"], {
				cwd,
				env: { ...process.env, CARGO_HOME: join(cwd, "home"), TGRUSTC_HOST_CARGO: "0", TGRUSTC_SOURCE_DIR: cwd },
			});
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			expect(result.stdout.toString()).toContain(`runner=${expected}`);
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Cargo applies the selected features to the packaged executable", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cargo-features-"));
	try {
		mkdirSync(join(cwd, "src"));
		writeFileSync(join(cwd, "Cargo.toml"), `[package]
name = "app"
version = "1.0.0"
edition = "2024"
[features]
default = ["a"]
a = []
b = []
c = []
`);
		writeFileSync(join(cwd, "src/main.rs"), `fn main() {
    println!("{}{}{}", cfg!(feature = "a") as u8, cfg!(feature = "b") as u8, cfg!(feature = "c") as u8);
}`);
		for (const [options, expected] of [
			[{}, "100"],
			[{ features: ["b"] }, "110"],
			[{ allFeatures: true }, "111"],
			[{ disableDefaultFeatures: true }, "000"],
			[{ disableDefaultFeatures: true, features: ["b", "c"] }, "011"],
		] satisfies Array<[Features, string]>) {
			expect(runApp(cwd, expected, { ...options, profile: "dev" })).toBe(expected);
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Cargo packages executables from the built-in and custom profile directories", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cargo-profiles-"));
	try {
		mkdirSync(join(cwd, "src"));
		writeFileSync(join(cwd, "Cargo.toml"), `[package]
name = "app"
version = "1.0.0"
edition = "2024"
[profile.custom]
inherits = "dev"
`);
		writeFileSync(join(cwd, "src/main.rs"), 'fn main() { println!("ok"); }');
		for (const profile of ["dev", "release", "test", "bench", "custom"]) {
			expect(runApp(cwd, profile, { profile })).toBe("ok");
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("a fresh package shares the target without installing unrelated outputs", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cargo's \"workspace\" \\ "));
	const run = (cmd: string[], output = "") => {
		const result = Bun.spawnSync(cmd, {
			cwd,
			env: { ...process.env, CARGO_TARGET_DIR: "target", TANGRAM_OUTPUT: join(cwd, output) },
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	try {
		writeFileSync(join(cwd, "Cargo.toml"), '[workspace]\nmembers = ["app","other"]\nresolver="2"\n');
		for (const name of ["app", "other"]) {
			mkdirSync(join(cwd, name, "src"), { recursive: true });
			writeFileSync(join(cwd, name, "Cargo.toml"), `[package]\nname="${name}"\nversion="1.0.0"\n[lib]\ncrate-type=["staticlib","cdylib","rlib"]\n`);
			writeFileSync(join(cwd, name, "src/main.rs"), 'fn main() { println!("ok"); }');
			writeFileSync(join(cwd, name, "src/lib.rs"), "pub fn f() {}");
		}
		run(["cargo", "build", "--offline"]);
		const options = { packages: ["app"], profile: "dev", targetDir: true, timings: true };
		const { prepare, build, install } = buildScript(options);
		const script = [
			prepare,
			defaultTarget(options, true),
			'test "$CARGO_TARGET_DIR" -ef "$PWD/target"',
			build,
			install,
		].join("\n");
		for (const name of ["first", "second"]) {
			run(["sh", "-eu", "-c", script], name);
			expect(run([join(cwd, name, "bin/app")])).toBe(name === "first" ? "ok" : "edited");
			expect(run(["ls", name + "/bin"])).toBe("app");
			expect(run(["ls", name + "/lib"])).toBe("libapp.a\nlibapp." + (process.platform === "darwin" ? "dylib" : "so"));
			if (name === "first") writeFileSync(join(cwd, "app/src/main.rs"), 'fn main() { println!("edited"); }');
		}
		run(["cargo", "build", "--offline"]);
		expect(run(["target/debug/app"])).toBe("edited");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("metadata preserves the lock policy, diagnostics and exit status under sh", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cargo-metadata-"));
	try {
		for (const [options, expected] of [
			[{}, "--frozen"],
			[{ network: true, locked: true }, "--locked"],
			[{ network: true }, ""],
		] as const) {
			const script = `work=.
cargo() {
	printf '%s\\n' "$*" >&2
	return 73
}
${defaultTarget({ ...options, targetDir: true }, false)}`;
			const result = Bun.spawnSync(["sh", "-eu", "-c", script], { cwd });
			expect(result.exitCode).toBe(73);
			const flags = result.stderr.toString().trim().split(" ");
			expect(flags[0]).toBe("metadata");
			expect(flags.filter((flag) => flag === "--locked" || flag === "--frozen")).toEqual(
				expected ? [expected] : [],
			);
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
