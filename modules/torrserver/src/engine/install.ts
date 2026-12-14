import { InsecureTransportError, TorrServerError, TorrServerUrlError } from '../errors.js';

/**
 * Managed local engine installation (plan task 1.6, «форма B»).
 *
 * Spec (TorrServer Integration, licensing/updates):
 * - TorrServer is GPL-3.0; distributing a binary (sidecar, bundled) requires
 *   the license notice and the source link to be available to the user —
 *   `gplNotice()` provides the text for the UI;
 * - updates install a PINNED version from the OFFICIAL source only, verified
 *   with SHA-256; a mismatch refuses the install and deletes the download;
 * - versions outside the allowlist are refused BEFORE any network access.
 *
 * The actual network fetch and hashing are injected (platform-free module;
 * apps/* provide the Tauri/HTTP implementation).
 */

/**
 * Hosts official TorrServer downloads may come from:
 * - github.com / api.github.com — releases and release metadata;
 * - objects.githubusercontent.com — GitHub release asset redirects.
 */
export const OFFICIAL_DOWNLOAD_HOSTS: readonly string[] = Object.freeze([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
]);

/** A pinned, allowlisted release: the ONLY versions installTorrServer accepts. */
export interface PinnedRelease {
  /** Exact release version, e.g. "3.20". */
  version: string;
  /** Official https download URL (github.com or its asset CDN). */
  url: string;
  /** Expected SHA-256 (hex, lowercase) of the release artifact. */
  sha256: string;
}

export interface DownloadedArtifact {
  /** Where the platform fetcher stored the bytes (for cleanup on mismatch). */
  path: string;
  data: Uint8Array;
}

export interface InstallFetcher {
  download(url: string): Promise<DownloadedArtifact>;
  remove(path: string): Promise<void>;
}

export interface InstallTorrServerOptions {
  /** Allowlist of pinned releases (the «закреплённая версия» policy). */
  releases: readonly PinnedRelease[];
  /** Requested version; must match a pinned release exactly. */
  version: string;
  fetcher: InstallFetcher;
  /** SHA-256 of the downloaded bytes (hex, lowercase). */
  sha256(data: Uint8Array): Promise<string>;
}

export interface InstallResult {
  version: string;
  path: string;
  sha256: string;
}

function assertOfficialUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new TorrServerUrlError('download URL is not a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw new InsecureTransportError(
      'TorrServer downloads are only allowed over https',
    );
  }
  if (!OFFICIAL_DOWNLOAD_HOSTS.includes(url.hostname)) {
    throw new TorrServerUrlError(
      `download host "${url.hostname}" is not an official TorrServer source`,
    );
  }
  return url;
}

/**
 * Installs a pinned TorrServer release:
 * allowlist check -> official-source check -> download -> SHA-256 verify.
 * On checksum mismatch the download is deleted and CHECKSUM_MISMATCH is
 * thrown; the artifact is never returned to the caller.
 */
export async function installTorrServer(
  opts: InstallTorrServerOptions,
): Promise<InstallResult> {
  const release = opts.releases.find((r) => r.version === opts.version);
  if (release === undefined) {
    throw new TorrServerError(
      'BAD_REQUEST',
      `version "${opts.version}" is not in the allowlist of pinned TorrServer releases`,
    );
  }
  assertOfficialUrl(release.url);

  const artifact = await opts.fetcher.download(release.url);
  const actual = await opts.sha256(artifact.data);
  if (actual.toLowerCase() !== release.sha256.toLowerCase()) {
    // Refuse AND delete the tainted download (best effort: a failing remove
    // must not mask the checksum verdict).
    await opts.fetcher.remove(artifact.path).catch(() => undefined);
    throw new TorrServerError(
      'CHECKSUM_MISMATCH',
      `SHA-256 mismatch for TorrServer ${release.version}; the download was deleted`,
    );
  }
  return { version: release.version, path: artifact.path, sha256: release.sha256 };
}

const GPL_NOTICE_TEXT = [
  'TorrServer is licensed under the GNU General Public License v3.0 (GPL-3.0).',
  'Source code: https://github.com/YouROK/TorrServer',
  'License text: https://www.gnu.org/licenses/gpl-3.0.txt',
  'The bundled binary is distributed under the same terms; the full license',
  'text and source availability must be shipped with the application.',
].join('\n');

/** GPL-3.0 notice for the UI (shown wherever the sidecar is offered). */
export function gplNotice(): string {
  return GPL_NOTICE_TEXT;
}
