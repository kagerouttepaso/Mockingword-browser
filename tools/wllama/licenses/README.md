# 出典とライセンス

| 対象 | 出典 | 本文 |
| --- | --- | --- |
| wllama 4.0.0 | https://github.com/ngxson/wllama/tree/2944227fdf911c04434ee28ca5a3d406eeddea96 | wllama-MIT.txt |
| llama.cpp | https://github.com/ggml-org/llama.cpp/tree/0b51bb2fed322bc884f96f98db340e2b0f6ea176 | llama.cpp-MIT.txt |
| sakutto の Dawn 取得再試行とビルド設計の参考 | https://github.com/jammaru/sakutto の scripts/wllama/patches/0006-retry-dawn-download.patch、build.ts、docker.ts、artifacts.ts | sakutto-MIT.txt（Copyright (c) 2026 jammaru） |

build.mjs の Dawn 再試行は 0006 の方針を Node の取得経路へ移した。reset/clean・配布先削除・apt update・0001〜0005 は取り込んでいない。
計測パッチと計測台本は本プロジェクトで作成した。
