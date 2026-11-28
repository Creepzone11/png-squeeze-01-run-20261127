# png-squeeze-01-run-20261127

Lossless PNG re-encoder for the make.fun bounty "Squeeze screenshots into the smallest PNG" (27 November 2026).

## What it does

`main.ts` (Node 22, built-in modules only) reads eight 1280x720 RGBA screenshots from the input directory and writes losslessly recompressed PNGs to the output directory. Every output pixel is byte-exact, including the colours of fully transparent pixels.

Per image it picks the best colour form (palette / grey / RGB / RGBA, with tRNS where it applies), screens per-row filters with zlib, and encodes with the strongest deflate available: a custom optimal-parse DEFLATE, falling back to zlib level 9 or 6 per image. Deterministic: two runs produce byte-identical output. No network, no clock.

## Usage

```sh
node main.ts
```

Input and output directories default to `/input` and `/output`; override with `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR`.

## Local practice score

726,267 / 1,000,000 (grade-local, verified twice, ~50s of the 60s budget).

## License

MIT
