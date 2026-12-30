# /// script
# [tool.tangram.dependencies.ncurses]
# specifier = "ncurses"
# attributes = { source = "./ncurses.tg.ts" }
# [tool.tangram.dependencies.pcre2]
# specifier = "pcre2"
# attributes = { source = "./pcre2.tg.ts" }
# [tool.tangram.dependencies.std]
# specifier = "std"
# attributes = { source = "./std" }
# ///

from __future__ import annotations

from typing import cast

from tangram.file import FileInput

import ncurses
import pcre2
import std

metadata: std.assert_.Metadata = {
    "builds": {"exports": ["default", "self"]},
    "homepage": "https://www.greenwoodsoftware.com/less/",
    "license": "GPL-3.0-or-later OR BSD-2-Clause",
    "name": "less",
    "repository": "https://github.com/gwsw/less",
    "run": "less",
    "version": "710",
    "tag": "less/710",
    "provides": {
        "binaries": ["less"],
    },
}


async def source() -> tg.Directory:
    checksum = "sha256:d1008fb78dcae1323ddab664bcb352a61f022b1b131bd8018548e021d975ec7a"
    archive = await std.download.build(
        {
            "base": "https://www.greenwoodsoftware.com/less",
            "checksum": checksum,
            "extension": ".tar.gz",
            "mode": "extract",
            "name": metadata["name"],
            "version": metadata["version"],
        }
    )
    return await std.directory.unwrap.build(tg.Directory.expect(archive))


deps = {
    "ncurses": {"build": ncurses.self, "kind": "runtime"},
    "pcre2": {"build": pcre2.self, "kind": "runtime"},
}


async def self(*args: tg.Value.Type) -> tg.Directory:
    arg = {
        "source": await source(),
        "deps": deps,
        "phases": {
            "configure": {"args": ["--with-regex=pcre2"]},
        },
    }
    options = await std.autotools.arg.build(arg, *args)
    config = cast(dict[str, FileInput], options).pop("config", None)
    if options.get("sandbox") is False:
        output = await std.autotools.build.run(options)
    else:
        output = await std.autotools.build.build(options)
    if config is None:
        return output

    path = "bin/" + metadata["run"]
    binary = tg.File.expect(await output.get(path))
    env = {"LESSKEYIN": await tg.Mutation.set_if_unset(await tg.file(config))}
    wrapped = await std.wrap.build(binary, {"env": env, "host": options["host"]})
    return await tg.directory(output, {path: wrapped})


default = self


async def test() -> bool:
    spec = await std.assert_.defaultSpec.build(metadata)
    return await std.assert_.pkg.build(await tg.command(self), spec)
