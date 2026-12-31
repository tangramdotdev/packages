typeset -gA _tg_home_saved
typeset -ga _tg_home_active
_tg_home_aliases() {
	emulate -L zsh
	[[ ${_tg_home_state-none} == "${TANGRAM_ENVIRONMENT_STATE-}" ]] && return 0
	typeset -g _tg_home_state=${TANGRAM_ENVIRONMENT_STATE-}

	# Restore the previous definitions before applying the current environment.
	local name variable
	for name in "${_tg_home_active[@]}"; do
		if (( ${+_tg_home_saved[$name]} )); then
			aliases[$name]=${_tg_home_saved[$name]}
		else
			unset "aliases[$name]"
		fi
	done
	_tg_home_active=()
	_tg_home_saved=()

	for variable in ${(k)parameters[(I)TG_HOME_ALIAS_*]}; do
		name=${variable#TG_HOME_ALIAS_}
		[[ $name =~ '^[a-z][a-z0-9_]*$' ]] || continue
		_tg_home_active+=("$name")
		if (( ${+aliases[$name]} )); then
			_tg_home_saved[$name]=${aliases[$name]}
		fi
		aliases[$name]=${(P)variable}
	done
}

autoload -Uz add-zsh-hook
add-zsh-hook precmd _tg_home_aliases
_tg_home_aliases
