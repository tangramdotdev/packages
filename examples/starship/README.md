# Tangram in Starship

The [Starship configuration](starship.toml) adds a custom module that shows how busy your Tangram server is. While processes are running, `tg 3/14` means that three of the runner's fourteen sandbox slots are in use. Nested processes can share a slot.

The module is hidden the rest of the time, including when the server is stopped, does not answer within 50 ms or does not let you see its processes. It never starts the server. Run `tg health` to find out more.

## Try it

From the repository root, preview the prompt without changing your shell configuration. Run it during a build to see the module.

```sh
tg run --build ./examples/starship -- starship prompt
```

If you already have Starship, `sh`, `tg`, `jq` and `timeout` on your path, you can also run it directly. The module stays hidden if `tg`, `jq` or `timeout` is missing.

```sh
STARSHIP_CONFIG="$PWD/examples/starship/starship.toml" starship prompt
```

## Add it to your prompt

Copy the `[custom.tangram]` section from [starship.toml](starship.toml) into your Starship configuration. The default Starship format includes custom modules. For a custom format, put `${custom.tangram}` where you want it to appear.

To keep it away from your cursor, set `right_format` at the top level of your configuration in a shell that supports a right prompt. Starship then leaves the module out of the default format.

```toml
right_format = '${custom.tangram}'
```

## Test

Run `tg build ./examples/starship#test` to check the module with simulated server responses.
