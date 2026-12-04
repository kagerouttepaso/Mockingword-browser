// ツールバーのボタンを押したときのメニュー。ページの翻訳・表示の切り替え・テキスト翻訳・モデルの切り替えと解放・設定。
// ページへの差し込みはService Workerが行う（メニューを開いたタブには activeTab の権限が付く）。
import { DEFAULTS, MODEL_LABELS, describeStatus } from '../shared/settings.js';
import { MSG } from '../shared/messages.js';

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const send = (message) => chrome.runtime.sendMessage(message);

/** ブラウザーの内部ページ（brave:// など）や拡張機能のページは訳せない。内蔵ビューアで表示している PDF などは、選んだ文章だけ訳せる。 */
const kind = tab?.id != null ? await send({ type: MSG.PAGE_KIND, tabId: tab.id }).catch(() => null) : null;
const viewer = !!kind?.viewer;
const translatable = !viewer && /^(https?|file):/.test(tab?.url ?? '');
for (const button of document.querySelectorAll('#page, [data-show]')) button.disabled = !translatable;
// 内蔵ビューアの PDF は、PDF翻訳のページで訳す（docs/12_PDFの翻訳.md）。
if (kind?.pdf) {
  document.getElementById('page').disabled = false;
  document.getElementById('page').textContent = 'このPDFを訳す（Alt+T）';
} else if (viewer) document.getElementById('page').textContent = 'PDFなどは文章を選んで右クリックで訳せます';
else if (!translatable) document.getElementById('page').textContent = 'このページは訳せません';

// 訳しているページなら、メインのボタンを「元のページに戻す」にする（ページ側の部品が無ければ訳していない）。
const translating = translatable && (await chrome.tabs.sendMessage(tab.id, { type: MSG.GET_STATE }).then((r) => r?.translating, () => false));
const pageButton = document.getElementById('page');
if (translating) pageButton.textContent = '翻訳をやめて元のページに戻す';
pageButton.onclick = async () => {
  await send({ type: MSG.PAGE_ACTION, tabId: tab.id, action: translating ? 'stop' : 'toggle' });
  window.close();
};
for (const button of document.querySelectorAll('[data-show]')) {
  button.onclick = async () => {
    await send({ type: MSG.PAGE_ACTION, tabId: tab.id, action: button.dataset.show });
    window.close();
  };
}
document.getElementById('text').onclick = async () => {
  await send({ type: MSG.OPEN_TEXT });
  window.close();
};
// 手元の PDF ファイル（file:// で開いた PDF を含む）は、PDF翻訳のページでファイルを選んで訳す。
document.getElementById('pdf-file').onclick = async () => {
  await chrome.tabs.create({ url: chrome.runtime.getURL('ui/pdf.html') });
  window.close();
};
document.getElementById('options').onclick = () => {
  chrome.runtime.openOptionsPage();
  window.close();
};

const model = document.getElementById('model');
for (const [value, label] of Object.entries(MODEL_LABELS)) model.append(new Option(label, value));
model.value = (await chrome.storage.sync.get(DEFAULTS)).model;
model.onchange = async () => {
  // 訳したページなら新しいモデルで訳し直す。
  await send({ type: MSG.SWITCH_MODEL, model: model.value, tabId: translatable ? tab.id : null });
  render();
};

const unload = document.getElementById('unload');
unload.onclick = async () => {
  unload.disabled = true;
  await send({ type: MSG.UNLOAD });
  render();
};

async function render() {
  const s = await send({ type: MSG.STATUS });
  document.getElementById('status').textContent = describeStatus(s);
  const native = await send({ type: MSG.NATIVE_STATUS }).catch(() => null);
  const update = document.getElementById('native-update-available');
  update.hidden = !native?.update;
  update.textContent = native?.update ? 'ネイティブヘルパーの更新があります（' + native.update + '）。設定から更新できます。' : '';
  unload.disabled = !s?.loaded && !s?.loading && !native?.runtime && native?.phase !== 'preparing';
}
render();
