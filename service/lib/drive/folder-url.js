const ID_RE = /^[A-Za-z0-9_-]{10,}$/;

/**
 * Parse a pasted Google Drive folder URL (or bare folder ID).
 * Returns { folderId, resourceKey } or throws a descriptive error.
 */
export function parseFolderUrl(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('Paste a Google Drive folder link');
  if (ID_RE.test(text)) return { folderId: text, resourceKey: null };
  let url;
  try { url = new URL(text); } catch { throw new Error('That is not a valid URL'); }
  if (url.protocol !== 'https:' || !/^(drive|docs)\.google\.com$/.test(url.hostname)) {
    throw new Error('Only https://drive.google.com folder links are supported');
  }
  const resourceKey = url.searchParams.get('resourcekey') || url.searchParams.get('resourceKey') || null;
  let folderId = null;
  const m = url.pathname.match(/\/folders\/([A-Za-z0-9_-]+)/);
  if (m) folderId = m[1];
  else if (url.pathname === '/open' && url.searchParams.get('id')) folderId = url.searchParams.get('id');
  if (!folderId || !ID_RE.test(folderId)) throw new Error('Could not find a folder ID in that link');
  return { folderId, resourceKey };
}

export function folderWebUrl(folderId, resourceKey) {
  const base = `https://drive.google.com/drive/folders/${folderId}`;
  return resourceKey ? `${base}?resourcekey=${encodeURIComponent(resourceKey)}` : base;
}
