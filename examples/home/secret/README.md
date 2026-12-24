# Give one command a secret

Use an unused name and a disposable value. From this directory, create the secret and enter the value at the prompt.

```sh
tg secret create --local home-example
```

Run [the example](tangram.ts). Expect `Token is set`. The check leaves the value hidden.

```sh
tg run .#withKey -- home-example bash -c 'test -n "$DEMO_TOKEN" && echo "Token is set"'
```

Remove the test secret when you finish.

```sh
tg secret delete --local home-example
```

`tg.secret` passes a reference that Tangram resolves at runtime. The command and its children receive `DEMO_TOKEN`. This sandbox enables networking because the reference has no pinned checksum. Only run commands you trust.
