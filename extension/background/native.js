import { createNativeEngine, NativeError, parseHello } from '../core/native.js';
import { configureNative, nativeModelFiles, withBrowserReleased } from '../core/engine.js';
import { NATIVE_PERMISSION } from '../shared/native-settings.js';
import { openNativeConnection } from './native-connection.js';
import { checkNativeUpdate, nativeUpdateStatus } from './native-updates.js';
import { settings } from './config.js';

const HOST = 'com.mockingword.helper';
const BACKOFF = 'nativeHelperBackoff';
const CONNECTION_FAILURES = new Set(['timeout', 'disconnected', 'invalid_response', 'invalid_hello', 'fatal', 'unsupported_version']);
const reasons = {
  disconnected: 'ネイティブヘルパーに接続できませんでした。',
  disabled: 'ネイティブ実行の許可がありません。',
  reload_required: '権限を反映するには拡張機能の再読み込みが必要です。',
  timeout: 'ネイティブヘルパーから期限内に応答がありませんでした。',
  start_timeout: 'ネイティブヘルパーが期限内にモデルを読み込めませんでした。',
  invalid_hello: 'ネイティブヘルパーのプロトコルに対応していません。',
  capability_missing: 'ネイティブヘルパーに必要な機能がありません。',
  frame_limit: '翻訳要求がネイティブヘルパーの通信サイズ上限を超えました。',
  model_unavailable: 'ネイティブヘルパーでモデルを準備できませんでした。',
  runtime_changed: 'ネイティブヘルパーで使うモデルの設定が切り替わりました。',
  runtime_exited: 'ネイティブヘルパーの翻訳処理が終了しました。',
  busy: 'ネイティブヘルパーの同時実行数が上限に達しました。',
};

let connection;
let connecting;
let users = 0;
let generating = 0;
let revision = 0;
let platform;
let state = {};
let notifyTab = () => {};
let lastNoticeAt = 0;
let lastNoticeText = '';
let backoff = chrome.storage.session.get(BACKOFF).then((value) => value[BACKOFF], () => null);

function recordFailure() {
  backoff = backoff.then(async (previous) => {
    const delay = Math.min(300_000, (previous?.delay ?? 15_000) * 2);
    const next = { delay, until: Date.now() + delay };
    await chrome.storage.session.set({ [BACKOFF]: next }).catch(() => {});
    return next;
  });
}

function resetBackoff() {
  backoff = backoff.then(async (previous) => {
    if (previous) await chrome.storage.session.remove(BACKOFF).catch(() => {});
    return null;
  });
}

function reason(error) {
  return reasons[error?.code] ?? 'ネイティブヘルパーで翻訳できませんでした。';
}

async function permission() {
  platform ??= chrome.runtime.getPlatformInfo().then(({ os }) => os === 'win');
  return await platform && await chrome.permissions.contains(NATIVE_PERMISSION);
}

async function allowed() {
  return (await settings()).nativeHelper && await permission();
}

async function connect() {
  if (connection?.hello) return connection;
  connecting ??= (async () => {
    const generation = revision;
    if (!await allowed() || generation !== revision) throw new NativeError('disabled');
    const { idleMinutes } = await settings();
    if (generation !== revision) throw new NativeError('disabled');
    let port;
    if (typeof chrome.runtime.connectNative !== 'function') {
      throw new NativeError('reload_required');
    }
    try {
      port = chrome.runtime.connectNative(HOST);
    } catch {
      recordFailure();
      throw new NativeError('disconnected');
    }
    state = { ...state, phase: 'connecting', runtime: null };
    const current = openNativeConnection(port, (error) => {
      if (connection !== current) return;
      connection = null;
      state = { ...state, phase: CONNECTION_FAILURES.has(error.code) ? 'unavailable' : 'idle', runtime: null, progress: null };
      if (CONNECTION_FAILURES.has(error.code)) {
        state.reason = reason(error);
        recordFailure();
      }
    });
    connection = current;
    try {
      current.hello = parseHello(await current.request('hello', { idleMinutes }));
    } catch (error) {
      current.close(new NativeError(CONNECTION_FAILURES.has(error.code) ? error.code : 'invalid_hello'));
      throw error;
    }
    state = { phase: 'connected', helperVersion: current.hello.helperVersion,
      updater: current.hello.capabilities.has('update.open') };
    void checkNativeUpdate().catch(() => {});
    return current;
  })().finally(() => (connecting = null));
  return connecting;
}

function close(code = 'disabled') {
  revision++;
  connection?.close(new NativeError(code));
}

function sendTabNotice(text, force = false) {
  const next = text ?? '';
  const now = Date.now();
  if (!force && next === lastNoticeText) return;
  if (!force && next && now - lastNoticeAt < 300) return;
  lastNoticeText = next;
  lastNoticeAt = now;
  notifyTab(text);
}

function progressNotice(progress) {
  if (!progress?.total) return `ネイティブヘルパーで翻訳モデル（${progress?.model ?? ''}）を準備しています…`;
  const pct = Math.min(100, Math.floor((progress.loaded / progress.total) * 100));
  const mb = Math.round(progress.total / 1e6);
  return pct < 100
    ? `ネイティブヘルパーで翻訳モデル（${progress.model}、約${mb}MB）を準備しています… ${pct}%`
    : `ネイティブヘルパーで翻訳モデル（${progress.model}）を読み込んでいます…`;
}

function markLoad(model) {
  if (!state.runtime) {
    state = { ...state, phase: 'preparing' };
    sendTabNotice(model ? `ネイティブヘルパーで翻訳モデル（${model}）を準備しています…` : 'ネイティブヘルパーでモデルを準備しています…', true);
  }
}

const generate = createNativeEngine({
  connect, files: nativeModelFiles,
  withBrowserReleased: (signal, prepare) => withBrowserReleased(signal, () => {
    state = { ...state, phase: 'preparing', runtime: null, progress: null };
    return prepare();
  }),
  report: (progress) => {
    state = { ...state, phase: 'preparing', progress };
    sendTabNotice(progressNotice(progress));
  },
  prepared: (runtime) => {
    state = { ...state, phase: 'connected', runtime, progress: null };
    sendTabNotice(null, true);
  },
});

export function setUpNative(notify = () => {}) {
  notifyTab = notify;
  configureNative({
    close,
    reason(error) {
      const message = reason(error);
      state = { ...state, reason: message };
      return message;
    },
    async available() {
      return await permission().catch(() => false) && Date.now() >= ((await backoff)?.until ?? 0);
    },
    async complete(options, signal, partial) {
      users++;
      generating++;
      markLoad(options.model);
      try {
        const result = await generate(options, signal, partial);
        resetBackoff();
        state = { ...state, reason: null, runtimeFailure: false };
        return result;
      } catch (error) {
        if (!state.runtime) sendTabNotice(null, true);
        if (error.code === 'runtime_exited' || error.code === 'start_timeout') {
          state = { ...state, runtime: null };
          if (!state.runtimeFailure) {
            state.runtimeFailure = true;
            recordFailure();
          }
        }
        throw error;
      } finally {
        generating--;
        if (--users === 0) {
          state = { ...state, phase: connection?.hello ? 'connected' : state.phase, progress: null };
          sendTabNotice(null, true);
          void (connecting ?? Promise.resolve()).then(closeWhenIdle, () => {});
        }
      }
    },
  });
  chrome.permissions.onRemoved.addListener(({ permissions }) => {
    if (permissions?.includes('nativeMessaging')) close();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.nativeHelper?.newValue === false) close();
    if (area === 'sync' && changes.idleMinutes && connection?.hello) {
      const current = connection;
      void settings().then(({ idleMinutes }) => current.request('configure', { idleMinutes })).catch(() => {});
    }
  });
}

export function nativeModelStatus() {
  return { nativeRuntime: state.runtime ?? null, nativeLoading: generating > 0 && !state.runtime };
}

export async function nativeStatus() {
  const enabled = (await settings()).nativeHelper;
  const authorized = await permission();
  const reloadRequired = enabled && authorized && typeof chrome.runtime.connectNative !== 'function';
  return {
    ok: true, windows: await platform, enabled, authorized, reloadRequired,
    ...state,
    gpuName: state.runtime?.gpuName,
    update: enabled && authorized && !reloadRequired ? await nativeUpdateStatus(state.helperVersion) : null,
  };
}

// 設定画面からの操作でだけ、新しく接続してインストール状態を調べる。
function closeWhenIdle() {
  if (!users && connection?.hello && !state.runtime) close('idle');
}

export async function checkNative(force) {
  users++;
  try {
    if (!await allowed()) throw new NativeError('disabled');
    await connect();
  } catch (error) {
    state = { ...state, phase: 'unavailable', reason: reason(error) };
    return { ...await nativeStatus(), checked: false };
  } finally {
    users--;
    closeWhenIdle();
  }
  const update = await checkNativeUpdate(force);
  if (await allowed()) state = { ...state, reason: null };
  return { ...await nativeStatus(), checked: true, updateError: update.error };
}

export async function openNativeUpdate() {
  users++;
  try {
    if (!await allowed()) throw new NativeError('disabled');
    const current = await connect();
    if (!current.hello.capabilities.has('update.open')) throw new NativeError('capability_missing');
    await current.request('update.open', {});
    return { ok: true };
  } catch (error) {
    return { ok: false, error: reason(error) };
  } finally {
    users--;
    closeWhenIdle();
  }
}
