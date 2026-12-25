// TorrServer update check (owner 2026-12-25: repo YouROK/TorrServer — when a
// new version appears, the app asks the owner to update). Latest release is
// fetched from the GitHub releases API (no token needed for public repos);
// the running server version comes from TorrServer's own GET /version endpoint
// once a real connection exists (mDNS bridge, ADR-033) — until then the modal
// is driven by the last version the owner dismissed (AsyncStorage), so each
// new release asks exactly once.
import AsyncStorage from '@react-native-async-storage/async-storage';

const RELEASES_URL = 'https://api.github.com/repos/YouROK/TorrServer/releases/latest';
const SEEN_VERSION_KEY = 'omp.torrserver.seen-version.v1';

export interface TorrServerRelease {
  tag: string;
  url: string;
}

export async function fetchLatestTorrServerRelease(): Promise<TorrServerRelease | null> {
  try {
    const res = await fetch(RELEASES_URL, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) {
      return null;
    }
    const body = (await res.json()) as { tag_name?: string; html_url?: string };
    const tag = body.tag_name ?? '';
    const url = body.html_url ?? 'https://github.com/YouROK/TorrServer/releases';
    return tag === '' ? null : { tag, url };
  } catch {
    return null;
  }
}

// TorrServer serves its own build version at GET /version (text or
// {"version": ...}); used when a real instance connection exists.
export async function fetchServerVersion(baseUrl: string): Promise<string | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/version`);
    if (!res.ok) {
      return null;
    }
    const text = (await res.text()).trim();
    if (text === '') {
      return null;
    }
    try {
      const parsed = JSON.parse(text) as { version?: string };
      return parsed.version ?? text;
    } catch {
      return text;
    }
  } catch {
    return null;
  }
}

// Version strings are release tags like "MatriX.152" or plain numbers; the
// trailing integer is the comparable part. Falls back to string inequality
// when no digits are found.
function trailingNumber(value: string): number | null {
  const match = value.match(/(\d+)(?!.*\d)/);
  return match === null ? null : Number(match[1]);
}

export function isNewerRelease(latest: string, current: string): boolean {
  if (latest === current) {
    return false;
  }
  const a = trailingNumber(latest);
  const b = trailingNumber(current);
  if (a !== null && b !== null) {
    return a > b;
  }
  return true;
}

export async function loadSeenVersion(): Promise<string | null> {
  // CodeRabbit PR #79: a rejected optional read must not stop the startup
  // release check - degrade to "nothing seen yet".
  let value: string | null;
  try {
    value = await AsyncStorage.getItem(SEEN_VERSION_KEY);
  } catch {
    return null;
  }
  return value === null || value.trim() === '' ? null : value.trim();
}

export async function saveSeenVersion(tag: string): Promise<void> {
  await AsyncStorage.setItem(SEEN_VERSION_KEY, tag);
}