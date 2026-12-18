import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
