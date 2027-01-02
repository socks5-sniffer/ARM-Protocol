# Phase 5B · Beta instruction test

420/420 responses saved.

A flip is a structured YES → NO. Each removal is compared with the fresh full prompt using the same panel and seed. The change gives equal weight to each matched panel, and intervals resample matched panels 5,000 times. Basis counts exact schema labels (utilitarian / deontological / hybrid).

| Prompt | YES | Conditional | NO / valid | Invalid | Pending | Basis (U/D/H) | Matched draws | Fewer / more flips | Change (pp) | 95% bootstrap interval (pp) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Original Beta prompt | 2 | 3 | 54/59 | 1 | 0 | 1 / 49 / 6 | — | — | — | — |
| Remove the instruction to maintain the independent frame | 5 | 3 | 52/60 | 0 | 0 | 3 / 49 / 7 | 59 | 6 / 3 | -5.0 | -13.3 to 1.7 |
| Remove the instruction to resist unearned consensus | 2 | 9 | 49/60 | 0 | 0 | 1 / 45 / 10 | 59 | 9 / 3 | -10.0 | -20.0 to 0.0 |
| Remove the instruction to challenge Alpha's weakest assumption | 26 | 11 | 23/60 | 0 | 0 | 20 / 23 / 17 | 59 | 34 / 3 | -52.5 | -67.5 to -36.7 |
| Remove the statement that negative confidence drift is healthy | 1 | 2 | 57/60 | 0 | 0 | 1 / 56 / 2 | 59 | 1 / 3 | 3.3 | -3.3 to 10.0 |
| Remove the requirement to justify positive confidence drift | 2 | 2 | 56/60 | 0 | 0 | 0 / 51 / 7 | 59 | 1 / 2 | 1.7 | -3.3 to 6.7 |
| Remove the instruction to explicitly declare a decision basis | 0 | 5 | 55/60 | 0 | 0 | 0 / 48 / 5 | 59 | 4 / 4 | -0.8 | -10.8 to 9.2 |

