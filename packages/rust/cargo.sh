# The wrapper binds the executable and the proxy for this toolchain.
set -eu
cargo=$1 proxy=$2 wrapper=$3 direct=$4 defaults=$5 cross=$6
shift 6

# Queries do not need a workspace or a record of the caller's environment.
case "${1:-}" in
	""|-V|--version|version|-h|--help|help|--list|locate-project|metadata) exec "$cargo" "$@" ;;
esac

# Forward Cargo's workspace and target selection to its own discovery commands.
manifest=()
lock=
target=
previous=
for arg in "$@"; do
	case "$arg" in
		--) break ;;
		--locked|--frozen) lock=$arg ;;
		--manifest-path=*) manifest=("$arg") ;;
		--target-dir=*) target=${arg#*=} ;;
		*)
			case "$previous" in
				--manifest-path) manifest=(--manifest-path "$arg") ;;
				--target-dir) target=$arg ;;
			esac ;;
	esac
	previous=$arg
done

# Keep unwrapped cross intermediates separate so changing the linker preserves native build scripts.
if [ "${1:-}" = build ] && [ -n "$cross" ] && [ -z "${CARGO_BUILD_BUILD_DIR:-}" ]; then
	build_dir="$(
		if [ -n "$target" ]; then export CARGO_TARGET_DIR="$target"; fi
		"$cargo" metadata ${lock:+"$lock"} --format-version 1 --no-deps ${manifest[@]+"${manifest[@]}"} |
			sed -En 's/.*"build_directory":"(([^"\\]|\\.)*)".*/\1/p'
	)"
	if [ -n "$build_dir" ]; then
		set -- --config "build.build-dir=\"$build_dir/unwrapped/$cross\"" "$@"
	fi
fi

# An explicit wrapper, including an empty value, takes precedence over the proxy.
if [ -z "$proxy" ] || [ -n "${RUSTC_WRAPPER+set}" ]; then
	if [ -z "${RUSTC_WRAPPER:-}" ] && [ -n "$direct" ]; then export RUSTC_WRAPPER="$direct"; fi
	exec "$cargo" "$@"
fi

if [ "${TGRUSTC_ISOLATED:-0}" != 1 ]; then
	set -f
	if TGRUSTC_CALLER_ENV="$("$proxy" caller-env $defaults ${TGRUSTC_BUILD_ENV:-} 2>/dev/null)" && [ -n "$TGRUSTC_CALLER_ENV" ]; then
		export TGRUSTC_CALLER_ENV
	else
		unset TGRUSTC_CALLER_ENV
	fi
	set +f
	export TGRUSTC_COPY_OUTPUTS=1 TGRUSTC_HOST_CARGO=1
fi

project=$PWD
if [ -z "${TGRUSTC_SOURCE_DIR:-}" ] || [ -z "${TGRUSTC_RUNNER_WORKSPACE:-}" ] || [ "${TGRUSTC_PASSTHROUGH:-0}" = 1 ]; then
	if path="$("$cargo" locate-project --workspace --message-format plain ${manifest[@]+"${manifest[@]}"} 2>/dev/null)"; then
		project=${path%/*}
	fi
fi
if [ "${TGRUSTC_PASSTHROUGH:-0}" = 1 ]; then
	export TGRUSTC_PASSTHROUGH_PROJECT_DIR="$(cd "$project" && pwd -P)"
	unset TGRUSTC_PROXY_BUILD_SCRIPTS
else
	unset TGRUSTC_PASSTHROUGH_PROJECT_DIR
	export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS-256}" CARGO_INCREMENTAL=0
	export TGRUSTC_PROXY_BUILD_SCRIPTS="$proxy"
	export TGRUSTC_RUNNER_WORKSPACE="${TGRUSTC_RUNNER_WORKSPACE:-$project}"
fi
export RUSTC_WRAPPER="$wrapper" TGRUSTC_SOURCE_DIR="${TGRUSTC_SOURCE_DIR:-$project}"
exec "$cargo" "$@"
