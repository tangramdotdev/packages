#!/usr/bin/env nu

# The packages that are not run unless they are named.
const EXCLUDED = ["demo" "sanity" "webdemo"]

# The packages that have no build of their own, so that the test action does not build their default export.
const BUILD_SKIP = ["autobuild"]

# Run an action on packages. The check, format, and publish actions run one tg command with every package path, and the test action builds each package in turn. Arguments that start with `-` are passed to the tg subcommand, and the other arguments name the packages or package paths to run on, which defaults to every package.
def --wrapped main [
    action: string # One of check, check-provenance, format, publish, or test.
    ...args: string
] {
    cd ($env.FILE_PWD | path dirname)
    if $action == "check-provenance" {
        check_provenance
        return
    }

    let flags = $args | where { $in | str starts-with "-" }
    let names = $args | where { not ($in | str starts-with "-") }
    let packages = resolve $names
    match $action {
        "check" => {
            if ($names | is-empty) { check_provenance --warn }
            ^tg check ...$flags ...($packages | get path)
        }
        "format" => { ^tg format ...$flags ...($packages | get path) }
        "publish" => { publish $packages $flags }
        "test" => { run_each $packages { |package| test $package $flags } }
        _ => { error make { msg: $"unknown action ($action)." } }
    }
}

# Flag constructors that can turn an ID into a handle without its command or outcome.
def check_provenance [--warn] {
    let pattern = 'with_id(_and_ancestors?)?|withId(AndAncestors?)?'
    let result = do { ^git grep --untracked --no-color -nwoE $pattern -- '*.rs' '*.ts' } | complete
    # Git returns 1 for an empty search.
    if $result.exit_code == 1 { return }
    if $result.exit_code != 0 {
        error make { msg: $"artifact provenance search failed: ($result.stderr)" }
    }

    let count = $result.stdout | lines | length
    if $warn {
        print --stderr $"warning: ($count) ID constructor references need review. Run tg run .#checkProvenance for locations."
        return
    }
    print --stderr --no-newline $result.stdout
    print --stderr $"Found ($count) ID constructor references. Use handles from command inputs or process outcomes."
    exit 1
}

# Publish the packages, with every tagged dependency, in one publish that replaces conflicting tags unless `--force` is already passed.
def publish [packages: list<record>, flags: list<string>] {
    let force = if ("--force" in $flags or "-f" in $flags) { [] } else { ["--force"] }
    ^tg publish ...$force ...$flags ...($packages | get path)
}

# Build the package's default export and then its test export, and skip the package on a host that it does not support.
def test [package: record, flags: list<string>] {
    # Check the package's platform before the build downloads sources or resolves dependencies.
    let metadata = ^tg -q build --json $"($package.path)#metadata" | from json | get value
    let os = if $nu.os-info.name == "macos" { "darwin" } else { $nu.os-info.name }
    let host = $flags | parse "--host={host}" | get 0?.host? | default $"($nu.os-info.arch)-($os)"
    if $metadata.hostPlatforms? != null and $host not-in $metadata.hostPlatforms {
        print $"skip ($package.name): unsupported host"
        return
    }

    let targets = if $package.name in $BUILD_SKIP { [] } else { [$package.path] }
    for target in [...$targets $"($package.path)#test"] {
        print $"build ($target)"
        let output = do { ^tg build ...$flags $target } | complete
        if $output.exit_code != 0 {
            print --stderr $output.stderr
            error make { msg: $"the build of ($target) failed." }
        }
    }
}

# Run the closure on each package, continue after a failure, and exit with an error that names the failed packages.
def run_each [packages: list<record>, closure: closure] {
    let failed = $packages | each { |package|
        print $"($package.name): ($package.path)"
        let ok = try { do $closure $package; true } catch { |error| print --stderr $error.msg; false }
        if $ok { null } else { $package.name }
    }
    print $"total: ($packages | length), failed: ($failed | length)"
    if ($failed | is-not-empty) {
        print --stderr $"failed: ($failed | str join ' ')"
        exit 1
    }
}

# Resolve the named packages in order, or discover every package that is not excluded, sorted with std first.
def resolve [names: list<string>] {
    if ($names | is-not-empty) {
        return ($names | each { |name| resolve_one $name })
    }
    let packages = ls packages | each { |entry| package $entry.name } | compact | where { $in.name not-in $EXCLUDED } | sort-by name
    [...($packages | where name == "std") ...($packages | where name != "std")]
}

# Resolve a package name, such as ripgrep, or a package path relative to the repository, such as ./packages/ripgrep.tg.ts.
def resolve_one [name: string] {
    let package = if ($name | str contains "/") {
        package ($name | str replace -r '^\./' '' | str trim --right --char "/")
    } else {
        ls packages | each { |entry| package $entry.name } | compact | where name == $name | get 0?
    }
    if $package == null {
        error make { msg: $"there is no package named ($name)." }
    }
    $package
}

# Return the package at the path, where a directory is a package if it has a root module and a file is a package if it is named <package>.tg.<extension>, or null.
def package [path: string] {
    let basename = $path | path basename
    let type = $path | path type
    if $type == "file" and ($basename =~ '^.+\.tg\.[^.]+$') {
        return { name: ($basename | str replace -r '\.tg\.[^.]+$' ''), path: $"./($path)" }
    }
    if $type == "dir" {
        let root = ls $path | where type == file | get name | each { path basename } | where { $in =~ '^tangram\.[^.]+$' and $in != "tangram.lock" }
        if ($root | is-not-empty) {
            return { name: $basename, path: $"./($path)" }
        }
    }
    null
}
