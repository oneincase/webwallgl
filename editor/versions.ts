import type { SaveFile } from "./save";
export type Version = { id: string; title: string; date: number; auto: boolean; bytes: number; image: Blob | null; slot: string };
function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open("wwgl-versions", 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("index");
      r.result.createObjectStore("files");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function transaction<T>(run: (tx: IDBTransaction) => () => T, write = false) {
  const db = await database();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(["index", "files"], write ? "readwrite" : "readonly");
      tx.onabort = () => reject(tx.error);
      try {
        const done = run(tx);
        tx.oncomplete = () => resolve(done());
      } catch (e) {
        tx.abort();
        reject(e);
      }
    });
  } finally {
    db.close();
  }
}
export function versions() {
  return transaction((tx) => {
    const r = tx.objectStore("index").getAll();
    return () => (r.result as Version[]).sort((a, b) => b.date - a.date);
  });
}
export function readVersion(id: string) {
  return transaction((tx) => {
    const r = tx.objectStore("files").get(id);
    return () => r.result as SaveFile[] | undefined;
  });
}
export function removeVersion(id: string) {
  return transaction((tx) => {
    for (const name of ["index", "files"]) tx.objectStore(name).delete(id);
    return () => {};
  }, true);
}
export async function saveVersion(slot: string, title: string, files: SaveFile[], image: Blob | null, auto = false) {
  const bytes = files.reduce((n, f) => n + f.data.byteLength, 0);
  if (auto && bytes > 64 * 1024 * 1024) return;
  const meta: Version = { id: crypto.randomUUID(), title, date: Date.now(), auto, bytes, image, slot };
  return transaction((tx) => {
    const index = tx.objectStore("index"),
      data = tx.objectStore("files");
    const r = index.getAll();
    r.onsuccess = () => {
      const recent = (r.result as Version[]).filter((v) => v.auto).sort((a, b) => b.date - a.date);
      if (auto && recent.some((v) => v.slot === slot && meta.date - v.date < 300000)) return;
      if (auto) {
        let total = bytes;
        for (const [i, v] of recent.entries()) {
          if (i >= 9 || (total += v.bytes) > 256 * 1024 * 1024) {
            index.delete(v.id);
            data.delete(v.id);
          }
        }
      }
      index.add(meta, meta.id);
      data.add(files, meta.id);
    };
    return () => {};
  }, true);
}
