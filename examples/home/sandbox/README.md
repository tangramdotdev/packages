# Try a writable home

From this directory, open Bash with a disposable copy of [home/](home/).

```sh
tg run --sandbox .
```

At the new prompt, add an alias and try it.

```bash
greet
echo 'alias hi=greet' >> .bashrc
source .bashrc
hi
exit
```

Both commands print `Hello from` followed by the sandbox home path. Back on your machine, open a fresh home and inspect the file.

```sh
tg run --sandbox . -- cat .bashrc
```

You should see only the original [`ll` alias](home/.bashrc). [The launcher](tangram.ts) checks out the files, sets `HOME` and adds `.local/bin` to `PATH` so [greet](home/.local/bin/greet) is available. To keep edits across commands, try the [full profile](../full/#keep-edits-between-commands).
