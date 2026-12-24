function _tg_home_aliases --on-event fish_prompt
    set -l state "$TANGRAM_ENVIRONMENT_STATE"
    if set -q _tg_home_state; and test "$state" = "$_tg_home_state"
        return
    end
    set -g _tg_home_state "$state"

    # Fish implements aliases as functions.
    for name in $_tg_home_active
        functions --erase $name
        if functions --query _tg_home_saved_$name
            functions --copy _tg_home_saved_$name $name
            functions --erase _tg_home_saved_$name
        end
    end
    set -g _tg_home_active

    for key in (set --names | string match -r '^TG_HOME_ALIAS_[a-z][a-z0-9_]*$')
        set -l name (string replace TG_HOME_ALIAS_ '' $key)
        contains -- $name tg tangram; and continue
        string match -qr '^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*( [a-zA-Z0-9_./+-]+)*$' -- "$$key"; or continue
        functions --query _tg_home_saved_$name; and continue
        if functions --query $name
            functions --copy $name _tg_home_saved_$name; or continue
        end
        set -ga _tg_home_active $name
        alias $name "$$key"
    end
end

_tg_home_aliases
