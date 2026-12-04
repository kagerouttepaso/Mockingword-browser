# Mockingword のネイティブヘルパー

Windows で「ネイティブ実行」を有効にしたとき、同じ PC の Vulkan GPU で翻訳します。ブラウザー拡張とは別にインストールします。

## 利用する

1. 公式の配布ページから Windows 用のインストーラーと、対応する SHA-256 ファイルを取得します。[Mockingword の公式配布ページ](https://github.com/kagerouttepaso/Mockingword-browser/releases)
2. PowerShell で `Get-FileHash .\MockingwordHelper-win-Setup.exe -Algorithm SHA256` を実行し、`Hash` が公開された SHA-256 と一致することを確認します。
3. インストーラーを開きます。このインストーラーは署名なしで配布するため、SmartScreen の警告が出る場合があります。実行する場合は「詳細情報」から「実行」を選びます。組織のポリシーで実行できない場合は、拡張機能のブラウザー内翻訳を利用できます。
4. 拡張機能の設定で「ネイティブ実行」を有効にします。更新するときは、同じ設定画面から「更新を開始」を選び、開いたアップデータで対象の版を確認します。

Chrome、Brave、Edge の登録は、インストール時に現在の Windows ユーザーに対して行います。Vulkan GPU でモデルを読み込めないときはブラウザー内で翻訳します。

ヘルパーが取得したモデルは `%LOCALAPPDATA%\MockingwordHelper\models` に保存します。更新時はモデルを引き継ぎ、アンインストール時はヘルパーと一緒に削除します。ブラウザー内に保存したモデルは引き続き翻訳に使え、ヘルパーを再インストールしたときにコピーできます。

## 開発・発行

.NET 10 SDK と、Visual Studio の C++ x64 ビルドツールおよび Windows SDK を用意します。Visual Studio の開発者用 PowerShell で、リポジトリ直下から実行します。

```powershell
$dotnet = "$env:LOCALAPPDATA/Microsoft/dotnet/dotnet.exe" # SDK をインストールした場所に合わせる
& $dotnet test native-helper/MockingwordHelper.sln
& $dotnet publish native-helper/Mockingword.Hosting -c Release -r win-x64 -p:PublishAot=true -o dist/native-aot/hosting
& $dotnet publish native-helper/Mockingword.Installer -c Release -r win-x64 -p:PublishAot=true -o dist/native-aot/installer
```

`MockingwordHelper.exe` が Native Messaging を受け付け、`MockingwordUpdater.exe` がインストール時のブラウザー登録と更新を担当します。両方を Native AOT で発行します。プロトコル、モデル保存、Vulkan 版サーバーの起動・推論はそれぞれ別プロジェクトです。[ネイティブヘルパーの設計](../docs/14_ネイティブヘルパー.md)

### ローカルの拡張機能から接続する

通常インストールでは Chrome ウェブストア版だけが接続できます。ローカルのフォルダーから読み込んだ拡張機能を試す場合は、`brave://extensions` などの拡張機能管理画面でデベロッパー モードをオンにし、対象の拡張機能の ID を確認します。

```powershell
$updater = "$env:LOCALAPPDATA\MockingwordHelper\current\MockingwordUpdater.exe"
Start-Process -FilePath $updater -ArgumentList '--allow-origin', '<32文字の拡張 ID>' -Wait
```

拡張機能を再読み込みし、設定の「ネイティブ実行」で接続を確認します。追加した ID はヘルパーを更新しても引き継ぎます。開発を終えたら、同じアップデータを `--reset-origins` で起動し、ストア版だけを許可する設定に戻します。接続済みの開発版を再読み込みすると、新しい許可リストが適用されます。

## Velopack で梱包する

Velopack CLI 1.2.161 と、llama.cpp `b12144` の Windows x64 Vulkan ビルドおよび同じタグを含む Git リポジトリを用意します。ビルドディレクトリには `LICENSE-LLVM-OpenMP` を含めます。

```powershell
& $dotnet tool install vpk --version 1.2.161 --tool-path dist/native-tools
./native-helper/package.ps1 -DotNet $dotnet -Vpk ./dist/native-tools/vpk.exe `
  -LlamaDir '<Vulkan ビルドのディレクトリ>' -LlamaSource '<llama.cpp の Git リポジトリ>'
```

既定の出力先は `dist/native-helper` です。Windows ユーザー単位のインストーラー、Velopack の安定版用フィードと更新パッケージ、配布ファイルの SHA-256 が生成されます。パッケージ内の `llama/SHA256SUMS.txt` で同梱したビルドとファイルのハッシュを確認できます。Vulkan のローダーは GPU ドライバーが提供し、Visual C++ ランタイムが必要な環境では Velopack がセットアップ時に導入します。
