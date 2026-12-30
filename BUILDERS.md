# Building packages and using their tools

A package’s default export returns a directory containing its product. The same function is available as `self` so the package can call it from its tests and other exports. Use a default import for a dependency or call `self` on a namespace import.

Builders also export `build` to turn source into a product. For example, `rust.self()` supplies the Rust toolchain, `rust.build` is an alias for `rust.cargo.build`, and `rust.rustc.build` compiles a crate directly. The default export of `autobuild` requires source and selects a builder for it.

## Developing a project

Export a `shell` when developers need tools to work on the project interactively. Supply each build step with just the tools it uses so that changing a development tool leaves unrelated builds cached. In `std`, the default and `self` are aliases for `std.sdk`, and `std.shell` is an alias for `std.env`.

A Rust project beside a checkout named `packages` can use this `build.tg.ts`.

```ts
import * as rust from "rust" with { source: "../packages/packages/rust" };
import * as std from "std" with { source: "../packages/packages/std" };
import source from "." with { type: "directory" };

const options = { channel: "stable" };

export const shell = (...args: tg.Args<rust.ToolchainArg>) =>
    std.shell(std.sdk(), rust.self(options, ...args));

export const self = (...args: tg.Args<rust.cargo.Arg>) =>
    rust.build({ ...options, source }, ...args);
export default self;

export const local = (...args: tg.Args<rust.cargo.Arg>) =>
    self({ source: ".", targetDir: true, profile: "dev" }, ...args);
```

```sh
tg run --build ./build.tg.ts#shell -- cargo test
tg build ./build.tg.ts
tg run ./build.tg.ts#local
```

The first command runs Cargo on the host in the development environment. The other two return a `tg.Directory` with the selected executables in `bin` and exported static and dynamic libraries in `lib`. For a live source, invoke the entry with `tg run` from the workspace root. An inner command cannot escape an outer sandbox.

The toolchain’s `host` runs the compiler and `target` runs the result. At a package boundary these are `build` and `host`.

## Selecting an executable

A package can name an executable in its metadata without changing the output directory. The Rust package sets `run: "cargo"` in `metadata` to identify `bin/cargo`.

For a relative symlink in the output, pass a basename to a builder. For example, `rust.build({ source, run: "myExec" })` creates `bin/run` pointing to `myExec` in the same directory. The builder checks that the target is executable and preserves an existing `bin/run` by rejecting a conflicting request. Omitting `run` leaves the directory unchanged.

## Configuring a program at runtime

Pass `config` to the program's default export or `self`. Programs that read a single file accept `tg.File.Arg`, such as a string or an imported file. Programs that read a directory accept `tg.Directory.Arg`, such as a map of filenames to contents or an imported directory.

```ts
import git from "git" with { source: "../packages/packages/git.tg.ts" };
import * as std from "std" with { source: "../packages/packages/std" };
import zsh from "zsh" with { source: "../packages/packages/zsh.tg.ts" };
import config from "./gitconfig" with { type: "file" };

export function env() {
    return std.env(
        git({ config }),
        zsh({ config: { ".zshenv": "export EDITOR=hx\n", ".zshrc": "alias ll='ls -l'\n" } }),
    );
}
```

Omit `config` to keep the program's usual behavior. To clear a config set by an earlier argument, use `git({ config }, { config: tg.Mutation.unset() })`. The package attaches the file or directory to the finished executable, so editing the config reuses the build. For toolchains, pass `config` to the toolchain itself, such as `rust({ config })` for Cargo. Python and Ruby skip runtime configuration in bootstrap mode.

The configuration becomes part of a read-only artifact. Keep credentials and other private state out of it. The wrapper leaves `HOME` alone. The program may still read or write its usual state there.

| Program | Configuration directory | Example entries |
| --- | --- | --- |
| eza | `EZA_CONFIG_DIR` | `theme.yml` |
| GitHub CLI | `GH_CONFIG_DIR` | `config.yml` |
| HTTPie | `HTTPIE_CONFIG_DIR` | `config.json` |
| Poetry | `POETRY_CONFIG_DIR` | `config.toml` |
| Sphinx | `sphinx-build -c` | `conf.py`, `_templates/` |
| xh | `XH_CONFIG_DIR` | `config.json` |
| Zsh | `ZDOTDIR` | `.zshenv`, `.zprofile`, `.zshrc` |

| Programs | Configuration file |
| --- | --- |
| Bash, Dash, Fish, Nushell | Interactive Bash rc file, Dash `ENV`, Fish initialization script, Nushell `config.nu` |
| Helix, Vim, Starship | Helix `config.toml`, Vim `vimrc`, Starship `starship.toml` |
| Git, Delta | Global Git config, Git config with a `[delta]` section |
| Bat, Bottom, fd, fzf, Less, ripgrep, Tealdeer | Bat options, Bottom TOML, fd ignore patterns, fzf options, Less key source, ripgrep options, Tealdeer TOML |
| curl, Wget | curl options, `wgetrc` |
| Bun, Go, Node.js, Rust, cargo-nextest | `bunfig.toml`, Go environment file, Node.js JSON, Cargo TOML, nextest user TOML |
| Lua, Python, Ruby | Lua startup script, interactive Python startup script, IRB startup script |
| docformatter, ESLint, isort, uv | `pyproject.toml`, `eslint.config.mjs`, `.isort.cfg`, `uv.toml` for uv and uvx |
| APT, Autoconf, pacman, RPM | `apt.conf` for `apt-ftparchive`, `autom4te.cfg`, `pacman.conf`, `rpmrc` |
| GnuPG, OpenSSL | `gpg.conf` for `gpg`, `openssl.cnf` for the command-line tools |
| FoundationDB, NATS CLI, NATS Server, PostgreSQL, ScyllaDB, SQLite | `foundationdb.conf` for `fdbmonitor`, NATS context JSON, server config, `postgresql.conf` for `postgres`, Scylla YAML, startup SQL for `sqlite3` |

## Caching Autoconf checks

`std.autotools.build` passes `--config-cache` when the default `configure` script advertises the option. Recursive configure scripts can then reuse checks through `config.cache` in the build directory. Each build starts with its own cache because dependencies and compiler flags can change the answers.

If you replace `phases.configure.command` with another Autoconf script, include `--config-cache` in its `args`, as [ICU](packages/icu.tg.ts) does. To disable caching for the default command, pass `--cache-file=/dev/null` in `phases.configure.args`.

## Configuring Cargo

Set `channel` to `"stable"` (the package’s pinned release), `"beta"`, `"nightly"`, or a dated channel such as `"nightly-2026-10-12"`. An explicit channel takes precedence over `rust-toolchain.toml`. Cargo uses the pinned stable release when the file is absent or names a numeric version such as `1.95.0`. Passing that numeric version directly as a channel raises an error. Bootstrap leaves toolchain selection to the caller.

Linux builds default to GCC. Pass `sdk: { toolchain: "llvm" }` to `rust.self`, `rust.build`, or `rust.rustc.build` to link with Clang. For GNU/Linux, Rust needs `libgcc_s.so.1` to unwind panics. The native LLVM setup takes that library from the GNU SDK used to install Rust. Cross builds use the target SDK’s runtime and keep the native driver for build scripts and procedural macros.

Fully proxied builds default to 256 Cargo jobs on the host and in a sandbox so Tangram can schedule compilation. Workspace passthrough and builds without the proxy keep Cargo's default. Use `parallelJobs` for a build, `CARGO_BUILD_JOBS` in the environment, or Cargo's `--jobs` on the command line.

Sandboxed Cargo builds request a 1 GiB minimum and a 4 GiB maximum by default. Building the compiler proxy itself or Nushell reserves the full 4 GiB. Use `memory` to override the Cargo sandbox's bounds and `proxyMemory` to set bounds for each proxied compiler and build script. Both accept byte counts for a maximum, `{ min, max }` with either bound optional, or `null` for the runner's defaults.

Cargo keeps its minimum while waiting for child processes. Leave enough capacity for at least one child when setting `proxyMemory`. The proxy requests no additional minimum by default. For example, `cargo.build({ source, proxyMemory: { min: 256 * 1024 ** 2 } })` reserves 256 MiB for each proxied process.

Offline builds use `--frozen`. A host build can fetch missing dependencies while preserving the existing lockfile with `cargo.build({ source: ".", network: true, locked: true })`. With network access and no `locked` option, Cargo can update the lockfile. Bootstrap leaves these choices to the caller.

By default the Cargo wrapper proxies the workspace and dependencies. With `TGRUSTC_PASSTHROUGH=1` it leaves workspace crates and build scripts local for incremental development. Use `passthrough: true` or `false` to override the variable for one packaged build. Older Cargo layouts can fall back to local compilation. Use `proxy: false` to disable the compiler proxy. The selected linker still controls executable wrapping. Use `unwrapped` for an explicit native export. A host build with `unwrapped` cannot request passthrough.

## Choosing a Cargo target directory

| Source | `targetDir` | Where the build runs and who retains the target |
| --- | --- | --- |
| `tg.Directory` snapshot | omitted or `false` | Tangram uses a private target in a sandbox. Pass `sandbox: false` to use a private target on the host. |
| Live path, such as `"."` | omitted or `false` | Runs on the host with a private target. |
| Live path | `true` | Cargo uses its host target, respecting `CARGO_TARGET_DIR`, Cargo configuration and the workspace default. |
| Snapshot | `true` | Cargo must resolve its target to a writable host directory outside the snapshot. Otherwise supply a path. |
| Either | relative path | Reuse that directory relative to the live source or, for a snapshot, the caller's working directory. |
| Either | absolute path | Reuse that directory on the host. |

A live path or a persistent target implies `sandbox: false`. Asking for `sandbox: true` in either case fails before compilation. The output directory is separate from the target in every case. Cargo reports fresh artifacts too, so packaging a shared target excludes unrelated files from previous builds.

For incremental reuse, match the compiler, linker configuration, profile, features and flags. Switching between host and managed Cargo can change `CARGO_TARGET_<TRIPLE>_LINKER`, which can make Cargo rebuild even unchanged libraries. To disable the proxy while keeping the managed toolchain, pass `proxy: false` to `cargo.build` or run `RUSTC_WRAPPER= cargo build` in a managed shell. If you regularly switch between different linkers, give each configuration its own target directory.

```ts
const cargo = rust.cargo;

// Run in a host entry and reuse the target from plain Cargo.
cargo.build({ source: ".", targetDir: true, profile: "dev", passthrough: true });
cargo.build({ source: ".", targetDir: "target/integration" });
cargo.build({ source, targetDir: "/work/cache/target", bootstrap: true });

// Keep and refresh a private target snapshot.
const first = await cargo.build({ source, keepTargetDir: true });
const warmTargetDir = await first.get("target").then(tg.Directory.expect);
await cargo.build({ source, warmTargetDir, keepTargetDir: true });
```

Use `warmTargetDir` alone to consume a snapshot without retaining a new one. The two snapshot options and `buildInTree` require a private target.

Cargo checks its fingerprints when it reuses a shared target or a restored snapshot. It tracks variables read by `env!` and `option_env!`. A build script that reads a variable at runtime should print `cargo::rerun-if-env-changed=NAME`. Changing the preparation script discards the saved target. Use a fresh target when you change inputs that Cargo cannot track.

The Rust proxy passes ordinary environment variables to compilers and build scripts on the first invocation. With an empty target, changing even an unused variable can prevent Tangram from reusing a cached command.

**Keep plaintext credentials out of the environment of a proxied build.** Tangram can store ordinary variables as command inputs, including variables inherited from a host shell. Use a controlled build environment and pass sensitive values as Tangram secrets so the command stores references to them.

## Supplying tools and dependencies

`bootstrap: true` skips implicit tool and library environments. Source preparation and installation still run. It grants no host access or network access. For a snapshot with a private target, the choices are independent.

| `bootstrap` | `sandbox` | Tools available to the build script |
| --- | --- | --- |
| omitted or `false` | omitted or `true` | Managed tools and caller additions inside the sandbox. |
| omitted or `false` | `false` | Managed tools and caller additions on the host. |
| `true` | omitted or `true` | Only explicit inputs and tools visible in the sandbox. Missing tools cause a failure. |
| `true` | `false` | Host tools and caller additions. |

```ts
cargo.build({ source, bootstrap: true, sandbox: false });
cargo.build({ source, bootstrap: true, env: std.env(std.sdk(), rust.self(options)) });
```

The first build uses host Cargo. The second uses a caller-supplied proxied environment in the sandbox. Supplying this environment retains its linker behavior. A plain host compiler normally produces native output.

Enabled dependencies default to managed builds, or to `"host"` discovery under bootstrap. Discovery searches the available environment. It adds no artifact and never falls back to a Tangram build. Upstream build scripts can have their own fallbacks. A dependency directory supplies an artifact directly. Pass `true` or an options object to request a build and propagate bootstrap. Use `false` to disable an optional dependency. Use `subtreeEnv` for tools needed by children.

```ts
const host = { bootstrap: true, sandbox: false };
ripgrep.self(host);
ripgrep.self({ ...host, env: pcre2Directory });
ripgrep.self({ ...host, dependencies: { pcre2: true } });
ripgrep.self({ dependencies: { pcre2: "host" }, env: pcre2Directory });
```

Autotools, CMake, Meson, Go, Node, Python, uv and Ruby follow the same tool selection rule. For plain scripts, an explicit interpreter artifact can be bound into the output. Host launchers need the interpreter on `PATH` at runtime. `autobuild.build({ source, ...options })` delegates to the detected builder. `autobuild.shell({ source })` is the interactive entry.

For custom work, use `phases` hooks on builders that expose them, for example `phases: { prepare: { post: "export MY_FLAG=1" } }`. Cargo uses `std.phases` for preparation, compilation and installation. Tangram's server-free release path imports the same portable build script from the sibling packages checkout and runs it with host Bun and shell tools. It stages files on disk. `cargo.build` itself always needs the Tangram store.
