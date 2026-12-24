# Give Helix its own settings

From this directory, check which config file Helix loads.

```sh
tg run --build . -- hx --health
```

The `Config file` line should point to a file in the Tangram store. [The environment](tangram.ts) uses `std.wrap` to pass [config.toml](home/.config/helix/config.toml) directly to `hx --config`. Helix still looks for `languages.toml` in its usual location. Other tools, including programs started by Helix, keep their own config paths.

Try `tg run --build . -- hx tangram.ts` to see relative line numbers. Type `:q` and press Enter to quit.

In the checkout, change `line-number` from `"relative"` to `"absolute"` in [config.toml](home/.config/helix/config.toml). Rerun the command to see absolute line numbers. If you activated this environment, [reload it](../startup.md#reload-after-an-edit) before reopening Helix. Change it back to `"relative"` before running [the test](test.tg.ts).
