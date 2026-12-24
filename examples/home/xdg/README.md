# Keep settings in the profile and pages in your home

Tealdeer provides the `tldr` command. From this directory, ask it where it looks for files.

```sh
tg run --build . -- tldr --show-paths
```

Look for `Config path`. [This environment](tangram.ts) wraps `tldr` with `--config-path` and [compact display settings](home/.config/tealdeer/config.toml). The path points into the Tangram store and takes precedence over `TEALDEER_CONFIG_DIR`.

The XDG variables are a convention for where apps keep their files. The environment leaves them alone, so your own values still apply. If you have not set them, expect these paths on Linux and macOS.

| Files | Variable | Default location |
| --- | --- | --- |
| Custom pages | `XDG_DATA_HOME` | `~/.local/share/tealdeer/pages` |
| Downloaded pages | `XDG_CACHE_HOME` | `~/.cache/tealdeer` |
| Tangram environment state | `XDG_STATE_HOME` | `~/.local/state/tangram/environment/state` |

With [shell integration](../minimal/#activate-in-your-current-shell) loaded, try these commands in Bash. Tangram saves the changes it needs to undo in the state file. Your pages stay in place when you leave.

```bash
tg env activate
echo "$TANGRAM_ENVIRONMENT_STATE"
tldr --show-paths
tg env deactivate
```

Run `tg build --local .#test` to create and read a custom page offline in a disposable sandbox.
