// 自建图片缓存：不再借 RBQ 的 IndexedDB 库。
// 只做一件事——把生成的图片字节按 cacheId 存住，刷新后卡片能重建。
// 记录里不放 base64（一张 1216x832 的 PNG 有 1.2MB，base64 会撑爆 chat 存档）。

const DB_NAME = 'tt-agent-draw-cache';
const DB_VER = 1;
const STORE = 'images';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('打开图片缓存库失败'));
  });
  return dbPromise;
}

function tx(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let out = null;
    try {
      out = fn(store);
    } catch (err) {
      reject(err);
      return;
    }
    t.oncomplete = () => resolve(out && 'result' in out ? out.result : out);
    t.onerror = () => reject(t.error || new Error('图片缓存事务失败'));
    t.onabort = () => reject(t.error || new Error('图片缓存事务中断'));
  }));
}

export async function putImage(record) {
  if (!record || !record.id) return null;
  await tx('readwrite', (store) => store.put(record));
  return record;
}

export async function getImage(id) {
  if (!id) return null;
  const req = await tx('readonly', (store) => store.get(String(id)));
  return req || null;
}

export async function deleteImage(id) {
  if (!id) return false;
  await tx('readwrite', (store) => store.delete(String(id)));
  return true;
}

export async function listImageIds() {
  const keys = await tx('readonly', (store) => store.getAllKeys());
  return Array.isArray(keys) ? keys.map(String) : [];
}

/** 缩略图：卡片列表与画风打样只看小图，别把 1MB 原图塞进 DOM。 */
export async function makeThumb(blob, maxSide = 384, quality = 0.8) {
  if (!(blob instanceof Blob)) return null;
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    if (typeof bitmap.close === 'function') bitmap.close();
    return await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/webp', quality));
  } catch (err) {
    console.warn('[tt-agent-draw] 生成缩略图失败', err);
    return null;
  }
}

export function newCacheId() {
  return 'ttad-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}
