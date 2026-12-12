/**
 * The one global React 19 wants before `act()` can flush.
 *
 * `react-test-renderer` 19 warns "The current testing environment is not
 * configured to support `act(...)`" when this flag is unset, and in that state
 * `act()` is allowed to pass updates through without flushing them — a suite
 * could then go green on stale output. The lane renders real React trees
 * ([README](README.md)), so the flag is set rather than left to chance.
 *
 * Measured before adding this: the run was 66/66 either way, so this changes no
 * assertion — it removes the *possibility* that it was ever otherwise.
 *
 * The cast is deliberate: React 19's own types no longer declare the flag on
 * `globalThis`, so naming it directly is a `TS7017` under this repo's strict
 * settings rather than a free assignment.
 */

const flags = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
flags.IS_REACT_ACT_ENVIRONMENT = true
