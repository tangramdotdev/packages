"""Run with Python, pexpect, a running Tangram server and the four shells on PATH."""

import json
import os
import subprocess
import tempfile
from pathlib import Path

import pexpect

package = Path(__file__).resolve().parent
directory = os.getenv("TANGRAM_DIRECTORY", str(Path.home() / ".tangram"))
startup = {
    "bash": (".bashrc", "PS1='READY>'; alias e='echo host'"),
    "zsh": (".zshrc", "PS1='READY>'; alias e='echo host'"),
    "fish": (
        ".config/fish/config.fish",
        """
function fish_prompt
    echo -n 'READY>'
end
alias e 'echo host'
""",
    ),
    "nu": (
        ".config/nushell/config.nu",
        """
$env.config.show_banner = false
$env.PROMPT_COMMAND = {|| 'READY>'}
$env.PROMPT_COMMAND_RIGHT = ''
$env.PROMPT_INDICATOR = ''
$env.config.hooks.pre_prompt ++= [{|| $env.other_prompt = "preserved" }]
alias e = ^echo host
""",
    ),
}


def profile(path, **aliases):
    path.mkdir(exist_ok=True)
    packages = os.path.relpath(package.parent, path)
    (path / "tangram.ts").write_text(
        f'import * as home from "home" with {{ source: "{packages}/home" }};\n'
        f'import * as std from "std" with {{ source: "{packages}/std" }};\n'
        f"export const env = () => std.env(home.aliases({json.dumps(aliases)}));\n"
    )


def check_shell(shell, root):
    config = root / "config.json"
    config.write_text(json.dumps({"directory": directory, "client": {"start": False}}))
    env = {
        "HOME": str(root),
        "PATH": f"{root}:{os.environ['PATH']}",
        "TERM": "xterm-256color",
        "TANGRAM_CONFIG": str(config),
        "XDG_CONFIG_HOME": str(root / ".config"),
    }

    filename, init = startup[shell]
    rc = root / filename
    rc.parent.mkdir(parents=True, exist_ok=True)
    integration = subprocess.check_output(
        ["tg", "shell", "integration", shell], text=True, env=env
    )
    hook = package / f"aliases.{shell}"
    rc.write_text(f"{init}\n{integration}\nsource '{hook}'\n")

    # An ordinary executable should become visible again after removing an alias.
    for name in ("added", "keepme"):
        fallback = root / name
        fallback.write_text('#!/bin/sh\necho fallback "$@"\n')
        fallback.chmod(0o755)

    project = root / "project"
    profile(root / "base", e="echo base", keepme="echo inherited")
    profile(project, e="echo project")
    subprocess.run(["tg", "env", "directory", "add", project], env=env, check=True)

    p = pexpect.spawn(
        shell,
        ["-i"],
        cwd=root,
        env=env,
        encoding="utf-8",
        timeout=60,
        dimensions=(45, 180),
    )
    try:

        def prompt(command="", expected=""):
            if command:
                p.sendline(command)
            # Nushell and Fish can query the cursor position on a new terminal.
            for marker in (expected, "READY>"):
                if marker:
                    while p.expect_exact([marker, "\x1b[6n"]) == 1:
                        p.send("\x1b[1;1R")

        prompt()
        prompt("e original", "host original")
        prompt("tg env activate ./base#env")
        prompt("e active", "base active")
        prompt("cd project")
        prompt("e first", "project first")
        prompt("keepme value", "inherited value")
        profile(project, e="echo changed", added="echo new")
        prompt("tg env reload")
        prompt("added 'two   words'", "new two   words")
        profile(project, e="echo bad | echo command")
        prompt("tg env reload", "Expected a command")
        prompt("e after", "changed after")
        profile(project, e="echo last")
        prompt("tg env reload")
        prompt("added unmasked", "fallback unmasked")
        prompt("e updated", "last updated")
        prompt("cd ..")
        prompt("e back", "base back")
        prompt("tg env activate --no-inherit ./project#env")
        prompt("e isolated", "last isolated")
        prompt("keepme hidden", "fallback hidden")
        prompt("tg env deactivate")
        prompt("e again", "base again")
        prompt("keepme restored", "inherited restored")
        prompt("tg env deactivate")
        prompt("e original", "host original")
        if shell == "nu":
            prompt("print ($env.config.hooks.pre_prompt | length)", "1")
            prompt("print $env.other_prompt", "preserved")
    finally:
        p.close(force=True)


if __name__ == "__main__":
    for shell in startup:
        with tempfile.TemporaryDirectory() as path:
            check_shell(shell, Path(path).resolve())
            print(shell, "passed", flush=True)
