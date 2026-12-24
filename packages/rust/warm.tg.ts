import * as std from "std" with { source: "../std" };
import { quote } from "./build_script.tg.ts";
import type { ResolvedArg } from "./cargo.tg.ts";

export type Arg = {
	/** Save a private target without incremental data for a later build. */
	keepTargetDir?: boolean;
	/** Reuse a saved target when the preparation script matches. */
	warmTargetDir?: tg.Directory;
};

// Cargo must see unchanged sources as older than the target and edited sources as newer.
const sourceTime = "2000-01-01T00:00:00.000Z";
const targetTime = "2000-01-02T00:00:00.000Z";
const changedTime = "2000-01-03T00:00:00.000Z";

/** Prepare a private copy of the source and the saved target without touching the caller's files. */
export async function prepare(arg: ResolvedArg, env: std.env.EnvObject) {
	const source =
		typeof arg.source === "string"
			? await std
					.run(
						std.sh({
							bootstrap: !!arg.bootstrap,
						})`cp -R ${quote(arg.source)} "$TANGRAM_OUTPUT"`,
					)
					.env(env)
					.then(tg.Directory.expect)
			: arg.source;

	// Cargo checks its own fingerprints. Only the preparation step runs outside Cargo.
	const { prepare } = await std.phases.arg(arg.phases ?? null);
	const environment = await tg.command({
		args: [prepare ? await std.phases.constructPhaseTemplate(prepare) : ""],
		executable: { path: "/bin/sh" },
	});
	const target = arg.warmTargetDir;
	const restore = target
		? await restoreTarget(
				target,
				source,
				environment.id,
				std.triple.os(arg.build),
			)
		: null;
	return {
		source,
		prepare: tg.Template.join(
			"\n",
			tg`find "$TGRUSTC_SOURCE_DIR" -exec touch -h -d ${sourceTime} {} +`,
			restore,
		),
		stderrFilter: restore ? `-newermt ${targetTime} ` : "",
		install: arg.keepTargetDir
			? `find "$CARGO_TARGET_DIR" -type d -name incremental -prune -exec rm -rf {} +
				mv "$CARGO_TARGET_DIR" "$TANGRAM_OUTPUT/target"
				printf %s "$CARGO_TARGET_DIR" > "$work/.tangram-path"
				mv "$work/.tangram-path" "$TANGRAM_OUTPUT/target/"`
			: null,
		async finish(output: tg.Directory) {
			if (!arg.keepTargetDir) return output;
			const directory = await output.get("target").then(tg.Directory.expect);
			return tg.directory(output, {
				target: tg.directory(directory, {
					".tangram-environment": tg.file(environment.id),
					".tangram-source": source,
				}),
			});
		},
	};
}

async function restoreTarget(
	target: tg.Directory,
	source: tg.Directory,
	environment: string,
	os: string,
) {
	const previous = await target
		.get(".tangram-environment")
		.then(tg.File.expect);
	if ((await previous.text) !== environment) return null;

	const original = await target
		.get(".tangram-source")
		.then(tg.Directory.expect);
	const changed = await changedSourcePaths(original, source);
	const directory = await tg.directory(target, {
		".tangram-environment": null,
		".tangram-source": null,
	});

	// Preserve extended attributes but break hard links because Cargo writes files in place.
	const flags = os === "darwin" ? "-R" : "-a --no-preserve=links,ownership";
	return tg.Template.join(
		"\n",
		tg`cp ${flags} ${directory}/. "$CARGO_TARGET_DIR"`,
		'chmod -R u+w "$CARGO_TARGET_DIR"',
		relocateSearchPaths,
		// The store renders links to other artifacts relative to the saved target. Keep local links relative and point external links back into the store.
		tg`find ${directory} -type l -lname "../*" -exec sh -ec '
			root=$1
			shift
			for link do
				path=$(realpath -ms "\${link%/*}/$(readlink "$link")")
				case "$path" in
					"$root"|"$root"/*) ;;
					"\${root%/*}/"*) ln -sfn "$path" "$CARGO_TARGET_DIR/\${link#"$root"/}" ;;
				esac
			done
		' sh ${directory} {} +`,
		tg`find "$CARGO_TARGET_DIR" -exec touch -h -d ${targetTime} {} +`,
		changed.length
			? tg`(cd "$TGRUSTC_SOURCE_DIR" && xargs -0 touch -h -d ${changedTime} -- < ${tg.file(changed.join("\0") + "\0")})`
			: null,
	);
}

// Cargo relocates paths inside OUT_DIR, but a build script can also link a library elsewhere in the target, as V8 does.
const relocateSearchPaths = tg`if [ -f "$CARGO_TARGET_DIR/.tangram-path" ]; then
	previous=$(cat "$CARGO_TARGET_DIR/.tangram-path")
	rm -f "$CARGO_TARGET_DIR/.tangram-path"
	if [ -n "$previous" ] && [ "$previous" != "$CARGO_TARGET_DIR" ]; then
		previous="$previous" find "$CARGO_TARGET_DIR" -type f \\( -path "*/build/*/run/stdout" -o -path "*/build/*/output" \\) -exec sh -ec '
			script=$1
			temp=$2
			shift 2
			for file do
				test -f "\${file%/*}/root-output" || continue
				grep -Fq -- "$previous" "$file" || continue
				awk -f "$script" "$file" > "$temp"
				mv "$temp" "$file"
			done
		' sh ${tg.file`
			/^cargo::?rustc-link-search=/ {
				match($0, /^cargo::?rustc-link-search=([a-z]+=)?/)
				path = substr($0, RLENGTH + 1)
				old = ENVIRON["previous"]
				if (path == old || index(path, old "/") == 1)
					$0 = substr($0, 1, RLENGTH) ENVIRON["CARGO_TARGET_DIR"] substr(path, length(old) + 1)
			}
			{ print }
		`} "$work/relocated" {} +
	fi
fi`;

/** Find the paths of the files in a source that differ from an earlier source. A removal from a directory adds the manifest of the package that contains the directory, so that Cargo runs the package's build script again when the script does not name the files that it reads. */
async function changedSourcePaths(
	previous: tg.Directory,
	current: tg.Directory,
): Promise<Array<string>> {
	const paths = new Set<string>();
	const compare = async (
		previous: tg.Directory | undefined,
		current: tg.Directory,
		path: string | undefined,
		manifest: string | undefined,
	): Promise<void> => {
		const previousEntries =
			previous !== undefined ? await previous.entries : {};
		const currentEntries = await current.entries;
		const join = (name: string) => tg.path.join(path, name);
		if (currentEntries["Cargo.toml"] instanceof tg.File) {
			manifest = join("Cargo.toml");
		}
		await Promise.all(
			Object.entries(currentEntries).map(async ([name, artifact]) => {
				const previousArtifact = previousEntries[name];
				if (previousArtifact?.id === artifact.id) {
					return;
				}
				if (artifact instanceof tg.Directory) {
					const previousDirectory =
						previousArtifact instanceof tg.Directory
							? previousArtifact
							: undefined;
					await compare(previousDirectory, artifact, join(name), manifest);
				} else {
					paths.add(join(name));
				}
			}),
		);
		const removed = Object.keys(previousEntries).some(
			(name) => !(name in currentEntries),
		);
		if (removed && manifest !== undefined) {
			paths.add(manifest);
		}
	};
	await compare(previous, current, undefined, undefined);

	return [...paths].sort();
}
