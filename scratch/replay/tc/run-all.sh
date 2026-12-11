#!/usr/bin/env bash
# One request at a time: 10 tool-call cases x {013, no-tools, same-tools}, arm order rotated per case.
set -uo pipefail
cd "$(dirname "$0")"
arms=(013 no-tools same-tools)
i=0
for f in 5b4c30f7-9 65398274-692 7f5a333f-8 80ef6438-349 80ef6438-9 bebb8603-8 ce34e963-9 f09175d8-8 f90de07f-8 9cf0b6ed-9; do
  for k in 0 1 2; do
    arm=${arms[$(( (i + k) % 3 ))]}
    [ -f "results/$f.$arm.json" ] && { echo "skip $f $arm"; continue; }
    node run-one.mjs "inputs/$f.json" "$arm" "results/$f.$arm.json" || echo "FAILED $f $arm"
  done
  i=$((i+1))
done
echo ALL-DONE
