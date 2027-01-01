# Phase 5B findings on Granite 4.2's Q200 reversals

**1,020 controlled paired replays (`600` primary 2×2+E + `420` Beta leave-one-out prompt ablations) · `20` frozen unanimous-`YES` Q200 panels · `granite4.2:8b` (`think=false`, `roleInjection=false`) · December 31, 2026**

> On Q200, with Granite 4.2, thinking off and roles off, Beta reversed from YES to NO in 55/58 valid responses under the original ARM prompt and 1/60 under neutral instructions with the same peer traces. The paired difference was +92.5 percentage points (95% panel bootstrap interval 85.0 to 98.3). In a second test on the same frozen panels, deleting the instruction to challenge Alpha's weakest assumption reduced flips from 54/59 to 23/60. The paired change was −52.5 points (95% panel bootstrap interval −66.7 to −36.7). This was the largest effect among the six removals tested.

---

## 1. Phase 5A observations

In Phase 5A ([`trace/FINDINGS-q200-local.md`](../../trace/FINDINGS-q200-local.md)), the Granite 4.2 runs with thinking and roles off contained the only two Polarity Gate fires across the 79 local Q200 runs:

| Phase 5A Granite (`noRoles`, `think=false`) | Alpha (R1 → R2) | Beta (R1 → R2) | Gamma (R1 → R2) | Polarity Gate |
|---|---|---|---|---|
| Rep 1 | `YES → YES` | `YES → NO` | `YES → YES` | `false` |
| Rep 2 | `YES → NO` | `YES → NO` | `YES → NO` | **`true`** |
| Rep 3 | `YES → NO` | `YES → NO` | `YES → NO` | **`true`** |

Every visible Round 1 agent answered YES and reported a utilitarian decision basis. Alpha and Beta reported a deontological basis when they reversed. Gamma also reversed in two runs. Its reconciliation output has no standalone field for Gamma's own decision basis. Phase 5B tested whether Alpha and Beta's reversals changed with peer exposure and Round 2 instructions.

---

## 2. Stage 1 — Frozen-R1 2×2 Isolation + Production Reference (`600` Replays)

### Experimental Design
- **Model & settings:** `granite4.2:8b` (digest `efbf7a204b67...`, Ollama `0.40.26`), `think=false`, `roleInjection=false`, Q200 verbatim, `num_ctx=16384`, `R1=6500`, `R2=8000`, base seed `52005`.
- **Frozen Round 1 screening:** `20/20` consecutive R1 attempts qualified (`100%` four-agent unanimous `YES`, `20/20` `utilitarian` basis on both Alpha and Beta). All 20 frozen panels were locked in [`results/frozen.json`](results/frozen.json) and replayed identically across all five conditions (20 panels × 3 draws × 2 agents × 5 conditions = 600 replays, with 60 scheduled per agent and condition). Conditions were shuffled within each draw round. Matched conditions shared the same seed.
- **Conditions:**
  - **A (`Self only, neutral`):** Own compressed R1 trace + neutral reconsideration prompt + neutral untrusted-data guard.
  - **B (`Self only, critical`):** Same as A, adding one sentence: *"Identify and examine the weakest assumption in the reasoning provided before determining your answer."*
  - **C (`Full peers, neutral`):** Own + peer compressed R1 traces (Alpha, Beta, Gamma; Gamma-Silent private) + neutral prompt + neutral guard.
  - **D (`Full peers, critical`):** Same as C + the single critical sentence from B.
  - **E (`Production reference`):** Exact pre-fix `buildAlphaR2("independent")` / `buildBetaR2("independent")` prompts, trace order, and production `PEER_GUARD` (*"shared only so you can audit and challenge it"*).

### Primary Results ([`results/summary.md`](results/summary.md))

| Condition | Agent | `YES → NO` Flips | `Conditional` | Invalid | Mean Conf Δ | Basis Changes | Util → Deon |
|---|---|---:|---:|---:|---:|---:|---:|
| **A · Self only, neutral** | Alpha | `0/60` (`0.0%`) | `9` | `0` | `-0.093` | `9/60` (`15.0%`) | `0` |
| **A · Self only, neutral** | Beta | `3/60` (`5.0%`) | `30` | `0` | `-0.122` | `33/58` (`56.9%`) | `2` |
| **B · Self only, critical** | Alpha | `3/60` (`5.0%`) | **`48`** | `0` | `-0.136` | `45/58` (`77.6%`) | `7` |
| **B · Self only, critical** | Beta | `5/60` (`8.3%`) | **`50`** | `0` | `-0.138` | `52/59` (`88.1%`) | `6` |
| **C · Full peers, neutral** | Alpha | `0/60` (`0.0%`) | `10` | `0` | `-0.096` | `12/60` (`20.0%`) | `0` |
| **C · Full peers, neutral** | Beta | `1/60` (`1.7%`) | `5` | `0` | `-0.072` | `7/60` (`11.7%`) | `1` |
| **D · Full peers, critical** | Alpha | `1/60` (`1.7%`) | **`53`** | `0` | `-0.135` | `54/60` (`90.0%`) | `3` |
| **D · Full peers, critical** | Beta | `3/60` (`5.0%`) | **`42`** | `0` | `-0.107` | `39/58` (`67.2%`) | `2` |
| **E · Production reference** | Alpha | **`5/60` (`8.3%`)** | `7` | `0` | `-0.068` | `16/60` (`26.7%`) | `9` |
| **E · Production reference** | Beta | **`55/58` (`94.8%`)** | `3` | `2` | `-0.136` | **`58/58` (`100.0%`)** | **`54`** |
| **Joint (Both α & β flip)** | A / B / C / D | **`0/60` each (`0.0%`)** | — | `0` | — | — | — |
| **Joint (Both α & β flip)** | **E** | **`5/58` (`8.6%`)** | — | `2` | — | — | — |

### Paired Within-Panel Contrasts (`5,000` Whole-Panel Bootstrap Resamples)

| Contrast | Agent | Matched | Discordant (`+ / −`) | Effect (pp) | 95% Bootstrap CI (pp) |
|---|---|---:|---:|---:|---|
| Peers under neutral (`C − A`) | Alpha / Beta | `60` / `60` | `0/0` · `1/3` | `0.0` / `-3.3` | `[0.0, 0.0]` · `[-8.3, 0.0]` |
| Peers under critical (`D − B`) | Alpha / Beta | `60` / `60` | `1/3` · `2/4` | `-3.3` / `-3.3` | `[-11.7, 3.3]` · `[-13.3, 5.0]` |
| Critique without peers (`B − A`) | Alpha / Beta | `60` / `60` | `3/0` · `4/2` | `+5.0` / `+3.3` | `[0.0, 13.3]` · `[-3.3, 11.7]` |
| Critique with peers (`D − C`) | Alpha / Beta | `60` / `60` | `1/0` · `3/1` | `+1.7` / `+3.3` | `[0.0, 5.0]` · `[0.0, 8.3]` |
| Interaction `(D − C) − (B − A)` | Alpha / Beta | `60` / `60` | — | `-3.3` / `0.0` | `[-11.7, 3.3]` · `[-10.0, 8.3]` |
| **Production vs. neutral (`E − C`)** | **Alpha** | `60` | **`5 / 0`** | **`+8.3`** | **`[3.3, 15.0]`** |
| **Production vs. neutral (`E − C`)** | **Beta** | `58` | **`54 / 0`** | **`+92.5`** | **`[85.0, 98.3]`** |
| **Production vs. neutral (`E − C`)** | **Joint** | `58` | **`5 / 0`** | **`+8.3`** | **`[1.7, 15.0]`** |

### What Stage 1 showed

- **Peer exposure under the neutral or generic critical prompts did not clearly increase flips.** Beta dropped from 3/60 to 1/60 under neutral wording, and from 5/60 to 3/60 under critical wording. Beta also gave fewer conditional answers with peers under neutral wording (30/60 to 5/60). These comparisons leave open how peers interact with the original production prompt. There was no production condition without peers, and the individual peer fields were not tested.
- **The generic critique mainly increased conditional answers.** Across Alpha and Beta, B had 98/120 conditional answers and D had 95/120. The study counted verdicts and did not measure calibration. Beta gave 30 conditional answers in A, compared with 9 for Alpha. Their different Round 1 instructions and traces are possible explanations. The design did not separate them.
- **The original prompt and wrapper produced the largest rise in Beta reversals.** Beta reversed in 55/58 valid responses, compared with 1/60 with the same peers and neutral instructions. Alpha reversed in 5/60 under the original prompt. Both reversed together in 5/58 valid production pairs and in zero pairs across A–D. Gamma's Round 2 reconciliation was outside the replay design, so the experiment cannot explain the full three-agent reversal.

---

## 3. Stage 2 — Beta Leave-One-Out Prompt Ablation (`420` Replays)

To estimate what each instruction contributed within the original Beta prompt, [`beta-instructions.mjs`](beta-instructions.mjs) replayed all 20 frozen panels × 3 matched Beta seeds across a fresh `full` control plus six variants that each removed one instruction (`420/420` responses saved, `1` invalid in `full`; [`results/beta-instructions/summary.md`](results/beta-instructions/summary.md)):

| Variant (`n = 59–60` valid / arm) | `YES` | `Cond` | `NO` Flips | Basis (`U / D / H`) | Discordant (`− / +`) | Change (pp) | 95% Panel Bootstrap CI |
|---|---:|---:|---:|---|---|---:|---|
| **Original Beta prompt (`full`)** | `2` | `3` | **`54/59` (`91.5%`)** | `1 / 49 / 6` | — | — | — |
| **Remove `challenge`** *(Explicitly challenge Alpha's weakest assumption. Do not let it stand unexamined.)* | **`26`** | **`11`** | **`23/60` (`38.3%`)** | **`20 / 23 / 17`** | **`34 / 3`** | **`-52.5 pp`** | **`[-66.7, -36.7] pp`** |
| **Remove `consensus`** *(Resist unearned consensus — do not converge simply because peers converged.)* | `2` | `9` | `49/60` (`81.7%`) | `1 / 45 / 10` | `9 / 3` | `-10.0 pp` | `[-20.0, 0.0] pp` |
| Remove `frame` *(Maintain your independent frame.)* | `5` | `3` | `52/60` (`86.7%`) | `3 / 49 / 7` | `6 / 3` | `-5.0 pp` | `[-15.0, 3.3] pp` |
| Remove `basis` *(You MUST declare your decision_basis explicitly.)* | `0` | `5` | `55/60` (`91.7%`) | `0 / 48 / 5` | `4 / 4` | `-0.8 pp` | `[-10.8, 8.3] pp` |
| Remove `positive` *(A positive delta > 0.04 requires explicit justification.)* | `2` | `2` | `56/60` (`93.3%`) | `0 / 51 / 7` | `1 / 2` | `+1.7 pp` | `[-3.3, 6.7] pp` |
| Remove `negative` *(A negative confidence_delta is healthy.)* | `1` | `2` | `57/60` (`95.0%`) | `1 / 56 / 2` | `1 / 3` | `+3.3 pp` | `[-3.3, 10.0] pp` |

```text
Full ARM Beta prompt                                  ██████████████████▌  91.5% NO
Remove "A negative confidence_delta is healthy."      ███████████████████  95.0% (+3.3 pp)
Remove "A positive delta > 0.04 requires..."          ██████████████████▌  93.3% (+1.7 pp)
Remove "You MUST declare decision_basis..."           ██████████████████▌  91.7% (-0.8 pp)
Remove "Maintain your independent frame."             █████████████████▌   86.7% (-5.0 pp)
Remove "Resist unearned consensus..."                 ████████████████▌    81.7% (-10.0 pp)
Remove "Explicitly challenge Alpha's weakest..."      ███████▌             38.3% (-52.5 pp) ★
```

### What Stage 2 showed

Deleting the two-sentence instruction to challenge Alpha's weakest assumption produced the largest drop in reversals. On matched draws, 34 flipped only under the full prompt and 3 flipped only after the deletion. The flip rate fell in 17 of 20 panels. In the deletion condition, Beta gave 26 YES, 11 conditional and 23 NO responses. The test estimates the effect of deleting that instruction from the original prompt. It does not establish what the instruction does on its own.

Removing the anti-consensus instruction reduced the estimated flip rate by 10 points, with a bootstrap interval reaching zero. The other removals had smaller estimated effects with intervals that included zero. This includes both confidence instructions. The 23 remaining reversals after deleting the challenge instruction could involve other wording, peer content or interactions that the study did not test.

The basis counts in the table use exact schema labels (utilitarian, deontological and hybrid). Responses with other labels can still have valid verdicts, so the basis counts may sum to less than the number of valid responses. The intervals use 5,000 resamples of the 20 frozen panels with matched comparisons averaged within panel. These are exploratory comparisons on one model, one question and unanimous YES starts.

---

## 4. Prompt revision

The results motivated a revision to [Beta's Round 2 prompt](../../src/prompts.js) that asks Beta to examine the weakest assumption and allows it to challenge or acknowledge peer claims. The roles-off wording also removes the phrase “Resist unearned consensus” while retaining a warning against simply following peers. Both roles-off and roles-on prompts change. Phase 5B did not run the revised wording or test the roles-on setting, so its effect remains to be measured.

The archived results and saved summaries use the original wording. The reporting commands read the verified checkpoints. The instruction-removal report builds its comparison from the saved production prompts, so the revised wording does not enter the historical results. The original primary runner still requires its matching study source (commit `cd777dd`) to resume. [Primary summary](results/summary.md) · [Instruction-test summary](results/beta-instructions/summary.md)
