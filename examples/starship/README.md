# Tangram in Starship

The [Starship configuration](starship.toml) shows the active Tangram environment, even when the server is idle or stopped. It uses `ENV_NAME` when set. Otherwise it shows the top entry from `tg env list`, dropping the parent directories and the default `#env` export.

During builds, `tg project 3/14` means that the active environment is `project` and three of the runner's fourteen sandbox slots are in use. Nested processes can share a slot. Without an environment, the module shows just `tg 3/14` during builds and stays hidden when idle.

The module never starts the server. It omits the count if the server does not report its processes within 50 ms.

## Try it

From the repository root, preview a named environment without changing your shell configuration.

```sh
ENV_NAME=project tg run --build ./examples/starship -- starship prompt
```

With [shell integration](../home/#activate-an-environment) and Starship, `sh`, `tg`, `jq` and `timeout` on your path, try an environment that leaves `ENV_NAME` unset.

```sh
tg env activate ./examples/home/minimal#env
STARSHIP_CONFIG="$PWD/examples/starship/starship.toml" starship prompt
tg env deactivate
```

## Add it to your prompt

Copy the `[custom.tangram]` section from [starship.toml](starship.toml) into your Starship configuration. The default Starship format includes custom modules. For a custom format, put `${custom.tangram}` where you want it to appear.

To keep it away from your cursor, set `right_format` at the top level of your configuration in a shell that supports a right prompt. Starship then leaves the module out of the default format.

```toml
right_format = '${custom.tangram}'
```

## Test

Run `tg build ./examples/starship#test` to check the module with simulated environments and server responses.
