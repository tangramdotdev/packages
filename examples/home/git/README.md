# Add a Git alias and pager

From this directory, check the two settings [this environment](tangram.ts) adds.

```sh
tg run --build . -- git config --global alias.st
tg run --build . -- git config --global core.pager
```

Expect `status --short` and `delta`. The environment includes both Git and Delta.

Git reads your `~/.gitconfig` first, then [the profile settings](home/.gitconfig). Your identity carries through if defined in `~/.gitconfig`. The profile wins on overlapping keys, and repository settings still take precedence.

The environment sets Git's own `GIT_CONFIG_GLOBAL` variable to the combined read-only file. This keeps the settings at global priority. A `git -c` flag would override repository settings. This replaces any custom global or XDG Git config. Deactivate before writing global settings. Git selects Delta as its pager, but Delta can read its own options from a different config file.
