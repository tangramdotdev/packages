typeset -gA _tg_home_saved
typeset -ga _tg_home_active

_tg_home_aliases() {
	emulate -L zsh
	if (( ${+_tg_home_state} )) && [[ $_tg_home_state == ${TANGRAM_ENVIRONMENT_STATE-} ]]; then
		return
	fi
	typeset -g _tg_home_state=${TANGRAM_ENVIRONMENT_STATE-}

	local name key
	for name in "${_tg_home_active[@]}"; do
		if (( ${+_tg_home_saved[$name]} )); then
			aliases[$name]=${_tg_home_saved[$name]}
		else
			unset "aliases[$name]"
		fi
	done
	_tg_home_active=()
	_tg_home_saved=()

	for key in ${(k)parameters[(I)TG_HOME_ALIAS_*]}; do
		name=${key#TG_HOME_ALIAS_}
		[[ $name =~ '^[a-z][a-z0-9_]*$' && $name != tg && $name != tangram ]] || continue
		[[ ${(P)key} =~ '^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*( [a-zA-Z0-9_./+-]+)*$' ]] || continue
		if (( ${+aliases[$name]} )); then
			_tg_home_saved[$name]=${aliases[$name]}
		fi
		_tg_home_active+=("$name")
		aliases[$name]=${(P)key}
	done
}

autoload -Uz add-zsh-hook
add-zsh-hook precmd _tg_home_aliases
_tg_home_aliases
