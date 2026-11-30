# macOS native performance acceptance

## Paged list retest

The center now renders 40 rows per page and searches the entire library. The four baseline failures passed on the paged build. Both waves of input reached disk in every retested case. Times below are maxima across five samples. RSS sums the app and its attributed WebKit processes. Raw results and binary hash are in `paged-results/`.

| Notes | Expanded editors | Warm quick max ms | Switch max ms | Search max ms | Peak RSS MiB |
|---:|---:|---:|---:|---:|---:|
| 30 | 20 | 64 | 41 | 10 | 1675 |
| 3000 | 1 | 11 | 103 | 12 | 515 |
| 3000 | 5 | 41 | 110 | 11 | 834 |
| 3000 | 20 | 68 | 110 | 11 | 1743 |

The full paged matrix passed 7 of 9 cases on the first execution for each cell. The remaining two failures were both at 300 notes: the single-editor run stopped after the first input mark, and the five-editor run reported a missing editor input marker. Neither verified both saves. The latter overlapped a macOS clamshell sleep recorded in the power log. Keep the raw failures when evaluating rechecks. These observations alone do not establish a disk-write failure.

With the same executable, `paged-recheck/` passed the single-editor case. The five-editor case timed out after `input:1`. A further diagnostic run (`paged-diagnostic/`) completed both persisted waves. The intermittent stall remains unresolved. Use `--sample-stall` to capture the native app's threads after 15 seconds without a progress mark.

## Original full-list baseline

**Baseline: FAIL (5/9 passed).** Apple M4, macOS 27.0.1, debug Rust backend with packaged production frontend assets. One fresh app launch per cell. Exact binary SHA-256 and raw per-process samples are in `native-results/`. The installed `/Applications/InkPin.app` remained running as PID 52449 before and after the matrix.

| Notes | Expanded desktop editors | Warm quick max ms | Switch max ms | Search max ms | Waves persisted (of 2) | Peak RSS MiB | Result |
|---:|---:|---:|---:|---:|---:|---:|---|
| 30 | 1 | 24 | 39 | 11 | 2 | 421 | pass |
| 30 | 5 | 25 | 36 | 11 | 2 | 687 | pass |
| 30 | 20 | 49 | 38 | 11 | 0 | 1583 | input verification failed |
| 300 | 1 | 77 | 158 | 198 | 2 | 654 | pass |
| 300 | 5 | 69 | 144 | 198 | 2 | 893 | pass |
| 300 | 20 | 76 | 135 | 190 | 2 | 1840 | pass |
| 3000 | 1 | 566 | 9702 | 23101 | 2 | 1862 | latency |
| 3000 | 5 | 403 | 7549 | 23809 | 1 | 1909 | latency; second wave incomplete |
| 3000 | 20 | 5* | 69* | n/a | n/a | 2043 | 180 s timeout |

\* One sample; search never reported a matching result. Editing was not reached. The 30×20 run stopped after three desktop editors reported their synthetic input marker missing from the DOM; this does not establish that storage lost acknowledged saves. Peak RSS roughly tripled between 1 and 20 editors at 300 notes. RSS counts shared pages in each process; these short runs do not establish leaks or physical footprint.

## Reproduce

In a logged-in macOS GUI session with project dependencies, Rust, Xcode command-line tools and Python 3 installed, from the repository root:

```sh
RUN=$(mktemp -d)
bash scripts/perf/native-build.sh "$RUN/bin"
python3 scripts/perf/native-run.py "$RUN/bin/InkPinPerf" "$RUN/results"
# Single cell, separate evidence directory:
python3 scripts/perf/native-run.py "$RUN/bin/InkPinPerf" "$RUN/recheck" --cases 300x20
```

The runner exits nonzero on any failed cell and continues measuring the remaining cells. It uses a temp HOME, debug-only data override, alternate compiled Tauri identifier (`org.inkpin.nativeperf`), per-launch bundle ID/executable name, and PID-specific termination. It opens real visible windows; leave the test windows alone. The injected scenario only exists in the disposable frontend copy.

## What is measured

- `native-run.py:seed` deterministically writes actual v2 `notes.json` records with unique titles, Markdown bodies and desktop/window state. The app loads these through its normal storage and restores its own windows. No real notes are copied.
- Five repetitions each. Quick: existing hidden window through `openQuickCapture()` to confirmed native visibility. Switch: center select handler through the correct note body appearing in ProseMirror. Search: input event through exactly one matching row in the list. These are software-observable endpoints, not display paint or hardware key-to-screen latency. Local acceptance budgets (maximum, ms): 150 / 250 / 250 respectively.
- Two broadcasts 4.5 s apart drive simultaneous character insertion in the expanded Milkdown editors. Each editor verifies its distinct marker locally. The independent observer reads `notes.json` and timestamps when every target contains its marker for that wave. It does not force a flush. Timings include background WebKit scheduling; the observer's sampling period is approximately 0.5 s. A missing wave means not observed before stop, not necessarily permanent data loss.
- `marks` contain backend wall-clock times for stage boundaries and per-editor completions. `allPersistedAt` is keyed by wave. `rssKiBSamples` contains `[epochMs, [[pid,rssKiB],…]]`: native app plus only WebKit processes for which macOS names that app PID as responsible. Sum within a timestamp for trend; maximum sum divided by 1024 gives the table's peak. Memory is diagnostic; no arbitrary leak threshold is imposed.
