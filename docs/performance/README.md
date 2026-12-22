# Performance measurements

How the framework is timed against its own published releases, and how to read the results. The results for a release are in
[0.9 against 0.8.3](0.9-vs-0.8.3.md); the [December 2026 audit](audit-2026-12.md) is where the 0.9 work came from.

## `npm run bench:compare`

```sh
FRAMEWORK_TEST_PG_URL=postgres://... npm run bench:compare -- [--baseline 0.8.3|workspace] [--candidate workspace|0.9.0]
```

The default compares the latest `@xonava/core` on npm (baseline) with the built workspace (candidate). It needs `npm run build` and, for a
published side, network access to npm.

What makes the number trustworthy:

- **Same machine, same server, same data.** Each side runs in its own process with its own installed packages and shipped migrations, against
  its own schema on one PostgreSQL server. Every round re-seeds both sides with identical, deterministic rows, and the run stops if their
  fingerprints differ.
- **Interleaved.** The sides are timed in turn, never at once, and the order alternates every round (A B, B A, A B ...). A slow minute on the
  machine lands on both sides of a pair. One warm-up round per side is thrown away, and each operation also warms up inside a round.
- **A ratio with a spread.** Each round gives one median per operation and side (hundreds to thousands of calls). The result is the median of
  the per-round ratios `candidate / baseline`, with the middle half of those ratios (first and third quartile). Above 1.00 means the candidate
  is slower.
- **Inconclusive, not guessed.** When the middle half is wider than 20% of the median, or fewer than 7 rounds produced a number, the row is
  `inconclusive` and no ratio is printed as a result. A row is `slower` or `faster` only when even the near edge of the middle half is more than
  5% away from 1.00; otherwise it is `no clear change`. An operation one release cannot run is `not comparable`.
- **Self-comparison.** `--baseline workspace --candidate workspace` (or the same published version twice) must come out near 1.00; the runs are
  recorded in [0.9 against 0.8.3](0.9-vs-0.8.3.md#does-the-method-hold-still), and the method's behaviour on simulated noise is tested in
  `scripts/verification/releaseComparison.test.mjs`.

`--rounds`, `--rows`, `--max-spread` and `--tolerance` change the run; `--json` and `--markdown` write the raw per-round numbers and the table.

## The regression limit in the release check

The pg share of `npm run verify:release` runs `compareReleases.mjs --gate` against the latest published release (about two minutes).

- It blocks only when an operation is `slower` and even the first quartile of its ratios is beyond **25%**.
- A flagged operation is then measured again, from scratch (a new set of rounds). It blocks only if the second measurement flags it too, so
  one noisy window cannot stop a release.
- `inconclusive` and `not comparable` rows never block; they are printed and written to `.release-check/<run ID>/benchmark-vs-latest.json`
  and `.md`, which the release check uploads with its other evidence.
- The release check's own gated micro-benchmarks (`npm run bench`, against `benchmarks/baseline.json`) are separate.

### Accepting an intended slowdown

A change that trades speed for something else (for example exact totals) is accepted in the same pull request, in
[`accepted-regressions.json`](accepted-regressions.json):

```json
[
  {
    "operation": "list: offset page 3 of a filtered group",
    "baseline": "0.9.0",
    "maxRatio": 1.5,
    "reason": "Why the slowdown is intended and where it is tracked (at least 20 characters)."
  }
]
```

- The entry applies only to that operation and only while the baseline is that published version. When a newer release becomes the latest,
  the entry no longer applies: the slowdown is part of the new baseline, or it must be accepted again.
- `maxRatio` is a ceiling, above 1 and at most 3. A slowdown beyond it blocks again, so an accepted slowdown cannot quietly grow.
- The file is validated by `npm run test:verification` (known operation, a version, a ceiling, a reason).
