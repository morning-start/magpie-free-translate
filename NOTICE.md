# Third-party notices

This package is MIT-licensed overall, but parts of it are adapted from other
open-source projects under their own licenses. Those parts keep their original
licenses, reproduced under `LICENSES/`.

## 腾讯混元翻译适配层（Apache-2.0）

Files:

- `lib/hunyuan/protocol.mjs`
- `lib/hunyuan/openai.mjs`
- `lib/engines/hunyuan.mjs` (adapted from the package entry of the same project)

Source: <https://github.com/aqiu817/magpie-hunyuan-translate> (Apache-2.0),
Copyright the magpie-hunyuan-translate authors.

Local changes:

- The unused tokenizer import in `openai.mjs` was removed; the 16 MB hunyuan
  `tokenizer.json` / `tokenizer.mjs` are not vendored. Token usage is now a
  rough character-count estimate instead of BPE counting.
- SSE chunks in `openai.mjs` now share one `id` / `created` per stream, the
  usage chunk is emitted only when `stream_options.include_usage` is requested,
  and its duplicate JSON response helpers were removed in favour of
  `lib/http.mjs`.
- Caller abort signals are propagated from the dispatcher through
  `lib/engines/hunyuan.mjs` into the upstream requests. A repeated
  anonymous-session rejection becomes a readable 502 instead of an empty error,
  and the anonymous state file is created with mode 0600 on Unix.
- The anonymous identity state file is renamed from
  `hunyuan-translate-auth.json` to `free-translate-hunyuan-auth.json` so this
  package and a standalone install of the original plugin do not overwrite
  each other's credentials.
- The three engines are wired behind one unified provider entry
  (`index.mjs` / `lib/engines/hunyuan.mjs`) instead of their own provider id.

The full Apache License 2.0 text is in `LICENSES/Apache-2.0.txt`.

## bilibili Index-Translate 适配层（MIT）

Files:

- `lib/engines/index-translate.mjs` (request shaping and passthrough adapted)

Source: <https://github.com/Kleistr/magpie-bilibili-translate> (MIT),
Copyright (c) 2026 Kleist.

The full MIT license text of that project is in
`LICENSES/magpie-bilibili-translate-MIT.txt`.

## Doubao / Volcengine / Microsoft translate reference

`lib/engines/doubao.mjs` is not part of v0.1.0. The planned Doubao engine will
be based on <https://github.com/mu-zi-lee/magpie-doubao-translate> (MIT,
Copyright the magpie-doubao-translate authors); its license notice will be
added together with that code.

## Upstream services

The bilibili Index-Translate public API and the Tencent Hunyuan translate web
API are third-party services, not part of this package. Model weights, APIs
and trademarks belong to their respective owners. This project is unofficial
and not affiliated with or endorsed by bilibili, Tencent, Doubao, Volcengine,
Microsoft or magpie.
