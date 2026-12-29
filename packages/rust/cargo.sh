# The toolchain binds the tools and target settings once. Cargo supplies the remaining arguments.
cargo=$1 proxy=$2 direct=$3 cross=$4 tests=$5
shift 5

case "${1:-}" in
	""|-V|--version|version|-h|--help|help|--list|locate-project|metadata) exec "$cargo" "$@" ;;
esac

# Leave an exact runner in control. For conditional runners, let Cargo evaluate the same predicates for the proxy.
test_runner() {
	local config line predicate conditions=
	config=$(RUSTC_BOOTSTRAP=1 "$cargo" -Z unstable-options config get target "${configs[@]}" 2>/dev/null) || config=
	while IFS= read -r line; do
		case "$line" in
			"target.$tests.runner = "*) return ;;
			target.?"cfg("*")"?".runner = "*)
				predicate=${line#*"cfg("}
				predicate=${predicate%")"?".runner = "*}
				# A literal TOML key cannot represent a single quote or decode an escaped key.
				case "$predicate" in *"'"*|*'\'*) return ;; esac
				conditions=${conditions:+$conditions,}$predicate ;;
		esac
	done <<< "$config"
	if [ -n "$conditions" ]; then
		runner_config="target.'cfg(not(any($conditions)))'.runner = ['$proxy', 'test']"
	else
		export "$runner=$proxy test"
	fi
	export TGRUSTC_PROXY_TESTS=1
}

# Forward the options Cargo needs for workspace, build directory and runner discovery.
configs=()
manifest= target= lock= previous=
for arg in "$@"; do
	case "$arg" in
		--) break ;;
		--locked|--frozen) lock=$arg ;;
		--config=*) configs+=("$arg") ;;
		--manifest-path=*) manifest=${arg#*=} ;;
		--target-dir=*) target=${arg#*=} ;;
		*)
			case "$previous" in
				--config) configs+=(--config "$arg") ;;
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

	# Wrap only sandboxed test runs and leave a target runner from the caller or the project in control.
	if [ "$1" = test ] && [ -n "$tests" ] && [ "${TGRUSTC_HOST_CARGO:-1}" = 0 ]; then
		runner=CARGO_TARGET_${tests^^}_RUNNER
		runner=${runner//[-.]/_}
		if [ -z "${!runner+set}" ]; then
			runner_config=
			test_runner
			# Cargo ignores a global --config if the subcommand has its own --config.
			if [ -n "$runner_config" ]; then set -- test --config "$runner_config" "${@:2}"; fi
		fi
	fi
fi
export RUSTC_WRAPPER="$proxy"
exec "$cargo" "$@"
