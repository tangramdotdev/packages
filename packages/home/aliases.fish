function _tg_home_aliases --on-event fish_prompt
    set -q _tg_home_state; and test "$_tg_home_state" = "$TANGRAM_ENVIRONMENT_STATE"; and return 0
    set -g _tg_home_state "$TANGRAM_ENVIRONMENT_STATE"

    # Fish aliases are functions. Restore any functions that the last environment replaced.
    for name in $_tg_home_active
        functions --erase $name
        if functions --query _tg_home_saved_$name
            functions --copy _tg_home_saved_$name $name
            functions --erase _tg_home_saved_$name
        end
    end
    set -g _tg_home_active

    for variable in (set --names | string match -r '^TG_HOME_ALIAS_[a-z][a-z0-9_]*$')
        string match -qr '^\w[\w.+-]*( [\w./+-]+)*$' -- "$$variable"; or continue
        set -l name (string replace TG_HOME_ALIAS_ '' $variable)
        set -ga _tg_home_active $name
        if functions --query $name
            functions --copy $name _tg_home_saved_$name
        end
        alias $name "$$variable"
    end
end
_tg_home_aliases
