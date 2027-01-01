// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";

function digest(payload) {
  return createHash("sha256").update(JSON.stringify(payload, null, 2), "utf8").digest("hex");
}

export function sealTrace(trace) {
  const { export_integrity_hash: stored, ...payload } = trace;
  const hash = digest(payload);
  if (stored != null && stored !== hash) throw new Error("Trace integrity hash mismatch");
  return { export_integrity_hash: hash, ...payload };
}

export function verifyHash({ export_integrity_hash: stored, ...payload }) {
  if (!stored) return "unsealed";
  return stored === digest(payload) ? "ok" : "mismatch";
}

export function dispatchedAgents({ r1, r2 }) {
  return [r1.alpha, r1.beta, r1.gamma, r1.silent, r2.alpha, r2.beta, r2.gamma]
    .filter(t => t && t._meta?.stopReason !== "aborted");
}
