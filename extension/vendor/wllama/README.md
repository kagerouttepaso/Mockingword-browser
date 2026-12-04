# wllama（同梱）

ブラウザーの中で llama.cpp を動かすライブラリ。拡張機能のOffscreen Document（`offscreen/offscreen.html`）が使う。固定版へ性能改善パッチを重ねた自前ビルド（通常版）を同梱している。

## 現在のファイルと差し替え状態

現在の JS・WASM は、下表の13フォルダー19パッチを固定版へ重ねた通常版（artifactId `baseline-candidate-42510c6f902c`、入力 hash `bc9d2262f87ede801559dd0d5d4a37e87fb8faef777f10f2c5f365bc76fd0a9d`）。

| ファイル | SHA-256 |
| --- | --- |
| `index.js` | `64252126d3fb37ebac8942b4e957cf446ca87fa4523921bd6b4a302065e12dc8` |
| `wasm/wllama.wasm` | `6f29c1110340d622be7ca7d1a66a5e4da23a04ef41b6f52a593f9f61aa931746` |

作り直すときは、拡張のフォルダーの1つ上（リポジトリ直下）で次を実行し、出力された成果物の2ファイルを一緒に差し替える。

```powershell
node tools/wllama/build.mjs --variant baseline --patches tools/wllama/patches/commands,tools/wllama/patches/sampling,tools/wllama/patches/matmul,tools/wllama/patches/result,tools/wllama/patches/prefill,tools/wllama/patches/matmul-h8,tools/wllama/patches/attn,tools/wllama/patches/prefill-m8,tools/wllama/patches/sampling-stable,tools/wllama/patches/adapter,tools/wllama/patches/cache-release,tools/wllama/patches/mmvq-opt,tools/wllama/patches/prefill-dp4a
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
| cache-release | `0001-release-uncached-slots.patch` | `cache_prompt: false` の要求が完了した時点で KV を解放し、後続の `prompt_save()` による GPU→ホスト読み戻しを省く（N10） |
| mmvq-opt | `0001-reduce-k-quant-loads-and-barriers.patch` | decode の Q4_K を16バイト単位で読み込み、Q6_K は隣接ロードを共有し、subgroup reduction の workgroup barrier を全列1回にまとめる（A3） |
| prefill-dp4a | `0001-use-q8-dot-product-for-q4-k-prefill.patch` | `packed_4x8_integer_dot_product` 対応 GPU で、prefill の Q4_K 行列積に Q8 活性量子化＋`dot4I8Packed` を使う（非対応 GPU と Q6_K は既存経路へフォールバック、A2） |

H6 の `samplers: ["temperature"]` は offscreen の要求設定として採用する。`attn`（H5）は修正・再計測後の採用版を含む。`cpu`・`cache`・計測用 `profile` もこの採用一覧には含めず、採否は各実験で確定する。

## 要求の適用条件

offscreen は温度0に固定した翻訳へ `backend_sampling: true`・`backend_sampling_token_only: true`・`samplers: ["temperature"]` を渡す。ページ・選択範囲・テキスト翻訳とも同じ生成経路を使う。

上流版でも `backend_sampling` と `samplers` は有効。`backend_sampling_token_only` は配布版の schema に無く、未知の項目として無視される。追加項目は JS で JSON へ渡され、固定版の [server schema](https://github.com/ggml-org/llama.cpp/blob/0b51bb2fed322bc884f96f98db340e2b0f6ea176/tools/server/server-schema.cpp) が登録した項目だけを評価する。token-only の効果には sampling パッチを含む自前 WASM が必要。

## ライセンスと更新

wllama・llama.cpp、および参照・移植した sakutto の部分は MIT License。出典と各ライセンス本文は [tools/wllama/licenses](../../../tools/wllama/licenses/README.md) にある。元の著作権表示と許諾文を保持する。

更新時は固定入力・順序付きパッチ一覧から通常版を作り、同じ build manifest の `index.js` と `wasm/wllama.wasm` を一緒に差し替える。profile・profile-gpu の計測版を同梱しない。manifest の成果物 hash と実ファイルを照合し、この README と `docs/変更履歴.md` を更新して、通しの試験を変更の区切りの最後に1回行う。

PLaMo Community Licenseの同梱のコピーは、公式pfnet/plamo-3-translate-0.8bのcommit `8b4d42855622093e610ba9b90c2d2b59f8d5c15d` のLICENSE/ja・LICENSE/enから取得（2026-11-15）。
