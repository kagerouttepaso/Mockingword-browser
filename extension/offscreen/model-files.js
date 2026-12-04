import { MODEL_CHUNK_SIZE, MODELS } from '../shared/models.js';

function model(name) {
  if (!Object.hasOwn(MODELS, name)) throw new Error('指定された翻訳モデルはありません。');
  return MODELS[name];
}

export function modelFiles(cache) {
  async function list() {
    const models = await Promise.all(Object.values(MODELS).map(async ({ name, url, size }) => {
      const key = await cache.getNameFromURL(url);
      const bytes = Math.max(0, await cache.getSize(key));
      const metadata = bytes === size ? await cache.readMetadata(key) : null;
      return { name, bytes, complete: metadata?.originalURL === url && metadata.originalSize === size };
    }));
    return { ok: true, models };
  }

  return {
    list,
    async remove(name) {
      await cache.delete(model(name).url);
      return list();
    },
    async read(name, offset, size) {
      const entry = model(name);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size)
          || size < 1 || size > MODEL_CHUNK_SIZE || offset + size > entry.size) {
        throw new Error('読み取る範囲が正しくありません。');
      }
      const file = await cache.open(entry.url);
      if (file?.size !== entry.size) return { ok: false };
      const chunk = new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
      let binary = '';
      for (let i = 0; i < chunk.length; i += 8192) binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
      return { ok: true, bytes: btoa(binary) };
    },
  };
}
