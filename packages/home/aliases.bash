# Bash 5.1 and newer run each element of PROMPT_COMMAND before the prompt.
if (( BASH_VERSINFO[0] < 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] < 1) )); then
	echo "the home alias hook requires Bash 5.1 or newer" >&2
	return 1
fi

declare -gA _tg_home_saved
declare -ga _tg_home_active
_tg_home_aliases() {
	[[ ${_tg_home_state-none} == "${TANGRAM_ENVIRONMENT_STATE-}" ]] && return 0
	_tg_home_state=${TANGRAM_ENVIRONMENT_STATE-}

	# Restore the previous definitions before applying the current environment.
	local name variable
	for name in "${_tg_home_active[@]}"; do
		if [[ -v _tg_home_saved[$name] ]]; then
			BASH_ALIASES["$name"]=${_tg_home_saved[$name]}
		else
			unalias "$name" 2>/dev/null || true
		fi
	done
	_tg_home_active=()
	_tg_home_saved=()

	for variable in "${!TG_HOME_ALIAS_@}"; do
		name=${variable#TG_HOME_ALIAS_}
		[[ $name =~ ^[a-z][a-z0-9_]*$ ]] || continue
		_tg_home_active+=("$name")
		if [[ -v BASH_ALIASES[$name] ]]; then
			_tg_home_saved[$name]=${BASH_ALIASES[$name]}
		fi
		BASH_ALIASES["$name"]=${!variable}
	done
}

if [[ " ${PROMPT_COMMAND[*]-} " != *" _tg_home_aliases "* ]]; then
	PROMPT_COMMAND+=(_tg_home_aliases)
fi
_tg_home_aliases
