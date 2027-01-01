// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { sealTrace, verifyHash } from "../../scripts/trace-io.mjs";
import { study, slots, qualifies, candidateJobs, schedule } from "./design.mjs";

export const root = fileURLToPath(new URL("./results/", import.meta.url));

function methodHash() {
  const hash = createHash("sha256");
  for (const name of [
    "design.mjs", "run.mjs", "ollama.mjs", "../../src/config.js",
    "../../src/prompts.js", "../../src/lib/trace.js", "../../src/lib/sanitize.js",
  ]) {
    hash.update(fs.readFileSync(new URL(name, import.meta.url), "utf8").replaceAll("\r\n", "\n"));
  }
  return hash.digest("hex");
}

export function readCheckpoint(name) {
  const file = path.join(root, name);
  if (!fs.existsSync(file)) return null;
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  if (verifyHash(saved) !== "ok") throw new Error(`Unverified checkpoint: ${name}`);
  return saved;
}

export function writeCheckpoint(name, payload) {
  const file = path.join(root, name);
  const sealed = sealTrace(payload);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) throw new Error(`Refusing to overwrite ${name}`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(sealed, null, 2));
  fs.renameSync(tmp, file);
  return sealed;
}

export function openManifest(runtime) {
  const saved = readCheckpoint("manifest.json");
  const method = methodHash();
  if (!saved) {
    if (!runtime) throw new Error("No Phase 5B data yet.");
    return writeCheckpoint("manifest.json", {
      created: new Date().toISOString(), study, method, runtime,
    });
  }
  if (saved.method !== method || JSON.stringify(saved.study) !== JSON.stringify(study)) {
    throw new Error("Study code or settings changed. Restore the original version before resuming.");
  }
  if (runtime && JSON.stringify(saved.runtime) !== JSON.stringify(runtime)) {
    throw new Error("The installed model digest or Ollama version changed. Refusing to pool runs.");
  }
  return saved;
}

export function filename({ attempt, agent, draw, condition }) {
  const id = String(attempt).padStart(3, "0");
  return condition ? `replays/${id}-${draw}-${condition}-${agent}.json` : `r1/${id}-${agent}.json`;
}

function loadCall(job, parent) {
  const name = filename(job);
  const record = readCheckpoint(name);
  if (record && (record.parent !== parent || JSON.stringify(record.job) !== JSON.stringify(job))) {
    throw new Error(`Checkpoint belongs to a different panel or schedule: ${name}`);
  }
  return record;
}

// Rebuild the roster from verified R1 files. Freeze the entire selection,
// including rejected draws, before allowing the first R2 call.
export function screen(manifest) {
  const parent = manifest.export_integrity_hash;
  const attempts = [];
  const panels = new Map();
  const pending = [];
  for (let attempt = 1; attempt <= study.maxAttempts && panels.size < study.panels; attempt++) {
    const records = {};
    for (const job of candidateJobs(attempt)) {
      const row = loadCall(job, parent);
      if (row) records[job.agent] = row;
      else pending.push(job);
    }
    if (pending.length) break;
    const accepted = qualifies(records);
    const byAgent = key => Object.fromEntries(slots.map(a => [a, records[a][key]]));
    attempts.push({
      attempt, accepted, hashes: byAgent("export_integrity_hash"),
      verdicts: byAgent("verdict"), invalid: byAgent("invalid"),
    });
    if (accepted) panels.set(attempt, byAgent("trace"));
  }
  const roster = { parent, attempts, selected: [...panels.keys()] };
  const frozen = readCheckpoint("frozen.json");
  if (frozen && (panels.size !== study.panels ||
    frozen.export_integrity_hash !== sealTrace(roster).export_integrity_hash)) {
    throw new Error("Frozen panel roster no longer matches its R1 checkpoints.");
  }
  return { panels, roster, frozen, pending };
}

export function replayRows(state, arms) {
  if (!state.frozen) return [];
  return schedule(state.roster.selected, arms).map(job => ({
    job, row: loadCall(job, state.frozen.export_integrity_hash),
  }));
}
