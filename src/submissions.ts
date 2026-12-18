import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import options from "./options.js";

export type SubmissionOutcome =
  | { outcome: "success"; serviceRequestNumber: string }
  | { outcome: "dry_run" }
  | { outcome: "failure"; step: string; error: string };

type SubmissionAttempt = SubmissionOutcome & {
  requestId: string;
  timestamp: string;
  latitude?: number;
  longitude?: number;
};

const filename = path.join(options.stateDir, "submissions.jsonl");

export async function recordSubmission(attempt: SubmissionAttempt) {
  await fs.appendFile(filename, JSON.stringify(attempt) + "\n", { mode: 0o600 });
}

export async function submissionStats() {
  const counts = { success: 0, failure: 0, dry_run: 0 };
  const recent: Array<Pick<SubmissionAttempt, "requestId" | "timestamp" | "outcome"> & { step?: string }> = [];
  const file = await fs.open(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return { counts, recent };
  const lines = createInterface({ input: createReadStream(filename, { fd: file.fd, autoClose: false }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const attempt = JSON.parse(line) as SubmissionAttempt;
      counts[attempt.outcome]++;
      recent.push({
        requestId: attempt.requestId,
        timestamp: attempt.timestamp,
        outcome: attempt.outcome,
        ...(attempt.outcome === "failure" ? { step: attempt.step } : {}),
      });
      if (recent.length > 20) recent.shift();
    }
  } finally {
    lines.close();
    await file.close();
  }
  return { counts, recent: recent.reverse() };
}
