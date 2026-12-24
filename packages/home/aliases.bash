# Run after Tangram updates the environment for this directory.
declare -gA _tg_home_saved
declare -ga _tg_home_active

_tg_home_aliases() {
	if [[ -v _tg_home_state && $_tg_home_state == "${TANGRAM_ENVIRONMENT_STATE-}" ]]; then
		return
	fi
	_tg_home_state=${TANGRAM_ENVIRONMENT_STATE-}

	local name key
	for name in "${_tg_home_active[@]}"; do
		if [[ -v _tg_home_saved[$name] ]]; then
			BASH_ALIASES["$name"]=${_tg_home_saved[$name]}
		else
			unalias "$name" 2>/dev/null || :
		fi
	done
	_tg_home_saved=()
	_tg_home_active=()

	for key in "${!TG_HOME_ALIAS_@}"; do
		name=${key#TG_HOME_ALIAS_}
		[[ $name =~ ^[a-z][a-z0-9_]*$ && $name != tg && $name != tangram ]] || continue
		[[ ${!key} =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*(\ [a-zA-Z0-9_./+-]+)*$ ]] || continue
		if [[ -v BASH_ALIASES[$name] ]]; then
			_tg_home_saved[$name]=${BASH_ALIASES[$name]}
		fi
		_tg_home_active+=("$name")
		BASH_ALIASES["$name"]=${!key}
	done
}

if [[ " ${PROMPT_COMMAND[*]-} " != *" _tg_home_aliases "* ]]; then
	PROMPT_COMMAND+=(_tg_home_aliases)
fi
_tg_home_aliases
