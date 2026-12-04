# wllama（同梱）

ブラウザーの中で llama.cpp を動かすライブラリ。拡張機能のOffscreen Document（`offscreen/offscreen.html`）が使う。固定版へ性能改善パッチを重ねた自前ビルド（通常版）を同梱している。

## 現在のファイルと差し替え状態

現在の JS・WASM は、下表の10フォルダー16パッチを固定版へ重ねた通常版（artifactId `baseline-candidate-f2109d559dc6`、入力 hash `3df206b80d12fc8cf06cc257e8f6042004d8ca214ff46e46280c8b898be9fa74`）。

| ファイル | SHA-256 |
| --- | --- |
| `index.js` | `886d591bb7ec65fa2fdfb223dfe4ac8834a621a17fdea0eebbae2445f848be09` |
| `wasm/wllama.wasm` | `c641af0e005ed7b0844d44a8730aaf3c5fe073b9e57455813eaf9aa6cf7a1491` |

2026-12-04 に同じ入力 hash で `--rebuild --clean` を実行した。JS はバンドルキャッシュを再利用して一致した。WASM は再コンパイル後の SHA-256 が `a8c44982f6700e511ea0e244016329dddebff28c78571a6df14850876f7e3d9d` になった。差は code セクションの3関数（`llama_context::graph_reserve`、`server_decision_context::fill_task_joint`、`llama_kv_cache::state_read_meta`）の命令列113バイトに限られた。命令列が変わる要因は特定できていない。同梱には、速度と訳を検証した表の2ファイルを使用した。

作り直すときは、拡張のフォルダーの1つ上（リポジトリ直下）で次を実行し、出力された成果物の2ファイルを一緒に差し替える。

```powershell
node tools/wllama/build.mjs --variant baseline --patches tools/wllama/patches/commands,tools/wllama/patches/sampling,tools/wllama/patches/matmul,tools/wllama/patches/result,tools/wllama/patches/prefill,tools/wllama/patches/matmul-h8,tools/wllama/patches/attn,tools/wllama/patches/prefill-m8,tools/wllama/patches/sampling-stable,tools/wllama/patches/adapter
```

## 自前ビルドの固定入力

| 部品 | 版 |
| --- | --- |
| wllama | [ngxson/wllama](https://github.com/ngxson/wllama) 4.0.0、commit `2944227fdf911c04434ee28ca5a3d406eeddea96` |
| llama.cpp | [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp)、commit `0b51bb2fed322bc884f96f98db340e2b0f6ea176` |
| ツールチェーン・依存関係 | `tools/wllama/pins.json` の digest・hash で固定 |
| 作り方・出力 | [ビルドと計測](../../../docs/08_wllamaビルドと計測.md)。成果物と build manifest はリポジトリ外の WORK に出す |

4.0.0 の採用時の速度・訳の比較は [高速化の検算と次の案](../../../docs/10_高速化の検算と次の案.md#wllama-400-への更新2026-12-04) に記録した。

## 採用パッチ

下表は採用した変更の一覧。最終成果物へ適用した順序と各パッチの hash は build manifest で確定する。効果と採否の根拠は [性能の仮説検証](../../../docs/09_性能の仮説検証.md) に集約する。

| ディレクトリ（`tools/wllama/patches/`） | ファイル | 役割 |
| --- | --- | --- |
| commands | `0001-reuse-bind-groups.patch`、`0002-batch-parameter-uploads.patch`、`0003-skip-redundant-queue-waits.patch` | bind group の再利用、引数の一括書き込み、重複するキュー待ちの省略 |
| sampling | `0001-webgpu-argmax-first.patch`、`0002-token-only-output.patch`、`0003-batch-token-read.patch` | argmax の同点規則、条件を満たす翻訳の token-only 出力と一括取得 |
| matmul | `0001-batch-mmvq-columns.patch` | 複数列の decode を MMVQ で計算 |
| result | `0001-drain-results-before-decode.patch` | 完了した結果を次の decode より先に返す |
| prefill | `0001-widen-kquant-register-tiles.patch` | 原文読み込み時の行列積のタイル拡大 |
| matmul-h8 | `0002-share-weights-across-eight-columns.patch`、`0003-limit-wide-mmvq-workgroup.patch` | 8列で重みを共有し、広い MMVQ の workgroup を調整。2パッチを一緒に採用 |
| attn | `0001-skip-masked-prefill-tiles.patch` | 原文読み込み時の attention で、全行が mask されたタイルを読み込み前に飛ばす |
| prefill-m8 | `0001-widen-kquant-thread-tile.patch` | 原文読み込み時の Q4_K/Q6_K の行列積で、1スレッドの受け持ちを 4×8 から 8×8 へ広げる（共有メモリー16KB、GPU名では分けない） |
| sampling-stable | `0001-keep-token-only-slot-samplers.patch` | 温度0の翻訳の sampler を全スロットへ最初に付けて保持し、バッチの開始・終了ごとの計算グラフの取り直し（reserve）をなくす（N1） |
| adapter | `0001-select-adapter-retry-device-probe.patch`、`0002-probe-backend-without-model.patch` | GPU を3通りの `powerPreference` で求めて shader-f16 を持つものを使い、デバイスの取得を再試行し、検算が合わなければ GPU を使わない。結果を拡張機能へ1行で報告する（sakutto 0007 の移植）。モデルなしで推論エンジンを起動して報告を受け取る `probeBackend()` を足す |

H6 の `samplers: ["temperature"]` は offscreen の要求設定として採用する。`attn`（H5）は修正・再計測後の採用版を含む。`cpu`・`cache`・計測用 `profile` もこの採用一覧には含めず、採否は各実験で確定する。

## 要求の適用条件

offscreen は温度0に固定した翻訳へ `backend_sampling: true`・`backend_sampling_token_only: true`・`samplers: ["temperature"]` を渡す。ページ・選択範囲・テキスト翻訳とも同じ生成経路を使う。

上流版でも `backend_sampling` と `samplers` は有効。`backend_sampling_token_only` は配布版の schema に無く、未知の項目として無視される。追加項目は JS で JSON へ渡され、固定版の [server schema](https://github.com/ggml-org/llama.cpp/blob/0b51bb2fed322bc884f96f98db340e2b0f6ea176/tools/server/server-schema.cpp) が登録した項目だけを評価する。token-only の効果には sampling パッチを含む自前 WASM が必要。

## ライセンスと更新

wllama・llama.cpp、および参照・移植した sakutto の部分は MIT License。出典と各ライセンス本文は [tools/wllama/licenses](../../../tools/wllama/licenses/README.md) にある。元の著作権表示と許諾文を保持する。

更新時は固定入力・順序付きパッチ一覧から通常版を作り、同じ build manifest の `index.js` と `wasm/wllama.wasm` を一緒に差し替える。profile・profile-gpu の計測版を同梱しない。manifest の成果物 hash と実ファイルを照合し、この README と `docs/変更履歴.md` を更新して、通しの試験を変更の区切りの最後に1回行う。

PLaMo Community Licenseの同梱のコピーは、公式pfnet/plamo-3-translate-0.8bのcommit `8b4d42855622093e610ba9b90c2d2b59f8d5c15d` のLICENSE/ja・LICENSE/enから取得（2026-11-15）。
