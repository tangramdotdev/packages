alias e = hx
alias j = just
alias tree = eza -T

$env.config.history.max_size = 10000
$env.config.edit_mode = 'emacs'
$env.config.keybindings ++= [{
    name: previous_command
    modifier: alt
    keycode: char_p
    mode: emacs
    event: { send: previoushistory }
}]
