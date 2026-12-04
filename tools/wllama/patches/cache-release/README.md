# キャッシュ無効の要求が完了したときに KV を解放する

`cache_prompt: false` を指定した要求は、スロットを解放するときに `prompt_clear()` で KV セルとプロンプトを解放する。その後に別の要求が idle スロットの状態を保存しようとしても、`prompt_save()` はトークン数が 0 のため GPU から読み戻さずに戻る。モデルが確保する KV バッファーのサイズは変わらない。

現行の拡張では速度の自動調整が `cache_prompt: false` を渡す。通常のページ翻訳ではサーバーの既定の `cache_prompt: true` が使われる。両条件を比較する場合は、要求の設定も記録する。

旧 `cache/0002-release-uncached-slots.patch` のハンクは wllama 4.0.0 の llama.cpp `0b51bb2` にもそのまま適用できる。4.0.0 の比較用ビルドには、[同梱版のビルド指定](../../../../extension/vendor/wllama/README.md) の `--patches` の末尾へ `,tools/wllama/patches/cache-release` を追加する。

出典と著作権表示は [旧パッチの記録](../cache/README.md#出典とライセンス) にある。
