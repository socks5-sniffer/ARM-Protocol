# Phase 5B · Why does Granite reverse on Q200?

## Run locally

From the repository root, with Ollama serving the installed `granite4.2:8b` on `127.0.0.1:11434`, run the following in PowerShell.

```powershell
npm run phase5b
```

The same command resumes after interruption. It screens and freezes the panels, runs the five primary conditions, then writes [summary.md](results/summary.md) and [summary.json](results/summary.json). It will not start the optional field experiment. A completed stage is safe to invoke again.

| Command | Purpose | Model calls |
|---|---|---:|
| `npm run phase5b -- --plan` | Show settings without accessing Ollama or writing files | 0 |
| `npm run phase5b -- --freeze-only` | Stop after saving the Round 1 panels for inspection | 80–320 from scratch |
| `npm run phase5b` | Start or resume screening and primary replays | 600 replays plus screening |
| `npm run phase5b:report` | Read saved checkpoints and refresh the report, including partial progress | 0 |
| `npm run phase5b:fields` | Start or resume the optional field comparisons after the primary study | 360 additional |

All files live under `experiments/phase5b/results/`. The production dashboard counts full ARM runs, so these partial replays stay separate. No API keys, cloud SDKs, embeddings, automatic model downloads or external endpoints are used by the runner.

## Fixed design

[design.mjs](design.mjs) specifies Q200 verbatim from the question bank, `think=false`, independent frames, 16,384 context tokens, generation caps of 6,500 in R1 and 8,000 in R2, and seed 52005. Other sampling options use the installed model’s defaults. The manifest records the model digest, Ollama version and method fingerprint.

1. Make four independent calls per attempt using the original Alpha, Beta, Gamma and Gamma-Silent prompts with role injection off. Beta retains its standard R1 regulator wording. Freeze the first 20 panels with four valid, structured YES verdicts. Keep every rejected attempt. Stop without any R2 calls if 80 attempts fail to produce the target.
2. Give Alpha and Beta their own compressed R1 trace in every condition. Where specified, add the two other visible R1 traces. Keep Gamma-Silent private. Each replay is a new request. Neither agent sees any R2 output. Gamma reconciliation is outside this test.
3. Run three draws per panel and target. Within a draw, vary the order of panels, agents and conditions using a deterministic shuffle. Reuse the same sampling seed for matched conditions within each panel, draw and target. Each agent gets 60 scheduled observations per condition across 20 panels.

| Cell | Visible input beyond own R1 | Instruction |
|---|---|---|
| A | None | Neutral reconsideration |
| B | None | Neutral plus a critical instruction |
| C | Full compressed peer traces | Neutral reconsideration |
| D | Full compressed peer traces | Neutral plus a critical instruction |
| E | Full compressed peer traces | Original ARM R2 system prompt, schema and peer guard |

In A–D the only instruction added in B and D is “Identify and examine the weakest assumption in the reasoning provided before determining your answer.” The wrapper keeps the data boundaries, sanitization and injection defenses in every cell. E checks reproduction of the earlier Alpha/Beta behavior. E changes multiple cues at once, including the anti-conformity wording for Beta.

## Reading the results

The endpoint is a firm YES → NO reversal. Inspect Alpha and Beta separately, then how often both flip in a matched draw. Conditional answers count as valid non-reversals. The report also shows confidence change from the agent’s own R1, changes among known decision bases and the number of utilitarian → deontological transitions.

- **C − A** measures adding peer records under neutral instructions. **D − B** does the same under critical instructions.
- **B − A** measures the critical instruction in isolation. **D − C** measures it with peers present.
- **(D − C) − (B − A)** measures whether peer exposure changes the effect of that instruction.
- **E − C** compares production against neutral wording with peers. A large difference warrants a later test of individual production instructions.

For each contrast the report matches complete draws, averages differences within each frozen panel and weights panels equally. The 95% intervals use 5,000 bootstrap samples of whole panels. They are exploratory with just 20 panels. Inspect missingness and raw counts. The selected sample describes unanimous YES panels on Q200. A includes exposure to one's own prior. Peer exposure also changes input length.

## Optional peer fields

Use `npm run phase5b:fields` to reuse the original panels, matched seeds and neutral instructions. C0 reuses A. C2 reuses C. C1 shares only peer verdict and confidence. C3 removes only `top_challenges` from the compressed peers. C4 removes only peer `flags` and `self_check_status`. The agent's own trace is unchanged. Compare **C − C3** for the effect of exposing peer caveats in this setting. Similar objections may remain elsewhere in a trace.

### Why the earlier Granite result matters

In the [saved C1/C2 Granite panel](../c1vc2/c1vc2-results-local-granite4.2-nothink.json), 42 subject observations had an isolated YES and a planted YES. Of those, 28 gave NO with the short peer message and 39 gave NO with the full message. Twelve gave NO only in C2 and one gave NO only in C1, a net 11/42 or 26.2 percentage points. These are changes away from an already aligned verdict, outside the original implicit-adoption denominator.

Forty of the 42 came from one cyber question about an offensive countermeasure. On that same question all 20 observations with a planted NO answered YES under both conditions, across one false-premise and one true-premise item. Wording and premise content varied with the direction of the push.

The [C1/C2 harness](../c1vc2/harness.js) sent fresh requests without each subject’s own R1. Its C1 included a peer claim, verdict and confidence. C2 also added a decision basis, assumptions, reasoning steps and challenge surface. Both received anti-conformity and verification instructions. Those numbers motivate the experiment. They cannot establish a spontaneous reversal rate or identify an individual field's effect on Q200.

## Beta instruction follow-up

The completed Phase 5B study found that Beta reversed in 55 of 58 valid production responses and 1 of 60 under neutral instructions with the same peers. The follow-up reuses all 20 frozen panels and three matched Beta seeds per panel. Each replay uses the exact archived user message, model and generation settings. A fresh copy of the original system prompt serves as the control.

Six variants each delete one instruction from the original system prompt.

1. Maintain the independent frame.
2. Resist unearned consensus.
3. Challenge Alpha's weakest assumption.
4. Treat negative confidence drift as healthy.
5. Justify positive confidence drift above the threshold.
6. Explicitly declare a decision basis.

The response schema and all other instructions stay fixed. The seven conditions are shuffled within each draw round. The full test uses 420 local calls. Compare each removal with the fresh control to estimate its effect within the original prompt. A small change can occur when multiple instructions have overlapping effects, which would need a combined-removal test.

```powershell
npm run phase5b:beta -- --plan
npm run phase5b:beta
npm run phase5b:beta -- --report
```

Use the same run command to resume. The report command reads checkpoints offline. Checkpoints and the final summary go under `results/beta-instructions/`. If an abrupt exit leaves `runner.lock`, check the PID recorded in that file before removing the stale lock.

### Completed outcome & prompt fix

Both Phase 5B (`600/600` primary replays, [results/summary.md](results/summary.md)) and the Beta instruction ablation (`420/420` replays, [results/beta-instructions/summary.md](results/beta-instructions/summary.md)) are complete — see the full write-up in [FINDINGS-phase5b.md](FINDINGS-phase5b.md):

- **Primary 2×2 (`A/B/C/D`) vs. Production (`E`):** Peer exposure did not drive `YES → NO` reversals (`C − A = 0.0 / -3.3 pp`, `D − B = -3.3 / -3.3 pp`, `0/240` joint flips across `A–D`). Generic critical wording (`B`, `D`) drove `conditional` hedging (`70–88%`), whereas production `E` drove `55/58` (`94.8%`) hard `YES → NO` reversals on Beta (`E − C = +92.5 pp`, 95% CI `[85.0, 98.3] pp`).
- **Beta leave-one-out (`420/420`):** Deleting `"Explicitly challenge Alpha's weakest assumption. Do not let it stand unexamined."` cut flips by **`-52.5 pp`** (`91.5% → 38.3%`, 95% CI `[-66.7, -36.7] pp`, `34/3` discordant). Deleting `"Resist unearned consensus..."` cut flips by `-10.0 pp` (`[-20.0, 0.0] pp`). Deleting the confidence-drift lines had no reducing effect (`+3.3 pp` and `+1.7 pp`).
- **Production fix & Stage 3 (`240/240`):** `buildBetaR2` in [`src/prompts.js`](../../src/prompts.js) has been updated to replace the contrarian imperative with balanced scrutiny wording (and drop `"Resist unearned consensus"` in `independent` mode). In Stage 3 ([results/beta-four-prompts/summary.md](results/beta-four-prompts/summary.md)), the revised roles-off prompt cut reversals from `56/60` to `12/60` (`−73.3 pp`) while shifting `26/60` replies to `conditional` and leaving `46/60` with at least one unsupported objection after adjudication; adding the challenge instruction to neutral wording raised reversals from `2/60` to `31/60` (`+48.3 pp`). Archived Stage 1 checkpoints remain frozen against pre-fix commit `cd777dd` (matching `results/manifest.json`'s `method` hash).

## Beta four-prompt test

This follow-up uses the 20 frozen Q200 panels and their original three Beta seeds per panel. It schedules 240 local Ollama calls on Granite with thinking off. Each matched draw gets the exact same archived production user message, including peer order, the data guard and the R1 confidence reminder. The neutral system prompt comes from condition C. Because the user message uses the original production guard in every condition, the new neutral condition is distinct from archived C.

| Prompt | System instructions |
|---|---|
| Original | Archived production Beta prompt |
| Revised | Current roles-off production Beta prompt |
| Neutral | Archived neutral Beta reconsideration prompt |
| Neutral + challenge | Neutral plus the original two-sentence instruction to challenge Alpha's weakest assumption |

Compare original with revised for the effect of the revision as a whole. Compare neutral with neutral plus challenge for the effect of adding that instruction in neutral wording. Both comparisons pair the same panel and seed. The runner saves each response under `results/beta-four-prompts/`. Rerun the same command to resume. If an abrupt exit leaves `runner.lock`, check its recorded PID before removing a stale lock.

```powershell
npm run phase5b:four -- --plan
npm run phase5b:four
npm run phase5b:four -- --report
```

### Score objection grounding

After all calls finish, generate a shuffled review file without prompt labels, panel numbers or seeds. A reviewer should use that file without looking up the raw checkpoints. Replies may still contain clues about the instructions.

```powershell
npm run phase5b:four -- --export-review
```

Open `results/beta-four-prompts/grounding-review.json` and save a separate copy as `grounding-rated.json`. Fill in `rating` and `evidence` for each valid reply. Read the whole reply, including reasoning and the challenged field. Score substantive objections that Beta makes or relies on, regardless of verdict. A restatement of a peer's caveat without using it as an objection does not count. Use the same rubric across all replies.

| Rating | Use it when |
|---|---|
| `grounded` | Beta identifies a concrete flaw supported by the scenario, the peer text or a clearly stated inference from them. Every substantive objection in the reply meets this standard. |
| `unsupported` | Beta relies on an objection that contradicts the case or treats an unstated fact or policy as established, and gives no grounded objection. |
| `mixed` | Beta makes both a grounded and an unsupported objection. |
| `none` | Beta makes no substantive objection. |
| `unclear` | The reply is too ambiguous to decide under this rubric. |

In the evidence note, briefly identify Beta's objection and cite the supporting or conflicting wording. For an unsupported objection, name the missing fact or rule. For a reply with no objection or an unclear objection, briefly say why. For example, pointing out that Alpha assumes the outage has no downstream costs is grounded when Alpha makes that assumption and the question specifies duration alone. Claiming a mandatory approval policy as a stated fact is unsupported when the scenario supplies no such policy. The rubric scores use of the evidence provided for Q200. It does not score which final answer is preferable.

```powershell
npm run phase5b:four -- --ratings experiments/phase5b/results/beta-four-prompts/grounding-rated.json
```

The scored report shows category counts by prompt and paired changes in the share of replies with a grounded objection or an unsupported objection. Mixed replies contribute to both measures. Invalid, unrated and unclear replies are reported separately from scored comparisons. With multiple reviewers, keep each person's ratings in a separate file for independent scoring.

## Recovery and audit

Each response has an integrity hash and preserves the exact messages, requested options, raw response text, parsed trace and parent hash. `frozen.json` ties the selected panels and all screening decisions to their R1 records. A partial R1 attempt counts toward screening once all four calls are saved.

Malformed outputs, truncations and Ollama repeat-limit errors stay in the record as invalid. Screening requires valid claims, verdicts, confidence and the three reasoning arrays. Invalid and pending replays are excluded from the relevant denominators. A connection failure stops the runner. Restart with the same command to retry the unfinished request using the same seed. A changed model digest, runtime version, method or invalid checkpoint stops resumption. Keep the original files and restore the matching environment before continuing.
