# Home examples

Each example stands alone, so you can copy one into your own `tangram.ts`. Run these commands from this directory.

## Run one command

```sh
tg run --build ./minimal -- hx --version
```

## Activate an environment

Load the integration in your shell's startup file.

| Shell | Startup file |
| --- | --- |
| Bash | `eval "$(tg shell integration bash)"` |
| Zsh | `eval "$(tg shell integration zsh)"` |
| Fish | `tg shell integration fish \| source` |
| Nushell | `source tangram.nu` |

For Nushell, first run `tg shell integration nu | save -f ($nu.default-config-dir | path join tangram.nu)`.

```sh
tg env activate ./minimal#env
tg env reload
tg env deactivate
```

`tg env reload` picks up edits. To use an environment in every terminal, add `tg env activate --lock ~/dotfiles#env` after the integration.

## Switch by directory

```sh
tg env directory add "$PWD/project"
```

Entering `project` activates its `env`, and leaving restores the previous environment. Undo this with `tg env directory remove "$PWD/project"`.

## Configure an application

Prefer the application's own flag or variable, so that other programs keep their settings.

- [editor](editor/tangram.ts) wraps `hx` to pass `--config`.
- [git](git/tangram.ts) sets `GIT_CONFIG_GLOBAL` to a file that includes your `~/.gitconfig` and adds an alias.

```sh
tg run --build ./editor -- hx --health
tg run --build ./git -- git config --global alias.st
```

## Start a shell with SSH and GPG agents

Try the [agent example](agents/tangram.ts) with disposable keys first. It uses the host's OpenSSH and GnuPG. The SSH fallback needs an [`ssh-agent` that supports `-T`](https://man.openbsd.org/ssh-agent.1). The test uses the host's Git to verify signatures made by the packaged Git.

```sh
bash ./agents/test.bash
```

The [test](agents/test.bash) builds both environments before creating a temporary home. It checks that the same SSH key works across project commands, signs a local Git commit and tag, verifies both signatures and checks that the original signing preferences still apply outside the project. It removes the temporary home and keys on exit.

To start a terminal with your own agents, use `tg run --build ./agents -- with-agents bash`. You can substitute another shell for Bash. Run the [launcher](agents/with-agents.sh) once per terminal. Running it unconditionally in `.bashrc` would start another shell each time.

To try the launcher from an existing shell, activate the example first.

```bash
tg env activate ./agents#env
with-agents bash
# In the new shell, load the integration if your startup file does not.
eval "$(tg shell integration bash)"
ssh-add -l
gpg-connect-agent --no-autostart 'GETINFO pid' /bye
tg env activate ./agents#project
git config --get commit.gpgSign
tg env reload
tg env deactivate
exit
tg env deactivate
```

- **SSH** keeps a reachable `SSH_AUTH_SOCK`, including an empty agent. Otherwise it tries the [GCR desktop socket](https://gitlab.gnome.org/GNOME/gcr/-/blob/main/gcr/gcr-ssh-agent.socket.in) at `$XDG_RUNTIME_DIR/gcr/ssh`. If neither works, `ssh-agent` starts an empty agent for the command and exits when the command ends. Separate shells without a shared socket get separate agents. Load keys yourself with `ssh-add`.
- **GnuPG** starts or reuses [its agent](https://www.gnupg.org/documentation/manuals/gnupg/Invoking-GPG_002dAGENT.html) in a terminal. The launcher creates `$GNUPGHOME` (default `~/.gnupg`) with private permissions if missing, sets `GPG_TTY` and updates the agent's terminal for pinentry. GnuPG manages the agent's lifetime. Without a terminal, GnuPG starts the agent on demand.
- **Git** uses the [project config](agents/gitconfig) to enable OpenPGP signing for commits and tags. Your signing identity and keys stay on the host. An explicit `GIT_CONFIG_GLOBAL` still takes precedence.

Activation alone adds `with-agents` to `PATH`. Switching projects and reloading do not run the launcher. Only run trusted commands in the session because they can use the agents.

## Use a GitHub CLI login for Git over HTTPS

The [credentials example](credentials/tangram.ts) lets Git ask `gh` for credentials on `https://github.com`. It sets [`GH_PAGER`](https://cli.github.com/manual/gh_help_environment) to `cat` and leaves `GH_CONFIG_DIR` alone, so `gh` can use your existing accounts and aliases. GitHub CLI can upgrade older config files when it reads them. Keep login data outside the profile.

Try the [offline test](credentials/test.bash) first. It creates a disposable home in a sandbox and uses Git's credential protocol without contacting GitHub or printing the credentials.

```sh
tg build ./credentials#test
```

The [Git config](credentials/gitconfig) includes the usual personal files. Git normally tries [credential helpers](https://git-scm.com/docs/gitcredentials) in order. The empty `helper` entry clears that list just for GitHub HTTPS. Without a GitHub CLI login, Git cannot fall back to the personal helper for that host. Other hosts keep their helpers. SSH remotes still use SSH.

If you already use `gh`, try this in a trusted shell with the Tangram integration loaded. The status check contacts GitHub.

```sh
tg env activate ./credentials#env
git config --get credential.https://github.com.helper  # !gh auth git-credential
gh auth status --hostname github.com
tg env deactivate
```

An explicit `GIT_CONFIG_GLOBAL` takes precedence. The test also shows how to reset the helper list in one repository and how a command-scoped `GH_TOKEN` overrides the saved login. Leaving the repository or finishing the command restores the previous choice.
