# png-squeeze — squeeze screenshots into the smallest PNG

![competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)
![rank](https://make.fun/badge/png-squeeze-01-run-20261127/dewikagura/png-squeeze-01-run-20261127/rank.svg)
![reward](https://make.fun/badge/png-squeeze-01-run-20261127/dewikagura/png-squeeze-01-run-20261127/reward.svg)

Entry for [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127) — one program that answers a whole set of eight 1280×720 RGBA screenshots in a single run, writing each one back as a PNG, losslessly, in as few bytes as it can.

## How it works

`main.ts` (Node 22, standard library only) reads `/input/<id>/image.png` and writes `/output/<id>/image.png` for every instance, in three stages:

1. **Colour form.** The image is re-expressed in the cheapest exact form: a palette when it holds at most 256 colours (transparent entries first), plain grey or grey+alpha when every pixel is grey, RGB when every pixel is opaque, RGBA otherwise, and a tRNS key when exactly one colour is ever transparent. A fully transparent pixel's colour is always preserved.
2. **Filters.** Each form is tried under every fixed filter and three per-row heuristics — minimum signed sum, fewest distinct byte pairs, and a brute-force pick weighed by a small deflate run — and the smallest whole-image result at zlib level 6 wins.
3. **Deflate.** The winner is written with the smaller of zlib level 9 and a purpose-built optimal-parsing DEFLATE encoder: hash-chain LZ77 matching, shortest-path parsing over the symbols' true bit costs, length-limited Huffman tables rebuilt from each parse (with smoothed frequencies so an unused symbol is never priced as free), repeated until the parse and the tables agree. Everything is deterministic — fixed parameters, no clock, no randomness — so two runs write identical bytes.

## Practice-set results

Measured on the kit's practice set with the kit scorer (`program/scorer/score.ts`), per instance (bytes, this entry vs the house baseline fixed-paeth 1.0.0):

| instance | theme | this entry | baseline | points |
|----------|-------|-----------:|---------:|-------:|
| i001 | flat | 12,273 | 25,099 | 729 |
| i002 | rich | 49,912 | 59,994 | 729 |
| i003 | alpha | 99,505 | 107,297 | 718 |
| i004 | grey | 99,771 | 159,860 | 732 |
| i005 | flat | 16,054 | 30,157 | 760 |
| i006 | rich | 171,246 | 203,550 | 717 |
| i007 | alpha | 60,005 | 78,176 | 711 |
| i008 | grey | 23,902 | 44,018 | 739 |
| **total** | | **532,668** | **708,151** | |

**Score 729,446** (baseline: 420,399). All 8 instances answered, every pixel exact, every output under 4 MiB. Two runs write byte-identical outputs. Whole set runs in about 40 seconds on one CPU, inside the 60-second budget.

## Running it

```sh
node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png`, creating each output directory. `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override the two directories (handy for local runs against the kit's `practice/input/`).

## Licence

MIT — see [LICENSE](LICENSE).

---
ref: 6t1r9fj9
