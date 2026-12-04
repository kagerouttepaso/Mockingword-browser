// GitHub Releases の安定版から Velopack の Windows 用フィードを探す。
import { HELPER_RELEASES } from '../shared/native-settings.js';

const CACHE_KEY = 'nativeHelperUpdate';
const api = HELPER_RELEASES.replace('https://github.com/', 'https://api.github.com/repos/');
let checking;

function stableVersion(version) {
  return /^\d+(\.\d+){2,3}$/.test(version ?? '') ? version : null;
}

export function newerVersion(candidate, installed) {
  if (!stableVersion(candidate) || !stableVersion(installed)) return false;
  const a = candidate.split('.').map(Number);
  const b = installed.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff > 0;
  }
  return false;
}

async function getJson(url, signal) {
  const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
  if (!response.ok) throw new Error('ヘルパーの更新を確認できませんでした。');
  return response.json();
}

export function checkNativeUpdate(force = false) {
  checking ??= (async () => {
    const { [CACHE_KEY]: cached } = await chrome.storage.local.get(CACHE_KEY);
    if (!force && Date.now() - (cached?.checkedAt ?? 0) < 86_400_000) return cached;
    const result = { checkedAt: Date.now(), version: cached?.version ?? null };
    try {
      const signal = AbortSignal.timeout(10_000);
      const releases = await getJson(api + '?per_page=30', signal);
      const feed = releases.filter((release) => !release.draft && !release.prerelease)
        .flatMap((release) => release.assets)
        .find((asset) => /^releases\.(?:win(?:-x64)?|stable)\.json$/.test(asset.name)
          && asset.browser_download_url?.startsWith(HELPER_RELEASES + '/download/'));
      result.version = null;
      if (feed) {
        const { Assets } = await getJson(feed.browser_download_url, signal);
        for (const asset of Assets) {
          const version = stableVersion(asset.Version);
          if (asset.Type === 'Full' && version && (!result.version || newerVersion(version, result.version))) result.version = version;
        }
      }
    } catch {
      result.version = cached?.version ?? null;
      result.error = 'ヘルパーの更新を確認できませんでした。';
    }
    await chrome.storage.local.set({ [CACHE_KEY]: result });
    return result;
  })().finally(() => (checking = null));
  return checking;
}

export async function nativeUpdateStatus(installed) {
  const { [CACHE_KEY]: update } = await chrome.storage.local.get(CACHE_KEY);
  return newerVersion(update?.version, installed) ? update.version : null;
}
