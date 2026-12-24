alias e=hx
alias j=just
alias tree='eza -T'

HISTFILE=${HISTFILE:-$HOME/.zsh_history}
HISTSIZE=10000
SAVEHIST=10000
setopt append_history
bindkey -e
bindkey '^[p' up-history
