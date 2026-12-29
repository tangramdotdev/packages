/** Cargo selects the default features unless the caller disables them. */
export type Features = {
	allFeatures?: boolean;
	disableDefaultFeatures?: boolean;
	features?: string[];
};

/** The portable part of a Cargo build, shared with server-free release scripts. */
export type Options = Features & {
	/** Save Cargo's diagnostics in the output directory. */
	captureStderr?: boolean;
	/** Require the existing lockfile even when Cargo can fetch dependencies. Offline builds are always frozen. */
	locked?: boolean;
	/** Allow Cargo to access the network. Sandboxed builds also require a checksum. */
	network?: boolean;
	/** Select workspace packages by name. Cargo selects the default members when omitted. */
	packages?: string[];
	/** Select the Cargo profile. The default is release. */
	profile?: string;
	/**
	 * Select "test" to run `cargo test`. Sandboxed proxy builds on Linux cache the results of unit and integration test binaries by crate, arguments and environment. Rustdoc runs documentation tests directly.
	 * Use `--retry` to rerun failures, `passthrough: true` for tests that write to their crate or read the rest of the workspace, and `sandbox: false` for tests that depend on outside state.
	 */
	subcommand?: "build" | "test";
	target?: string;
	/** Use a private target by default, Cargo's target with true, or a persistent path. */
	targetDir?: boolean | string;
	/** Pass these arguments to the test binaries after Cargo's argument separator. */
	testArgs?: string[];
	/** Include Cargo's timing report in the output. */
	timings?: boolean;
	vendorConfig?: boolean;
};

export function quote(value: string) {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function lockFlag({ locked, network }: Options) {
	if (!network) return "--frozen";
	return locked ? "--locked" : "";
}

// Read a quoted Cargo path and skip the following comma or closing bracket.
const readPath = String.raw`function readPath(    path) {
	if (!match($0, /^"([^"\\]|\\.)*"/)) return ""
	path = substr($0, 2, RLENGTH - 2)
	$0 = substr($0, RLENGTH + 2)
	gsub(/\\"/, "\"", path)
	gsub(/\\\\/, "\\", path)
	return path
}`;

/** Resolve Cargo's configured target for a snapshot or a timing report after entering the workspace. */
export function defaultTarget(options: Options, live: boolean) {
	if (options.targetDir !== true || (live && !options.timings)) return null;
	// Run Cargo outside a pipeline so the bootstrap shell preserves its exit status.
	return `cargo metadata --format-version 1 --no-deps ${lockFlag(options)} > "$work/metadata"
target=$(awk '
	${readPath}
	sub(/^.*"target_directory":/, "") { print readPath() }
' "$work/metadata")
case "$target" in
	""${live ? "" : '|"$TGRUSTC_SOURCE_DIR"|"$TGRUSTC_SOURCE_DIR"/*'}) echo "provide a writable target path or a live workspace" >&2; exit 1 ;;
esac
export CARGO_TARGET_DIR="$target"`;
}

/** Read only Cargo's top-level artifacts. Dependencies and build scripts live below deps and build. */
export function buildScript(options: Options & { sandbox?: boolean }) {
	const { targetDir, profile = "release" } = options;
	const test = options.subcommand === "test";
	const args = ["--profile", profile];
	if (!test) args.push("--message-format=json-render-diagnostics");
	if (options.target) args.push("--target", options.target);
	const lock = lockFlag(options);
	if (lock) args.push(lock);
	if (options.allFeatures) args.push("--all-features");
	if (options.disableDefaultFeatures) args.push("--no-default-features");
	if (options.features?.length)
		args.push("--features", options.features.join(","));
	for (const name of options.packages ?? []) args.push("--package", name);
	if (options.timings) args.push("--timings");

	// Cargo records absolute paths in its fingerprints. Each sandbox has a private temporary directory, so its builds can use the same paths.
	const work = options.sandbox
		? 'work="${TMPDIR:-/tmp}/cargo-build"\nmkdir "$work"'
		: `work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT`;
	const prepare = `mkdir -p "$TANGRAM_OUTPUT/bin"
${work}
${targetDir === true ? "" : typeof targetDir === "string" ? `export CARGO_TARGET_DIR=${quote(targetDir)}` : 'export CARGO_TARGET_DIR="$work/target"'}
${options.network ? "" : "export CARGO_NET_OFFLINE=true"}`;

	const config = options.vendorConfig
		? ' --config "$CARGO_HOME/config.toml"'
		: "";
	const flags = args.map(quote).join(" ");
	const testArgs = options.testArgs?.length
		? ` -- ${options.testArgs.map(quote).join(" ")}`
		: "";
	const command = test
		? `cargo test ${flags}${config}${testArgs}`
		: `cargo build ${flags}${config} > "$work/messages"`;
	const build = options.captureStderr
		? `status=0
${command} 2>"$TANGRAM_OUTPUT/cargo-stderr.log" || status=$?
cat "$TANGRAM_OUTPUT/cargo-stderr.log" >&2
if [ "$status" != 0 ]; then exit "$status"; fi`
		: command;

	const timings = options.timings
		? 'if [ -d "$CARGO_TARGET_DIR/cargo-timings" ]; then cp -R "$CARGO_TARGET_DIR/cargo-timings" "$TANGRAM_OUTPUT/"; fi'
		: "";
	if (test) return { prepare, build, install: timings };

	// Cargo shares the dev and release directories with the test and bench profiles.
	const directory =
		profile === "dev" || profile === "test"
			? "debug"
			: profile === "bench"
				? "release"
				: profile;

	// Cargo reports fresh artifacts too, including those reused from a shared target.
	const install = String.raw`awk -v profile=${quote(directory)} '
	${readPath}
	/"reason":"compiler-artifact"/ && /"crate_types":\[[^]]*"(bin|staticlib|cdylib)"/ {
		sub(/^.*"filenames":\[/, "")
		while ((path = readPath()) != "") {
			n = split(path, parts, "/")
			if (parts[n-1] == profile) print path
		}
	}' "$work/messages" > "$work/outputs"
# Keep the extended attributes recording the dependencies of each output.
case "$(uname -s)" in
	Linux) copy() { cp -L --preserve=mode,timestamps,xattr "$@"; } ;;
	*) copy() { cp -pL "$@"; } ;;
esac
while IFS= read -r file; do
	case "$file" in
		*.a|*.so|*.dylib) mkdir -p "$TANGRAM_OUTPUT/lib"; copy "$file" "$TANGRAM_OUTPUT/lib/" ;;
		*) if [ -x "$file" ]; then copy "$file" "$TANGRAM_OUTPUT/bin/"; fi ;;
	esac
done < "$work/outputs"
${timings}`;
	return { prepare, build, install };
}
