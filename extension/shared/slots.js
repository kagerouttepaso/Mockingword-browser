// 読み込んだモデルごとに、生成の同時実行数と空き待ちを管理する。

export function createSlots(total) {
  let active = 0;
  let activePages = 0;
  let closed = null;
  const waiting = [];

  function dispatch() {
    while (active < total && waiting.length) {
      // ページ翻訳で残り1本を使わず、選択範囲・テキスト翻訳は空き枠を使える。
      const index = waiting.findIndex((w) => !w.pageBatch || activePages < total - 1);
      if (index === -1) break;
      const [next] = waiting.splice(index, 1);
      next.cleanup();
      active++;
      if (next.pageBatch) activePages++;
      next.resolve(() => {
        active--;
        if (next.pageBatch) activePages--;
        dispatch();
      });
    }
  }

  return {
    acquire(pageBatch, signal) {
      if (signal.aborted) return Promise.resolve(null);
      if (closed) return Promise.reject(closed);
      return new Promise((resolve, reject) => {
        const abort = () => {
          waiting.splice(waiting.indexOf(waiter), 1);
          waiter.cleanup();
          resolve(null);
        };
        const waiter = { pageBatch, resolve, reject, cleanup: () => signal.removeEventListener('abort', abort) };
        waiting.push(waiter);
        signal.addEventListener('abort', abort);
        dispatch();
      });
    },
    close(error) {
      closed = error;
      for (const waiter of waiting.splice(0)) {
        waiter.cleanup();
        waiter.reject(error);
      }
    },
  };
}
