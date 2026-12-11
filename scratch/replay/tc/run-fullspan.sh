#!/usr/bin/env bash
# One request at a time: 4 live compactions x {013, full-span}, each arm after its own warm-up.
set -uo pipefail
cd "$(dirname "$0")"
for c in session-9cf0b6ed-56b1-4292-8f70-b1d48fab85c9:9 session-10c6aeea-196d-458f-bd8f-8bc907db111a:8 session-7f5a333f-775a-4609-9bab-6a635fb81790:8 session-3d47770d-e387-4182-a8b7-1061907e56eb:9; do
  f=${c%:*}; q=${c#*:}
  for arm in 013 full-span; do node fullspan.mjs "logs/$f.jsonl" "$q" "$arm" "results-fullspan/${f:8:8}-$q.$arm.json" || echo "FAILED $f $arm"; done
done
echo ALL-DONE
