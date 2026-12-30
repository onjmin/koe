# kome-voice.bin

[kome-tts](https://github.com/satoru-net/kome-tts)（commit 6025327）の `voice/kome-voice.bin`。変更なし。Apache License 2.0（`LICENSE`、元の `NOTICE` も同梱）。

koe はこの重みから**音素の長さと F0 だけ**を計算し、UTAU 音源の読み上げの韻律に使う（音は作らない）。計算は `src/utautts/kome.ts` で、kome-tts の `ios/engine/src/voice.rs`・`front.rs` と chibi-runtime の `layer1.rs` を TypeScript に移したもの。変更点はそのファイルの冒頭に書いた。

kome-tts は次の作品の非公式な派生で、各作者による公式・公認のものではない。

- [mame-tts](https://github.com/shunmoridev/mame-tts) — Copyright 2026 shunmoridev（Apache-2.0）。音響モデルの構造
- [chibi-tts](https://github.com/simulacra-inc/chibi-tts) — Copyright 2026 Sakasegawa（Apache-2.0）。教師にした声 mio
- [chibi-runtime](https://github.com/simulacra-inc/chibi-runtime) — simulacra-inc（Apache-2.0）。記号への変換と無声化
- [tiny-voca](https://github.com/n4ze3m/tiny-voca) — Muhammed Nazeem（Apache-2.0）。chibi-tts の出発点
- [Irodori-TTS v4.1-Small](https://huggingface.co/Aratako/Irodori-TTS-v4.1-Small) — Aratako（MIT）。chibi-tts の学習に使われた合成音声。その学習データの内訳は公開されていない
