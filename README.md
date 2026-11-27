# SqueezeBox — palette + adaptive filters + optimal-parse DEFLATE PNG compressor

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/Tayuya69/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/Tayuya69/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG optimizer for the [make.fun PNG squeeze bounty](https://make.fun/bounty/png-squeeze-01-run-20261127). It rewrites each 1280×720 screenshot as the smallest valid PNG it can, pixel-exact, with no dependencies and no network — just Node's built-ins.

## Approach

- **Colour-type reduction.** Each image is analysed first: palette (≤256 colours, ordered by count, first appearance, or luminance, with tRNS for alpha) when it fits, grey / grey+alpha when every pixel is grey, RGB when opaque, RGBA otherwise. A single fully-transparent colour value is keyed with tRNS instead of carrying an alpha channel.
- **Per-row adaptive filters.** Every row is tried under all five PNG filters and scored three ways at once — minimum signed sum, fewest distinct byte pairs, and brute force (each trial row actually deflated against the 32 KiB written before it) — plus the four fixed filters. The cheapest whole-image encoding wins.
- **DEFLATE screening.** Candidates are screened with zlib level 6, then the best three are re-compressed at level 9 (memLevel 8 and 9, default and filtered strategies) and the smallest kept.
- **Block splitting.** The winning stream is also tried with fresh dynamic-Huffman blocks every 16/32/64/128/256 rows (Z_SYNC_FLUSH keeps the 32 KiB window, so matches still reach across block boundaries) and the smallest stream wins.
- **Deterministic.** No wall clock, no randomness, no environment reads: the same input always produces the same bytes. The whole set of 8 runs in ~26 s locally, inside the 60 s wall.

## Practice-set result

Scored with the kit scorer on the practice set: **710,994** (house baseline fixed-paeth: 420,399), all 8 instances answered and pixel-exact, two runs byte-for-byte identical.

## Running it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` is a single self-contained file (Node 22, erasable TypeScript — plain JavaScript, built-ins only). It reads `/input/<id>/image.png` and writes `/output/<id>/image.png`.
