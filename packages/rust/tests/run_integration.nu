#!/usr/bin/env nu

# Check target reuse across Cargo invocations, toolchains and proxy modes.
# Prerequisites: tangram server running, cargo/rustc installed.
#
# Usage:
#   nu run_integration.nu                                               # Test hello-workspace fixture, all modes.
#   nu run_integration.nu /path/to/project                              # Test an external project (no-proxy mode only).
#   nu run_integration.nu --proxy /path/to/project                      # Test with proxy mode for an external project.
#   nu run_integration.nu --bin cli --expected-output "Hello from a workspace!"
#   nu run_integration.nu --release                                     # Test release builds (no incremental compilation).

use std/assert

# ── Assertion helpers ──────────────────────────────────────────────────

def detect_binary [profile: string] {
    let dir = $"target/($profile)"
    if not ($dir | path exists) { return null }
    let files = (ls $dir
        | where type == "file"
        | get name
        | where { |f|
            ($f | path parse).extension == "" and not (($f | path basename) | str starts-with ".")
        })
    if ($files | length) > 0 {
        $files.0 | path basename
    } else {
        null
    }
}

def assert_binary [profile: string, name: string] {
    let path = $"target/($profile)/($name)"
    assert ($path | path exists) $"binary not found: ($path)"
    let result = (^test -x $path | complete)
    assert equal $result.exit_code 0 $"binary is not executable: ($path)"
}

def assert_binary_runs [profile: string, name: string, args: list<string> = []] {
    let path = $"./target/($profile)/($name)"
    let output = (^$path ...$args | complete)
    assert equal $output.exit_code 0 $"binary ($name) ($args) exited with code ($output.exit_code)"
}

def assert_binary_output [profile: string, name: string, expected: string] {
    let path = $"./target/($profile)/($name)"
    let output = (^$path | complete)
    assert equal $output.exit_code 0 $"binary ($name) exited with code ($output.exit_code)"
    assert equal ($output.stdout | str trim) $expected "binary output mismatch"
}

# Cargo's build-dir layout gives each unit its own output directory, `target/<profile>/build/<package>/<hash>/out`.
def unit_outputs [profile: string, pattern: string]: nothing -> list<string> {
    glob $"target/($profile)/build/*/*/out/($pattern)"
}

def assert_target_structure [profile: string] {
    let build_dir = $"target/($profile)/build"
    assert ($build_dir | path exists) $"build directory not found: ($build_dir)"
    let outputs = (unit_outputs $profile "*")
    assert (($outputs | length) > 0) $"no unit outputs found in ($build_dir)"
}

# The proxy records each output that it materializes in a `.tangram-outputs` directory beside the outputs.
def proxy_records [profile: string]: nothing -> list<string> {
    unit_outputs $profile ".tangram-outputs"
}

def assert_no_proxy_records [profile: string] {
    let records = (proxy_records $profile)
    assert equal ($records | length) 0 $"unexpected .tangram-outputs directories found \(proxy was not expected\): ($records)"
}

def assert_proxy_records [profile: string] {
    let records = (proxy_records $profile)
    assert (($records | length) > 0) "no .tangram-outputs directory found in a unit's output directory (expected proxy involvement)"
}

# In tg run mode, the proxy materializes writable copies of its outputs rather than symlinks, so that Cargo can fingerprint and overwrite them on later builds.
def assert_mixed_dep_types [profile: string] {
    let rlibs = (unit_outputs $profile "lib*.rlib")
    if ($rlibs | length) == 0 {
        print "  (no .rlib files in the units' output directories to check)"
        return
    }
    let symlinks = ($rlibs | where { |f| ($f | path type) == "symlink" })
    let regulars = ($rlibs | where { |f| ($f | path type) != "symlink" })
    print $"  units' output directories have ($regulars | length) regular and ($symlinks | length) symlinked .rlib files"
    assert equal ($symlinks | length) 0 $"expected no symlinked .rlib files but found ($symlinks | length)"
    let non_writable = ($regulars | where { |f| (^test -w $f | complete).exit_code != 0 })
    assert equal ($non_writable | length) 0 $"expected all .rlib files to be writable but ($non_writable | length) are not"
}

def check_binary [profile: string, bin?, expected?, args: list<string> = [], --run] {
    if $bin == null { return }
    assert_binary $profile $bin
    if $expected != null {
        assert_binary_output $profile $bin $expected
    }
    if $run {
        assert_binary_runs $profile $bin $args
    }
}

def assert_incremental_dir [profile: string] {
    let inc_dir = $"target/($profile)/incremental"
    assert ($inc_dir | path exists) $"incremental directory not found: ($inc_dir)"
    let count = (ls $inc_dir | length)
    assert ($count > 0) $"incremental directory is empty: ($inc_dir)"
}

# ── Build helpers ──────────────────────────────────────────────────────

def parse_cargo_time [stderr: string]: nothing -> string {
    let finished = ($stderr | lines | where { |l| $l =~ "Finished" })
    if ($finished | length) > 0 {
        let line = ($finished | last)
        let match = ($line | parse --regex 'in (\d+[\d.]*\w+)')
        if ($match | length) > 0 { $match.0.capture0 } else { "?" }
    } else {
        "?"
    }
}

def print_timing [elapsed: duration, stderr: string] {
    let cargo_time = (parse_cargo_time $stderr)
    print $"  elapsed: ($elapsed) \(cargo: ($cargo_time)\)"
}

def run_cargo_build [flags: list<string>]: nothing -> record {
    let start = date now
    let r = (^cargo build ...$flags | complete)
    let elapsed = (date now) - $start
    print_timing $elapsed $r.stderr
    $r
}

def tg_run_build [label: string, flags: list<string>]: nothing -> record {
    let start = date now
    let r = (^tg run . -- (if ($flags | is-empty) { "dev" } else { "release" }) | complete)
    let elapsed = (date now) - $start
    print_timing $elapsed $r.stderr
    if $r.exit_code != 0 {
        print $"  stderr: ($r.stderr)"
    }
    assert equal $r.exit_code 0 $"($label) failed: ($r.stderr)"
    $r
}

def modify_source [file: string, n: int] {
    open $file | $in + $"\n// modified ($n)\n" | save -f $file
}

# Write tangram.ts with a default export that returns the given expression.
def write_tangram_ts [import_line: string, expression: string] {
    [$import_line
        ""
        "export default async (profile: string) => {"
        $"	return ($expression);"
        "};"
    ] | str join "\n" | save -f tangram.ts
}

# Find a .rs source file to modify (first lib.rs or main.rs found).
def find_rs_file []: nothing -> string {
    let candidates = (glob **/*.rs --exclude [target/**]
        | where { |f| ($f | path basename) == "lib.rs" or ($f | path basename) == "main.rs" }
        | sort)
    assert (($candidates | length) > 0) "no .rs source files found"
    # Prefer lib.rs (modifying it triggers downstream recompilation).
    let libs = ($candidates | where { |f| ($f | path basename) == "lib.rs" })
    if ($libs | length) > 0 { $libs.0 } else { $candidates.0 }
}

# Require incremental reuse only when both builds use the same toolchain.
def check_incremental [stderr: string, label: string, full_count: int, --strict] {
    let recompiled = ($stderr | lines | where { |l| $l =~ "Compiling" })
    let count = ($recompiled | length)
    print $"  ($label): recompiled ($count)/($full_count) crates"
    for line in $recompiled {
        print $"    ($line)"
    }
    if $full_count > 1 and $count >= $full_count {
        if $strict {
            assert ($count < $full_count) $"full rebuild detected on ($label): ($count)/($full_count) crates recompiled"
        } else {
            print "  Switching between host and managed Cargo can change the linker and rebuild every crate."
        }
    }
}

# Keep the managed compiler and linker fixed while switching the proxy in both directions.
def check_proxy_reuse [rust_pkg: path, profile: string, flags: list<string>] {
    let passthrough = "TGRUSTC_PASSTHROUGH=1"
    let direct = "RUSTC_WRAPPER="
    let full = "TGRUSTC_PASSTHROUGH=0"
    let modes = [$passthrough $direct $full $direct $passthrough]
    for step in ($modes | enumerate) {
        let greeting = $"Hello from build ($step.index)!"
        $'pub const GREETING: &str = "($greeting)";' | save -f packages/greeting/src/lib.rs

        let r = (^tg -q run --build -x bin/cargo -e $step.item $rust_pkg -- build --frozen --target-dir target/managed --message-format=json-render-diagnostics ...$flags | complete)
        assert equal $r.exit_code 0 $"the build with ($step.item) failed: ($r.stderr)"
        if $step.index == 0 { assert_proxy_records $"managed/($profile)" }

        # Cargo can replay the diagnostics of a fresh dependency, so check the proxy on the edited crate.
        let proxied = ($r.stderr | str contains "proxy_complete crate_name=greeting ")
        assert equal $proxied ($step.item == $full) $"unexpected proxy behavior for the greeting crate with ($step.item)"
        let artifacts = ($r.stdout | lines | each { from json } | where reason == "compiler-artifact")
        let fresh = ($artifacts | where target.name == "bytes" | get fresh)
        assert equal $fresh [($step.index > 0)] $"unexpected reuse of bytes with ($step.item)"
        assert_binary_output $"managed/($profile)" cli $greeting
    }
}

# ── Main ───────────────────────────────────────────────────────────────

def main [
    project?: path       # Path to a Rust project (default: hello-workspace fixture).
    --bin: string        # Binary name for output verification.
    --bin-args: list<string>  # Arguments to pass when verifying binary runs (e.g., ["--help"]).
    --expected-output: string  # Expected stdout from the binary.
    --touch: string      # Source file to modify for recompilation (default: auto-detected).
    --proxy              # Also test proxy mode (always on for hello-workspace).
    --release            # Use release builds instead of debug.
] {
    let rust_pkg = ($env.FILE_PWD | path dirname)
    let is_fixture = ($project == null)
    let source = if $is_fixture { $env.FILE_PWD | path join "hello-workspace" } else { $project }
    let use_proxy = $proxy or $is_fixture
    let profile = if $release { "release" } else { "debug" }
    let cargo_flags = if $release { ["--release"] } else { [] }
    let target_subdir = if $release { "release" } else { "debug" }
    let bin_check_args = $bin_args | default []

    # Copy to a temp directory so we can modify files freely.
    let tmp = (^mktemp -d | str trim)
    let work_dir = ($tmp | path join "ws")
    ^cp -R $source $work_dir
    cd $work_dir

    # Run a dependency-free crate so that a cached dependency cannot supply the store link for a passthrough build.
    if $is_fixture {
        print "=== Run a passthrough executable without cached dependencies ==="
        let manifest = ($rust_pkg | path join tgrustc tests probe Cargo.toml)
        let target = ($tmp | path join passthrough)
        let flags = [--frozen --manifest-path $manifest --target-dir $target ...$cargo_flags]
        let result = (^tg -q run --build -x bin/cargo -e TGRUSTC_PASSTHROUGH=1 $rust_pkg -- run ...$flags | complete)
        assert equal $result.exit_code 0 $"the passthrough executable failed: ($result.stderr)"
        assert equal ($result.stdout | str trim) "hi from tgrustc"
    }

    # Determine which source file to modify.
    let touch_file = if $touch != null {
        $touch
    } else if $is_fixture {
        "packages/greeting/src/lib.rs"
    } else {
        find_rs_file
    }

    # Generate tangram.ts for tg run.
    let import_line = $'import { cargo } from "rust" with { source: "($rust_pkg)" };'

    # ── Mode 1: tg run without proxy ──────────────────────────────────
    print $"=== Mode 1: tg run without proxy [($profile)] ==="
    write_tangram_ts $import_line "cargo.build({ source: \".\", profile, bootstrap: true, targetDir: true })"

    print "  cargo build (full)..."
    let r = (run_cargo_build $cargo_flags)
    assert equal $r.exit_code 0 $"initial cargo build failed: ($r.stderr)"

    # Count total crates compiled in the full build.
    let full_count = ($r.stderr | lines | where { |l| $l =~ "Compiling" } | length)

    # Auto-detect binary if not specified.
    let bin_name = if $bin != null {
        $bin
    } else {
        let detected = (detect_binary $target_subdir)
        if $detected != null {
            print $"  auto-detected binary: ($detected)"
        }
        $detected
    }

    assert_target_structure $target_subdir
    assert_no_proxy_records $target_subdir
    check_binary $target_subdir $bin_name $expected_output

    print "  modifying source..."
    modify_source $touch_file 1

    print "  tg run build (no proxy)..."
    let r = (tg_run_build "tg run (no proxy)" $cargo_flags)
    check_incremental $r.stderr "cargo → tg run" $full_count --strict

    assert_target_structure $target_subdir
    assert_no_proxy_records $target_subdir
    check_binary $target_subdir $bin_name $expected_output

    print "  modifying source..."
    modify_source $touch_file 2

    print "  cargo build (after tg run)..."
    let r = (run_cargo_build $cargo_flags)
    assert equal $r.exit_code 0 $"cargo build failed: ($r.stderr)"
    check_incremental $r.stderr "tg run → cargo" $full_count --strict

    assert_target_structure $target_subdir
    assert_no_proxy_records $target_subdir
    check_binary $target_subdir $bin_name $expected_output

    # ── Mode 2: tg run with proxy + passthrough ──────────────────────
    if $use_proxy {
        print ""
        print $"=== Mode 2: tg run with proxy + passthrough [($profile)] ==="

        # Reuse the existing target directory without recompiling unchanged crates.
        let r = (tg_run_build "tg run (existing target directory)" $cargo_flags)
        assert equal ($r.stderr | lines | where { |l| $l =~ "Compiling" } | length) 0 "unchanged crates were recompiled"

        write_tangram_ts $import_line "cargo.build({ source: \".\", profile, passthrough: true, targetDir: true })"
        # Start fresh so all crates go through the proxy on the first build.
        ^rm -rf target

        print "  tg run build (proxy+passthrough, full from clean)..."
        let r = (tg_run_build "tg run (proxy+passthrough, full)" $cargo_flags)
        let proxy_full_count = ($r.stderr | lines | where { |l| $l =~ "Compiling" } | length)

        assert_target_structure $target_subdir
        assert_proxy_records $target_subdir
        if $is_fixture { assert_mixed_dep_types $target_subdir }
        check_binary $target_subdir $bin_name $expected_output

        print "  modifying source..."
        modify_source $touch_file 3

        print "  tg run build (proxy+passthrough, incremental)..."
        let r = (tg_run_build "tg run (proxy+passthrough, incremental)" $cargo_flags)
        check_incremental $r.stderr "proxy → proxy" $proxy_full_count --strict

        check_binary $target_subdir $bin_name $expected_output

        print "  modifying source..."
        modify_source $touch_file 4

        print "  cargo build (after proxy+passthrough)..."
        let r = (run_cargo_build $cargo_flags)
        assert equal $r.exit_code 0 $"cargo build after proxy failed: ($r.stderr)"
        check_incremental $r.stderr "proxy → cargo" $proxy_full_count

        check_binary $target_subdir $bin_name null $bin_check_args --run
        if not $release { assert_incremental_dir $target_subdir }

        print "  modifying source..."
        modify_source $touch_file 5

        print "  tg run build (proxy+passthrough, switch back)..."
        let r = (tg_run_build "tg run (proxy+passthrough, switch back)" $cargo_flags)
        check_incremental $r.stderr "cargo → proxy" $proxy_full_count

        check_binary $target_subdir $bin_name null $bin_check_args --run
        if not $release { assert_incremental_dir $target_subdir }
    }

    # ── Mode 3: tg run with proxy, passthrough=false ─────────────────
    if $use_proxy {
        print ""
        print $"=== Mode 3: tg run with proxy, passthrough=false [($profile)] ==="

        ^rm -rf target
        write_tangram_ts $import_line "cargo.build({ source: \".\", profile, targetDir: true })"

        print "  tg run build (proxy, no passthrough, full from clean)..."
        let r = (tg_run_build "tg run (proxy, no passthrough, full)" $cargo_flags)
        let nopt_full_count = ($r.stderr | lines | where { |l| $l =~ "Compiling" } | length)

        assert_target_structure $target_subdir
        assert_proxy_records $target_subdir
        if $is_fixture { assert_mixed_dep_types $target_subdir }
        check_binary $target_subdir $bin_name $expected_output

        print "  modifying source..."
        modify_source $touch_file 6

        print "  tg run build (proxy, no passthrough, incremental)..."
        let r = (tg_run_build "tg run (proxy, no passthrough, incremental)" $cargo_flags)
        check_incremental $r.stderr "proxy(nopt) → proxy(nopt)" $nopt_full_count --strict

        check_binary $target_subdir $bin_name

        print "  modifying source..."
        modify_source $touch_file 7

        print "  cargo build (after proxy, no passthrough)..."
        let r = (run_cargo_build $cargo_flags)
        assert equal $r.exit_code 0 $"cargo build after proxy no-passthrough failed: ($r.stderr)"
        check_incremental $r.stderr "proxy(nopt) → cargo" $nopt_full_count

        check_binary $target_subdir $bin_name null $bin_check_args --run

        print "  modifying source..."
        modify_source $touch_file 8

        print "  tg run build (proxy, no passthrough, switch back)..."
        let r = (tg_run_build "tg run (proxy, no passthrough, switch back)" $cargo_flags)
        check_incremental $r.stderr "cargo → proxy(nopt)" $nopt_full_count

        check_binary $target_subdir $bin_name null $bin_check_args --run
    }

    # Verify that Cargo receives a custom target path, including its spaces and quote.
    if $use_proxy {
        let custom_target = ($tmp | path join "custom target's files")
        write_tangram_ts $import_line $"cargo.build\({ source: \".\", profile, targetDir: \"($custom_target)\" }\)"
        tg_run_build "packaged build in a custom target" $cargo_flags | ignore
        assert ($custom_target | path join $target_subdir $bin_name | path exists) "Cargo did not use the custom target directory"
    }

    if $is_fixture {
        print "=== Switching the proxy with the managed toolchain ==="
        check_proxy_reuse $rust_pkg $profile $cargo_flags
    }

    # Cleanup.
    cd /
    ^rm -rf $tmp

    let modes = if $use_proxy { "all modes" } else { "no-proxy only" }
    print $"(ansi green)PASS(ansi reset): tg run integration test [($profile)] - ($modes)"
}
