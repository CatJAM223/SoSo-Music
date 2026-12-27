const DOWNLOAD_ON_LIKE_KEY = 'soso_download_on_like';

function readDownloadOnLike(): boolean {
  try {
    return localStorage.getItem(DOWNLOAD_ON_LIKE_KEY) === 'true';
  } catch {
    return false;
  }
}

let downloadOnLike = readDownloadOnLike();

export function getDownloadOnLike(): boolean {
  return downloadOnLike;
}

export function setDownloadOnLike(enabled: boolean): void {
  downloadOnLike = enabled;
  try {
    localStorage.setItem(DOWNLOAD_ON_LIKE_KEY, String(enabled));
  } catch {}
}
