export const NATIVE_PERMISSION = { permissions: ['nativeMessaging'] };
export const HELPER_RELEASES = 'https://github.com/kagerouttepaso/Mockingword-browser/releases';
export const HELPER_INSTALLER = HELPER_RELEASES + '/latest/download/MockingwordHelper-win-Setup.exe';
export const STORE_EXTENSION_ID = 'ncpkibiacmcngnnfeglekhnpbefdijmp';

const EXTENSION_ID_RE = /^[a-p]{32}$/;

/** Chrome ウェブストア版以外のローカル読み込み拡張 ID かどうかを判定する。 */
export function isLocalExtensionId(id) {
  return typeof id === 'string' && EXTENSION_ID_RE.test(id) && id !== STORE_EXTENSION_ID;
}

/** ローカル読み込み拡張をヘルパーへ許可する PowerShell コマンドを組み立てる。 */
export function buildAllowOriginCommand(id) {
  if (!isLocalExtensionId(id)) return null;
  return `& "$env:LOCALAPPDATA\\MockingwordHelper\\current\\MockingwordUpdater.exe" --allow-origin ${id}`;
}

/** 許可対象を Chrome ウェブストア版のみへ戻す PowerShell コマンドを返す。 */
export function buildResetOriginsCommand() {
  return '& "$env:LOCALAPPDATA\\MockingwordHelper\\current\\MockingwordUpdater.exe" --reset-origins';
}

/** クリック実行だけでローカル読み込み拡張を許可する Windows 用 .cmd スクリプトを組み立てる。 */
export function buildAllowOriginCmdScript(id) {
  if (!isLocalExtensionId(id)) return null;
  return [
    '@echo off',
    'setlocal',
    'set "UPDATER=%LOCALAPPDATA%\\MockingwordHelper\\current\\MockingwordUpdater.exe"',
    'if not exist "%UPDATER%" (',
    '  echo MockingwordHelper is not installed yet.',
    '  echo Install MockingwordHelper-win-Setup.exe first, then run this script again.',
    '  pause',
    '  exit /b 1',
    ')',
    `"%UPDATER%" --allow-origin ${id}`,
    '',
  ].join('\r\n');
}
