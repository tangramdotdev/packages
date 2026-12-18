import { build } from "./tangram.ts";

export type Arg = download.BuildUrlArg & {
	/** The expected checksum of the downloaded file. Use `sha256:any` to allow network access without verifying the result, or `sha256:none` to force a mismatch, displaying the computed checksum. */
	checksum: tg.Checksum;
	/** The downloaded blob can optionally be decompressed, or decompressed and extracted. Default: "raw". */
	mode?: "raw" | "decompress" | "extract";
	/** Optional list of mirror URLs to try if the primary URL fails. */
	mirrors?: Array<string>;
};

/** Wrapper around tg.download that can optionally decompress and unpack tarballs. */
export async function download(arg: Arg): Promise<tg.Blob | tg.Artifact> {
	const { checksum, mode = "raw", mirrors = [], ...rest } = arg;
	const primaryUrl = download.buildUrl(rest);
	const urls = [primaryUrl, ...mirrors];
	for (const url of download.sourceCacheUrls(primaryUrl)) {
		if (!urls.includes(url)) {
			urls.push(url);
		}
	}
	const failures: Array<[string, unknown]> = [];
	for (const url of urls) {
		try {
			return await tg.download(url, checksum, { mode });
		} catch (error) {
			failures.push([url, error]);
		}
	}
	if (failures.length === 1) {
		throw failures[0]![1];
	}
	const values: { [key: string]: string } = {};
	for (const [url, error] of failures) {
		values[url] = await download.errorMessages(error);
	}
	throw await tg.error({
		message: "failed to download from every URL",
		values,
	});
}

export default download;

export namespace download {
	/** Join the messages of an error and its sources. */
	export async function errorMessages(error: unknown): Promise<string> {
		const messages: Array<string> = [];
		let current: unknown = error;
		while (current instanceof tg.Error) {
			const message = await current.message;
			if (message !== null) {
				messages.push(message);
			}
			current = (await current.source)?.node;
		}
		if (current instanceof Error) {
			messages.push(current.message);
		}
		return messages.join(": ");
	}

	/** Source caches that keep upstream release archives byte for byte, tried after the primary URL and any explicit mirrors. */
	export function sourceCacheUrls(url: string): Array<string> {
		const path = url.replace(/^[a-z]+:\/\/[^/]*/, "").replace(/[?#].*$/, "");
		const file = path.split("/").pop() ?? "";
		const archive = file.match(
			/^(.+?)-v?(\d[^-]*)\.(tar\.(gz|xz|bz2|zst|lz)|tgz|zip)$/,
		);
		if (!archive || archive[1] === undefined) {
			return [];
		}
		const name = archive[1].toLowerCase();
		return [
			`https://sources.openwrt.org/${file}`,
			`https://sources.buildroot.net/${name}/${file}`,
		];
	}

	type ExtractArchiveArg = download.BuildUrlArg & {
		/** The expected checksum of the downloaded file. Use "any" to allow network access without verifying the result. */
		checksum: tg.Checksum;
		/** Optional list of mirror URLs to try if the primary URL fails. */
		mirrors?: Array<string>;
		/** Extract with tar instead of the builtin extractor, which rejects an archive that repeats an entry or that holds two entries whose names differ only in case. Default: false. */
		tar?: boolean;
	};

	/** Wrapper for `std.download` that always extracts. */
	export async function extractArchive(
		arg: ExtractArchiveArg,
	): Promise<tg.Artifact> {
		const { tar = false, ...rest } = arg;
		if (!tar) {
			return await download({ ...rest, mode: "extract" }).then(
				tg.Artifact.expect,
			);
		}
		const archive = await download(rest)
			.then(tg.Blob.expect)
			.then((blob) => tg.file(blob));
		return await build`mkdir -p ${tg.output} && tar --no-same-owner -xf ${archive} -C ${tg.output}`.then(
			tg.Directory.expect,
		);
	}

	export type fromGitHubArg = GithubSource & {
		archiveFormat?: tg.ArchiveFormat;
		checksum: tg.Checksum;
		compression?: tg.CompressionFormat;
		owner: string;
		repo: string;
		tag: string;
	};

	type GithubSource = GithubRelease | GithubTag;

	type GithubRelease = {
		source: "release";
		version: string;
	};

	type GithubTag = {
		source: "tag";
	};

	/** Download and extract an archive from a Github tag or release. */
	export async function fromGithub(arg: fromGitHubArg) {
		const {
			archiveFormat = "tar",
			checksum,
			compression = "gz",
			owner,
			repo,
			source,
			tag,
		} = arg;

		// Build the url.
		let url = `https://github.com/${owner}/${repo}`;
		let extension = `.${archiveFormat}`;
		if (compression !== undefined) {
			extension += `.${compression}`;
		}

		if (source === "release") {
			tg.assert("version" in arg && arg.version !== undefined);
			const version = arg.version;
			const archive = packageArchive({
				name: repo,
				extension,
				version,
			});
			url += `/releases/download/${tag}/${archive}`;
		} else {
			url += `/archive/refs/tags/${tag}${extension}`;
		}

		// Download and unpack the archive.
		const outer = await download
			.extractArchive({
				checksum,
				url,
			})
			.then(tg.Directory.expect);
		return download.unwrapDirectory(outer);
	}

	export type FromGnuArg = {
		checksum: tg.Checksum;
		compression?: tg.CompressionFormat;
		name: string;
		/** Extract with tar instead of the builtin extractor. See `extractArchive`. Default: false. */
		tar?: boolean;
		version: string;
	};

	const gnuHosts = [
		"mirrors.kernel.org",
		"mirrors.ocf.berkeley.edu",
		"mirror.fcix.net",
		"ftp.wayne.edu",
		"ftp.halifax.rwth-aachen.de",
		"ftpmirror.gnu.org",
		"ftp.gnu.org",
	];

	/** Download and extract a source package hosted in the GNU FTP repository. Tries the mirrors in order and falls back to ftp.gnu.org last. */
	export async function fromGnu(arg: FromGnuArg) {
		const { checksum, compression = "gz", name, tar = false, version } = arg;
		const archiveFormat = "tar" as tg.ArchiveFormat;
		const extension = `.${archiveFormat}.${compression}`;
		const archive = packageArchive({ extension, name, version });
		function gnuUrl(host: string) {
			return `https://${host}/gnu/${name}/${archive}`;
		}
		const primaryHost = gnuHosts[0];
		tg.assert(primaryHost, "Expected at least one GNU host.");
		const url = gnuUrl(primaryHost);
		const mirrors = gnuHosts.slice(1).map(gnuUrl);

		const outer = await download
			.extractArchive({ checksum, url, mirrors, tar })
			.then(tg.Directory.expect);
		return download.unwrapDirectory(outer);
	}

	export type BuildUrlArg =
		| (PackageArchiveArg & {
				base: string;
		  })
		| { url: string };

	/** Build a URL from one of these object shapes, combining a packageArchive with a base URL:
	 *
	 * 1. `${base}/${name}(-${version})?${extension}`
	 * 2. `${base}/${packageName}${extension}`
	 * 3. `${base}/${packageArchive}`
	 * 4. `${url}`
	 */
	export function buildUrl(arg: BuildUrlArg): string {
		if ("url" in arg) {
			return arg.url;
		}
		const { base, ...rest } = arg;
		return `${base}/${packageArchive(rest)}`;
	}

	export type PackageArchiveArg =
		| (PackageNameArg & {
				extension: string;
		  })
		| { packageArchive: string };

	/** Combine a packageName with an extension. */
	export function packageArchive(arg: PackageArchiveArg) {
		if ("packageArchive" in arg) {
			return arg.packageArchive;
		}
		const { extension, ...rest } = arg;
		return `${packageName(rest)}${extension}`;
	}

	export type PackageNameArg =
		| {
				name: string;
				version?: string;
		  }
		| { packageName: string };

	/** Get the package name string for a name and optional version. */
	export function packageName(arg: PackageNameArg) {
		return "packageName" in arg
			? arg.packageName
			: `${arg.name}${arg.version ? `-${arg.version}` : ""}`;
	}

	/** If the given directory contains a single child directory, return the inner child. */
	export async function unwrapDirectory(
		directory: tg.Directory,
	): Promise<tg.Directory> {
		const iterator = directory[Symbol.asyncIterator]();
		const inner = await iterator.next();
		tg.assert(
			(await iterator.next()).done,
			"Expected the directory to contain one entry.",
		);
		const ret = inner.value.at(1);
		tg.assert(
			ret instanceof tg.Directory,
			"Expected the entry to be a directory.",
		);
		return ret;
	}
}

export async function testTgDownload() {
	return await tg.download(
		"https://github.com/tangramdotdev/bootstrap/releases/download/v2024.06.20/dash_universal_darwin.tar.zst",
		"sha256:d522cdef681f13a0f66e78a69db00e08b7c00bd2e65b967d52aa39e73b890add",
	);
}

export async function testStdDownload() {
	return await download({
		url: "https://github.com/tangramdotdev/bootstrap/releases/download/v2024.06.20/dash_universal_darwin.tar.zst",
		checksum:
			"sha256:d522cdef681f13a0f66e78a69db00e08b7c00bd2e65b967d52aa39e73b890add",
		mode: "extract",
	});
}
