if status is-interactive
    alias e hx
    alias j just
    alias tree 'eza -T'

    set -g fish_key_bindings fish_default_key_bindings
    bind alt-p history-search-backward
end
