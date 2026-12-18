import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { chromium } from "playwright";
import { reverseGeocode } from "./geocode.js";
import { PORTAL_TIME_ZONE, submitServiceRequest, type ProblemRequest } from "./problem.js";
import { recordSubmission, submissionStats, type SubmissionOutcome } from "./submissions.js";
import options from "./options.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";

await fs.promises.mkdir(options.stateDir, { recursive: true, mode: 0o700 });

const browser = await chromium.launch({
  channel: "chromium",
  executablePath: options.chromiumPath,
});

const app = new Hono();

app.get("/ping", async (c) => {
  return c.text("Hello world", 200);
});

app.get("/stats", async (c) => {
  try {
    return c.json(await submissionStats());
  } catch (error) {
    console.error("Error reading submission stats:", error);
    return c.json({ message: "Submission stats unavailable" }, 500);
  }
});

async function reportProblem(
  problem: Omit<ProblemRequest, "imagePaths">, images: File[], requestId: string,
  logWithId: typeof console.info, setStep: (step: string) => void,
) {
  setStep("Store attachments");
  const imagePaths = await Promise.all(
    images.map(async (file, i) => {
      const filename = `${requestId}-${i}-${path.basename(file.name)}`;
      const filepath = path.join(options.stateDir, filename);

      const arrayBuffer = await file.arrayBuffer();
      await fs.promises.writeFile(filepath, Buffer.from(arrayBuffer));

      return filepath;
    }),
  );

  setStep("Start browser session");
  const context = await browser.newContext({ timezoneId: PORTAL_TIME_ZONE, serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    return await submitServiceRequest(page, { ...problem, imagePaths }, logWithId, setStep);
  } finally {
    await context.close().catch((error) => logWithId("Browser cleanup failed:", error));
  }
}

function readCoordinate(value: unknown, limit: number): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const number = Number(value);
  if (Number.isFinite(number) && Math.abs(number) <= limit) return number;
}

app.post("/problem", async (c) => {
  const requestId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const logWithId: typeof console.info = (...args) => console.info(`[${requestId}]`, ...args);
  logWithId("POST /problem");
  let step = "Validate request";
  let latitude: number | undefined;
  let longitude: number | undefined;
  const setStep = (value: string) => { step = value; };
  const record = async (outcome: SubmissionOutcome) => {
    await recordSubmission({ requestId, timestamp, latitude, longitude, ...outcome }).catch((error) => {
      console.error(`[${requestId}]`, "Could not persist submission outcome:", error);
    });
  };
  const fail = async (error: unknown, message: string, status: 400 | 502) => {
    console.error(`[${requestId}]`, `Submission failed at ${step}:`, error);
    await record({ outcome: "failure", step, error: error instanceof Error ? error.message : String(error) });
    return c.json({ success: false, message, requestId }, status);
  };
  let body;
  try {
    body = await c.req.parseBody();
  } catch (error) {
    return fail(error, "Invalid form body", 400);
  }
  const observedDatetime = new Date(typeof body.timestamp === "string" ? body.timestamp : "");
  latitude = readCoordinate(body.latitude, 90);
  longitude = readCoordinate(body.longitude, 180);
  const explicitAddress = typeof body.address === "string" ? body.address.trim() : "";
  const images: unknown = body["image[]"] ?? [];
  if (!Number.isFinite(observedDatetime.getTime()) || (!explicitAddress && (latitude === undefined || longitude === undefined))) {
    const message = "A valid timestamp and address or coordinates are required";
    return fail(message, message, 400);
  }
  if (!Array.isArray(images) || images.length > 3 || !images.every((image): image is File => image instanceof File && image.size > 0)) {
    const message = "Attach up to three non-empty files";
    return fail(message, message, 400);
  }
  try {
    setStep("Resolve incident address");
    const address = explicitAddress || await reverseGeocode(latitude!, longitude!);
    const serviceRequestNumber = await reportProblem({
      problemDetail: typeof body.problemDetail === "string" && body.problemDetail || "Blocked Bike Lane",
      observedDatetime,
      description: typeof body.description === "string" && body.description || "Vehicle parked in bike lane",
      address,
    }, images, requestId, logWithId, setStep);
    if (serviceRequestNumber === null) {
      await record({ outcome: "dry_run" });
      return c.json({ success: true, dryRun: true });
    }
    logWithId("Submission confirmed; 311 service request number:", serviceRequestNumber);
    await record({ outcome: "success", serviceRequestNumber });
    return c.json({ success: true, serviceRequestNumber, submittedAt: new Date().toISOString() });
  } catch (error) {
    return fail(error, "Could not confirm the 311 submission", 502);
  }
});

const server = serve({ fetch: app.fetch, port: options.port }, (info) => {
  console.log(`Server running on http://localhost:${info.port}`);
});

const shutdown = async () => {
  console.log("\nShutting down gracefully...");

  // Set a timeout to force kill if shutdown takes too long
  const forceKillTimeout = setTimeout(() => {
    console.error("Shutdown timeout - forcing exit");
    process.exit(1);
  }, 10000);

  try {
    await browser.close();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    clearTimeout(forceKillTimeout);
    process.exit(0);
  } catch (error) {
    console.error("Error during shutdown:", error);
    clearTimeout(forceKillTimeout);
    process.exit(1);
  }
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
