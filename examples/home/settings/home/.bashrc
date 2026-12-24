alias e=hx
alias j=just
alias tree='eza -T'

HISTSIZE=10000
shopt -s histappend
set -o emacs
bind '"\ep": previous-history'

eval "$(starship init bash)"
