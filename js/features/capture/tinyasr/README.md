# TinyASR (vendored)

On-device Bangla speech recognition by Telegram, used by `../voice-worker.js`.
Unmodified files from https://dkaraush.github.io/tinyasr/ (source:
https://github.com/dkaraush/tinyasr), fetched 2027-01-01. Apache 2.0, see
`LICENSE`. `silero_vad.onnx.gz` is Silero VAD, MIT, see `LICENSE-silero-vad`.

Kept here so the app never runs code from, or sends requests to, another site.
Updating: replace the files and bump `CACHE` in `../voice-worker.js`.

SHA-256:

    acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791  bn.tzf.gz
    4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13  silero_vad.onnx.gz
    02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d  tinyasr-relaxed.wasm
    feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7  tinyasr.wasm
