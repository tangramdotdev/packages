# The toolchain binds these paths once. Cargo supplies the remaining arguments.
set -eu
cargo=$1 proxy=$2 direct=$3 cross=$4
shift 4

case "${1:-}" in
	""|-V|--version|version|-h|--help|help|--list|locate-project|metadata) exec "$cargo" "$@" ;;
esac

# Forward just the options Cargo needs for workspace and build directory discovery.
manifest= target= lock= previous=
for arg in "$@"; do
	case "$arg" in
		--) break ;;
		--locked|--frozen) lock=$arg ;;
		--manifest-path=*) manifest=${arg#*=} ;;
		--target-dir=*) target=${arg#*=} ;;
		*)
			case "$previous" in
				--manifest-path) manifest=$arg ;;
				--target-dir) target=$arg ;;
			esac ;;
	esac
	previous=$arg
done

# Keep native build scripts fresh when an unwrapped cross build changes the linker.
if [ -n "$cross" ] && [ "$1" = build ] && [ -z "${CARGO_BUILD_BUILD_DIR:-}" ]; then
	build_dir="$(
		if [ -n "$target" ]; then export CARGO_TARGET_DIR="$target"; fi
		"$cargo" metadata --format-version 1 --no-deps ${lock:+"$lock"} ${manifest:+"--manifest-path=$manifest"} |
			sed -En 's/.*"build_directory":"(([^"\\]|\\.)*)".*/\1/p'
	)"
	if [ -n "$build_dir" ]; then
		set -- --config "build.build-dir=\"$build_dir/unwrapped/$cross\"" "$@"
	fi
fi

# Respect a caller's wrapper. An empty value opts out while keeping the SDK linker.
if [ -z "$proxy" ] || [ -n "${RUSTC_WRAPPER+set}" ]; then
	if [ -z "${RUSTC_WRAPPER:-}" ] && [ -n "$direct" ]; then export RUSTC_WRAPPER="$direct"; fi
	exec "$cargo" "$@"
fi

# Record the host shell once, before Cargo sets any crate-specific variables.
if [ "$TGRUSTC_HOST_CARGO" = 1 ]; then
	if TGRUSTC_CALLER_ENV=$("$proxy" caller-env 2>/dev/null) && [ -n "$TGRUSTC_CALLER_ENV" ]; then
		export TGRUSTC_CALLER_ENV
	else
		unset TGRUSTC_CALLER_ENV
	fi
fi

# A packaged build already knows the source root. Local compilation needs the actual workspace.
if [ -z "${TGRUSTC_SOURCE_DIR:-}" ] || [ "${TGRUSTC_PASSTHROUGH:-0}" = 1 ]; then
	if path=$("$cargo" locate-project --workspace --message-format plain ${manifest:+"--manifest-path=$manifest"} 2>/dev/null); then
		export TGRUSTC_SOURCE_DIR=${path%/*}
	else
		export TGRUSTC_SOURCE_DIR="$PWD"
	fi
fi

if [ "${TGRUSTC_PASSTHROUGH:-0}" = 1 ]; then
	TGRUSTC_SOURCE_DIR=$(cd "$TGRUSTC_SOURCE_DIR" && pwd -P)
	unset TGRUSTC_PROXY_BUILD_SCRIPTS
else
	export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS-256}" CARGO_INCREMENTAL=0
	export TGRUSTC_PROXY_BUILD_SCRIPTS="$proxy"
fi
export RUSTC_WRAPPER="$proxy"
exec "$cargo" "$@"
