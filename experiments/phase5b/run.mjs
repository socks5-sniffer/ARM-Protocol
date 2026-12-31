// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  study, slots, targets, primary, fields, conditions,
  r1Messages, replayMessages, parseResponse,
} from "./design.mjs";
import {
  root, openManifest, screen, replayRows, filename, readCheckpoint, writeCheckpoint,
} from "./archive.mjs";
import { generate, preflight } from "./ollama.mjs";
import { writeReport } from "./report.mjs";

function plan() {
  const n = study.panels * study.draws * targets.length;
  console.log(`Phase 5B · ${study.model} · Q200 · roles off · think=false
Local Ollama only at 127.0.0.1:11434
Freeze ${study.panels} unanimous YES panels from up to ${study.maxAttempts} attempts (${slots.length} independent calls each).
Replay ${study.draws} matched draws per agent and condition for Alpha and Beta.
${primary.map(k => k + "  " + conditions[k]).join("\n")}
Primary total: ${primary.length * n} replays plus screening.
Optional --fields: ${fields.length * n} additional calls after the main study completes.
--freeze-only stops before replay. The same command resumes saved work.
Output: ${root}`);
}

// A second terminal must not sample a second copy of a draw. Recover the
// previous lock after a crash only if that local process is gone.
function acquireLock() {
  fs.mkdirSync(root, { recursive: true });
  const lock = path.join(root, "runner.lock");
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid Phase 5B lock file.");
    try {
      process.kill(pid, 0);
      throw new Error(`Phase 5B is already running (PID ${pid}).`);
    } catch (err) {
      if (err.code !== "ESRCH") throw err;
      fs.unlinkSync(lock);
    }
  }
  fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
  return () => fs.unlinkSync(lock);
}

async function saveCall(job, parent, messages) {
  const response = await generate(job, messages);
  const parsed = parseResponse(response, job.agent, !job.condition);
  const row = writeCheckpoint(filename(job), {
    parent, job, messages, response, ...parsed, saved: new Date().toISOString(),
  });
  console.log(`  ${filename(job)} · ${row.verdict ?? "INVALID " + row.invalid} · ${(response.latencyMs / 1000).toFixed(1)}s`);
}

async function freeze(manifest) {
  let state = screen(manifest);
  while (state.pending.length) {
    console.log(`R1 attempt ${state.pending[0].attempt}/${study.maxAttempts} · ${state.panels.size}/${study.panels} accepted`);
    for (const job of state.pending) {
      await saveCall(job, manifest.export_integrity_hash, r1Messages(job.agent));
    }
    state = screen(manifest);
  }
  if (state.panels.size !== study.panels) {
    writeReport();
    throw new Error("Screening cap reached without enough unanimous panels. No replays started.");
  }
  if (!state.frozen) state.frozen = writeCheckpoint("frozen.json", state.roster);
  console.log(`Frozen ${state.panels.size} panels from ${state.roster.attempts.length} attempts.`);
  return state;
}

async function run(options) {
  const followup = options.fields;
  const existing = readCheckpoint("manifest.json") ? screen(openManifest()) : null;
  if (followup && (!existing?.frozen || replayRows(existing, primary).some(r => !r.row))) {
    throw new Error("Complete the primary experiment before running --fields.");
  }
  const arms = followup ? fields : primary;
  if (existing?.frozen && (options["freeze-only"] || replayRows(existing, arms).every(r => r.row))) {
    console.log("This stage is complete. No calls needed.");
    return;
  }
  const manifest = openManifest(await preflight());
  const state = await freeze(manifest);
  if (options["freeze-only"]) return;
  const rows = replayRows(state, arms);
  let saved = rows.filter(r => r.row).length;
  console.log(`${followup ? "Field" : "Primary"} replays · ${saved}/${rows.length} already saved`);
  for (const { job, row } of rows) {
    if (row) continue;
    console.log(`[${++saved}/${rows.length}] panel ${job.attempt} · draw ${job.draw} · ${job.agent} · ${job.condition}`);
    const messages = replayMessages(job, state.panels.get(job.attempt));
    await saveCall(job, state.frozen.export_integrity_hash, messages);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      plan: { type: "boolean" }, help: { type: "boolean", short: "h" },
      "freeze-only": { type: "boolean" }, fields: { type: "boolean" },
    },
  });
  plan();
  if (values.plan || values.help) return;
  if (values["freeze-only"] && values.fields) throw new Error("Choose one stage.");
  const release = acquireLock();
  try {
    await run(values);
    writeReport();
    console.log(`Report saved to ${path.join(root, "summary.md")}`);
  } finally {
    release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(`Phase 5B stopped: ${err.message}`);
    console.error("Completed checkpoints are retained. Use the same command to resume.");
    process.exitCode = 1;
  });
}
