import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const mocks = vi.hoisted(() => ({
  serve: vi.fn(),
  submit: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  geocode: vi.fn().mockResolvedValue("382 Bridge St"),
}));

vi.mock("@hono/node-server", () => ({ serve: mocks.serve }));
vi.mock("playwright", () => ({
  chromium: { launch: async () => ({
    newContext: async () => ({ newPage: async () => ({}), close: mocks.close }),
  }) },
}));
vi.mock("./problem.js", () => ({
  PORTAL_TIME_ZONE: "America/New_York",
  submitServiceRequest: mocks.submit,
}));
vi.mock("./geocode.js", () => ({ reverseGeocode: mocks.geocode }));

let stateRoot: string;
let stateDir: string;
let fetchApp: (request: Request) => Promise<Response>;

beforeAll(async () => {
  stateRoot = await mkdtemp(path.join(tmpdir(), "pimbl-test-"));
  stateDir = path.join(stateRoot, "state");
  vi.stubEnv("PIMBL_STATE_DIR", stateDir);
  await import("./index.js");
  fetchApp = mocks.serve.mock.calls[0]?.[0].fetch;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(stateRoot, { recursive: true, force: true });
});

function postProblem(overrides: Record<string, string> = {}) {
  const body = new FormData();
  for (const [key, value] of Object.entries({
    timestamp: "2025-11-03T11:51:00-05:00", latitude: "40.69", longitude: "-73.99", ...overrides,
  })) body.append(key, value);
  body.append("image[]", new Blob(["fake photo"], { type: "image/jpeg" }), "fixture.jpg");
  return fetchApp(new Request("http://local.test/problem", { method: "POST", body }));
}

test("records success, dry-run and failures without reporting a failed attempt as submitted", async () => {
  const initial = await fetchApp(new Request("http://local.test/stats"));
  expect(await initial.json()).toEqual({ counts: { success: 0, failure: 0, dry_run: 0 }, recent: [] });

  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    mocks.submit.mockImplementationOnce(async (_page, _problem, _log, setStep) => {
      setStep("What: fill incident details");
      throw new Error("Mock portal timeout");
    });
    const failed = await postProblem();
    expect(failed.status).toBe(502);
    const { requestId } = await failed.json();
    expect(error).toHaveBeenCalledWith(`[${requestId}]`, "Submission failed at What: fill incident details:", expect.any(Error));
    expect(mocks.close).toHaveBeenCalledTimes(1);
    const ping = await fetchApp(new Request("http://local.test/ping"));
    expect(ping.status).toBe(200);

    mocks.submit.mockResolvedValueOnce("311-12345678");
    const succeeded = await postProblem();
    expect(succeeded.status).toBe(200);
    expect(await succeeded.json()).toMatchObject({ success: true, serviceRequestNumber: "311-12345678" });
    expect(info).toHaveBeenCalledWith(expect.any(String), "Submission confirmed; 311 service request number:", "311-12345678");
    expect(mocks.submit.mock.calls[1]?.[1]).toMatchObject({ address: "382 Bridge St", imagePaths: [expect.stringMatching(/fixture\.jpg$/)] });

    mocks.submit.mockResolvedValueOnce(null);
    const dryRun = await postProblem();
    expect(await dryRun.json()).toEqual({ success: true, dryRun: true });
    const invalid = await postProblem({ latitude: "" });
    expect(invalid.status).toBe(400);
    expect(mocks.submit).toHaveBeenCalledTimes(3);

    const records = (await readFile(path.join(stateDir, "submissions.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(records[0]).toMatchObject({ requestId, latitude: 40.69, longitude: -73.99, outcome: "failure", step: "What: fill incident details", error: "Mock portal timeout" });
    expect(records[1]).toMatchObject({ outcome: "success", serviceRequestNumber: "311-12345678" });

    const stats = await fetchApp(new Request("http://local.test/stats"));
    const data = await stats.json();
    expect(data.counts).toEqual({ success: 1, failure: 2, dry_run: 1 });
    expect(data.recent.map(({ outcome }: { outcome: string }) => outcome)).toEqual(["failure", "dry_run", "success", "failure"]);
    expect(data.recent[3]).toEqual({ requestId, timestamp: expect.any(String), outcome: "failure", step: "What: fill incident details" });
    expect(JSON.stringify(data)).not.toContain("311-12345678");
  } finally {
    info.mockRestore();
    error.mockRestore();
  }
});
