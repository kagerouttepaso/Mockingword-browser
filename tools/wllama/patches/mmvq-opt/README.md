# Q4_K・Q6_K の MMVQ のロードと同期を減らす

デコード時に複数の入力列へ量子化済み重みを掛ける WebGPU の MMVQ が対象。wllama 4.0.0、llama.cpp `0b51bb2` の同梱パッチに重ねる。0.8B の 8 列では MMVQ に 7.68 ms/step かかり、重み 477 MB から求めた実効帯域は約 62 GB/s だった。この値には積和や同期の時間も含まれる。GPU のメモリー転送帯域やレジスタの spill を直接測った値ではない。

- **Q4_K** は重みの量子化値とヘッダーを、それぞれ 16 バイト整列の `vec4<u32>` で読む。同じ 32 ビット語内の二つの f16 スケールを取り出し、既存のビット配置でスケールと最小値を復元する。
- **Q6_K** は 2 バイトずれるブロックを、連続する五つの整列済み 32 ビット語から復元する。隣り合う 32 ビット語を共有してから上位・下位ビットを組み立てる。
- **subgroup reduction** では列ごとに部分和の領域を持ち、全列を同じ workgroup barrier で同期する。部分和の領域はアダプターの最小 subgroup サイズから求める。subgroup が使えない場合は workgroup reduction で計算する。

各 invocation が担当する 16 要素、`dot4I8Packed`、f32 の積和と reduction の加算順は維持する。workgroup サイズとグローバルバッファーの配分も同じで、16 列は既存の 8 列 × 2 バッチで処理する。8 列版では入力と累積値の配列が 4 列版の 2 倍になる。実際のレジスタ割当てやメモリー命令の低減量は GPU とブラウザーのコンパイラーに依存する。

Brave の NVIDIA WebGPU で、固定版のプリプロセッサが生成した WGSL を基準版と比較した。Q4_K・Q6_K の 1・4・8・16 列と、共通処理を通る Q5_K の 1・4 列を、subgroup reduction と workgroup reduction の両方で実行し、20 条件の出力ビットが一致した。部分 workgroup、先頭オフセット、Q6_K の両アラインメントを含む合成入力での確認。翻訳の一致および速度は実モデルでの比較で判定する。

## 通常版の候補をビルドする

```powershell
$groups = 'commands','sampling','matmul','result','prefill','matmul-h8','attn','prefill-m8','sampling-stable','adapter','cache-release'
$patches = ($groups | ForEach-Object { "tools/wllama/patches/$_" }) -join ','
node tools/wllama/build.mjs --variant baseline --patches "$patches,tools/wllama/patches/mmvq-opt"
node tools/wllama/build.mjs --variant baseline --patches $patches
```

1 件目は KV 解放と MMVQ の変更を含む。2 件目は KV 解放のみの比較用。成果物と適用順、各ファイルの SHA-256 は WORK に出力する build manifest を参照。
