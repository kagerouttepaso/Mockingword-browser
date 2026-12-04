import { MSG } from '../shared/messages.js';
import {
  buildAllowOriginCmdScript,
  buildAllowOriginCommand,
  buildResetOriginsCommand,
  HELPER_INSTALLER,
  HELPER_RELEASES,
  isLocalExtensionId,
  NATIVE_PERMISSION,
} from '../shared/native-settings.js';

const $ = (id) => document.getElementById(id);
const send = (type, extra) => chrome.runtime.sendMessage({ type, ...extra });
const number = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 1 });
const capacity = (bytes) => bytes >= 1e9 ? number.format(bytes / 1e9) + ' GB'
  : bytes >= 1e6 ? number.format(bytes / 1e6) + ' MB'
  : number.format(bytes) + ' バイト';

export function initNativeOptions() {
  const toggle = $('nativeHelper');
  const reload = $('native-reload');
  const check = $('native-check');
  const update = $('native-update');
  const notice = $('native-notice');
  const localBox = $('native-local-box');
  const localTitle = $('native-local-title');
  const localDesc = $('native-local-desc');
  const localDownload = $('native-local-download');
  const localCopy = $('native-local-copy');
  const localResetCopy = $('native-local-reset-copy');
  const extensionId = chrome.runtime.id;
  const isLocal = isLocalExtensionId(extensionId);
  let localReloadSuggested = false;
  let busy = false;
  let refresh = 0;

  async function render(result) {
    const sequence = ++refresh;
    result ??= await send(MSG.NATIVE_STATUS);
    if (sequence !== refresh || !result?.ok) return;
    $('native-section').hidden = !result.windows;
    toggle.checked = result.enabled && result.authorized;
    reload.hidden = !result.reloadRequired && !localReloadSuggested;
    reload.disabled = busy;
    check.disabled = !toggle.checked || result.reloadRequired || busy;
    const phases = {
      idle: result.helperVersion ? '接続確認済み（待機中）' : '接続を確認できます',
      connecting: '接続しています…',
      connected: '接続中',
      preparing: 'モデルを準備しています…',
      unavailable: '未導入、または接続できません',
    };
    const state = !result.enabled ? 'オフ（ブラウザー内で翻訳）'
      : !result.authorized ? '権限がありません（ブラウザー内で翻訳）'
      : result.reloadRequired ? '権限の反映待ち（再読み込みが必要です）'
      : phases[result.phase] ?? phases.idle;
    if ($('native-state').textContent !== state) $('native-state').textContent = state;
    $('native-detail').textContent = toggle.checked
      ? [result.helperVersion && 'バージョン ' + result.helperVersion, result.gpuName && 'GPU ' + result.gpuName].filter(Boolean).join(' · ')
      : '';
    $('native-route').textContent = result.runtime ? '実行経路　ネイティブ（Vulkan）' : '実行経路　ブラウザー内';
    $('native-reason').textContent = toggle.checked ? result.reason ?? '' : '';
    const progress = $('native-progress');
    progress.hidden = !toggle.checked || !result.progress;
    if (!progress.hidden) {
      progress.max = result.progress.total;
      progress.value = result.progress.loaded;
      $('native-progress-text').textContent = result.progress.model + ' を準備中（' + capacity(progress.value) + ' / ' + capacity(progress.max) + '）';
    } else {
      $('native-progress-text').textContent = '';
    }
    $('native-available').textContent = result.update ? '新しいバージョン ' + result.update + ' があります。' : '';
    $('native-update-row').hidden = !result.update;
    update.hidden = !result.update || !result.updater;
    update.disabled = busy;
    if (localBox) {
      localBox.hidden = !isLocal;
      if (isLocal) {
        const connected = Boolean(result.helperVersion);
        localTitle.textContent = connected ? 'ローカル読み込み版（接続許可済み）' : 'ローカル読み込み版を検出しました';
        localDesc.textContent = connected
          ? 'ID: ' + extensionId + ' はヘルパーに接続できます。開発を終えたらストア版のみへ戻せます。'
          : '通常インストールのヘルパーはストア版のみ許可しています（ID: ' + extensionId + '）。許可スクリプトを実行してから拡張機能を再読み込みしてください。';
        localDownload.hidden = connected;
        localCopy.hidden = connected;
        localResetCopy.hidden = !connected;
      }
    }
  }

  async function act(action) {
    if (busy) return;
    busy = true;
    toggle.disabled = check.disabled = update.disabled = true;
    notice.textContent = '';
    try {
      await action();
    } catch {
      notice.textContent = '操作を完了できませんでした。もう一度お試しください。';
    } finally {
      busy = false;
      toggle.disabled = false;
      await render().catch(() => {});
    }
  }

  toggle.onchange = () => act(async () => {
    if (toggle.checked) {
      const granted = await chrome.permissions.request(NATIVE_PERMISSION);
      await chrome.storage.local.set({ nativeHelper: granted });
      if (granted) {
        await render(await send(MSG.NATIVE_CHECK, { checkUpdates: false }));
      } else {
        notice.textContent = '権限が許可されなかったため、ブラウザー内で翻訳します。';
      }
    } else {
      await chrome.storage.local.set({ nativeHelper: false });
      await chrome.permissions.remove(NATIVE_PERMISSION);
    }
  });
  reload.onclick = () => chrome.runtime.reload();
  check.onclick = () => act(async () => {
    const result = await send(MSG.NATIVE_CHECK);
    await render(result);
    if (result?.updateError) notice.textContent = result.updateError;
  });
  update.onclick = () => act(async () => {
    const result = await send(MSG.NATIVE_UPDATE);
    notice.textContent = result?.ok ? 'アップデータを開きました。更新内容を確認してください。' : result?.error ?? 'アップデータを開けませんでした。';
  });
  if (localDownload) {
    localDownload.onclick = () => {
      const script = buildAllowOriginCmdScript(extensionId);
      if (!script) return;
      const url = URL.createObjectURL(new Blob([script], { type: 'text/plain;charset=ascii' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'allow-mockingword-local.cmd';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      localReloadSuggested = true;
      reload.hidden = false;
      notice.textContent = 'allow-mockingword-local.cmd をダウンロードしました。実行して許可した後、「今すぐ再読み込み」を押してください。';
    };
  }
  const copyText = async (text, done) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      notice.textContent = done;
    } catch {
      notice.textContent = 'クリップボードへコピーできませんでした。次のコマンドを実行してください：' + text;
    }
  };
  if (localCopy) {
    localCopy.onclick = () => {
      localReloadSuggested = true;
      reload.hidden = false;
      void copyText(
        buildAllowOriginCommand(extensionId),
        'PowerShell コマンドをコピーしました。実行後、「今すぐ再読み込み」を押してください。',
      );
    };
  }
  if (localResetCopy) {
    localResetCopy.onclick = () => {
      void copyText(
        buildResetOriginsCommand(),
        'ストア版のみに戻すコマンドをコピーしました。PowerShell で実行して拡張機能を再読み込みしてください。',
      );
    };
  }
  $('native-download').href = HELPER_INSTALLER;
  $('native-releases').href = HELPER_RELEASES;
  void render().catch(() => {});
  setInterval(() => { if (!document.hidden) void render().catch(() => {}); }, 1000);
}

let deleting = false;
let listing = 0;
export async function refreshModelFiles() {
  if (deleting) return;
  const sequence = ++listing;
  const rows = $('model-files');
  const output = $('model-files-status');
  try {
    const result = await send(MSG.MODEL_FILES);
    if (sequence !== listing || deleting) return;
    if (!result?.ok) throw new Error(result?.error);
    rows.replaceChildren();
    output.textContent = '';
    for (const model of result.models) {
      const item = document.createElement('div');
      item.className = 'tune-box';
      const label = document.createElement('span');
      label.textContent = model.name + '　' + capacity(model.bytes)
        + (model.complete ? '（保存済み）' : model.bytes ? '（取得途中）' : '（未取得）');
      const button = document.createElement('button');
      button.textContent = '削除';
      button.disabled = !model.bytes;
      button.setAttribute('aria-label', model.name + ' のブラウザー内モデルを削除');
      button.onclick = async () => {
        if (!confirm(model.name + ' をブラウザーから削除します。次にブラウザー内で使うときは再ダウンロードします。ネイティブヘルパーに保存したモデルは残ります。削除しますか？')) return;
        deleting = true;
        $('model-files-refresh').disabled = true;
        for (const control of rows.querySelectorAll('button')) control.disabled = true;
        output.textContent = 'モデルの使用が終わり次第、削除します…';
        let error;
        try {
          const response = await send(MSG.MODEL_DELETE, { model: model.name });
          if (!response?.ok) error = response?.error ?? 'モデルを削除できませんでした。';
        } catch {
          error = 'モデルを削除できませんでした。';
        }
        deleting = false;
        $('model-files-refresh').disabled = false;
        await refreshModelFiles();
        if (error) output.textContent = error;
      };
      item.append(label, button);
      rows.append(item);
    }
  } catch {
    if (sequence === listing && !deleting) output.textContent = 'ブラウザー内のモデルを確認できませんでした。';
  }
}
