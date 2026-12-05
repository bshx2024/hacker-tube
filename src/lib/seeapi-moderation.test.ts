import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SeeApiModerator,
  collectTextValues,
  combineModerationOutcomes,
  extractMediaUrls,
  isModeratableImageUrl,
  parseModerationResult,
  splitTextForModeration,
  type FetchLike,
  type ModerationOutcome,
} from "./seeapi-moderation";

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const textResult = (flagged: boolean, categories: Record<string, boolean> = {}) => ({
  type: "json",
  data: {
    flagged,
    threshold: 0.5,
    categories: Object.fromEntries(
      Object.entries(categories).map(([name, isFlagged]) => [
        name,
        { score: isFlagged ? 0.95 : 0.02, flagged: isFlagged },
      ])
    ),
  },
});

interface Harness {
  moderator: SeeApiModerator;
  calls: string[];
  logs: string[];
  requests: RequestInit[];
}

function harness(
  handler: (url: string, callIndex: number) => Response | Promise<Response>,
  options: { apiKey?: string; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}
): Harness {
  const calls: string[] = [];
  const logs: string[] = [];
  const requests: RequestInit[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    calls.push(url);
    requests.push(init ?? {});
    return handler(url, calls.length);
  };
  const moderator = new SeeApiModerator({
    apiKey: options.apiKey ?? "test-key",
    baseUrl: "https://api.test",
    fetchImpl,
    sleep: options.sleep ?? (async () => {}),
    now: options.now ?? (() => Date.now()),
    logger: (line) => logs.push(line),
    maxRetries: 0,
    pollIntervalMs: 10,
  });
  return { moderator, calls, logs, requests };
}

const submitSucceeded = (result: unknown) =>
  jsonResponse({ id: "task_1", object: "inference", status: "succeeded", result, error: null });

const context = { stage: "input" as const, userId: "user_1" };

describe("SeeAPI moderation decisions", () => {
  it("blocks violating text", async () => {
    const { moderator, logs } = harness(() =>
      submitSucceeded(textResult(true, { sexual_explicit: true, sexual_minors: true }))
    );
    const outcome = await moderator.moderateText("bad text", context);
    assert.equal(outcome.allowed, false);
    assert.equal(outcome.blocked, true);
    assert.equal(outcome.flagged, true);
    assert.deepEqual(outcome.categories.sort(), ["sexual_explicit", "sexual_minors"]);
    assert.equal(outcome.taskIds[0], "task_1");
    assert.match(logs[0], /"action":"block"/);
  });

  it("allows safe text", async () => {
    const { moderator } = harness(() => submitSucceeded(textResult(false, { sexual_explicit: false })));
    const outcome = await moderator.moderateText("a database index talk", context);
    assert.equal(outcome.allowed, true);
    assert.equal(outcome.blocked, false);
    assert.equal(outcome.flagged, false);
  });

  it("blocks a violating image", async () => {
    const { moderator } = harness(() =>
      submitSucceeded({
        type: "json",
        data: { flagged: true, categories: { nsfw: ["nudity", { category: "sexual_suggestive" }], special_care: [] } },
      })
    );
    const outcome = await moderator.moderateImage("https://cdn.example.com/a.jpg", context);
    assert.equal(outcome.flagged, true);
    assert.deepEqual(outcome.categories.sort(), ["nudity", "sexual_suggestive"]);
  });

  it("allows a safe image", async () => {
    const { moderator } = harness(() =>
      submitSucceeded({ type: "json", data: { flagged: false, categories: { nsfw: [], special_care: [] } } })
    );
    const outcome = await moderator.moderateImage("https://cdn.example.com/a.jpg", context);
    assert.equal(outcome.allowed, true);
  });

  it("blocks a violating video", async () => {
    const { moderator } = harness(() =>
      submitSucceeded({
        type: "json",
        data: {
          flagged: true,
          output: {
            nsfw_detected: true,
            frames: [{ nsfw_detected: true, nsfw: ["nudity"], special: ["gore"] }],
          },
        },
      })
    );
    const outcome = await moderator.moderateVideo("https://cdn.example.com/a.mp4", context);
    assert.equal(outcome.flagged, true);
    assert.deepEqual(outcome.categories.sort(), ["gore", "nudity"]);
  });

  it("allows a safe video", async () => {
    const { moderator } = harness(() =>
      submitSucceeded({
        type: "json",
        data: { flagged: false, output: { nsfw_detected: false, frames: [{ nsfw_detected: false, nsfw: [], special: [] }] } },
      })
    );
    const outcome = await moderator.moderateVideo("https://cdn.example.com/a.mp4", context);
    assert.equal(outcome.allowed, true);
  });

  it("moderates all inputs in parallel", async () => {
    let started = 0;
    let releaseBarrier: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const { moderator } = harness(async () => {
      started += 1;
      if (started === 2) releaseBarrier();
      await barrier;
      return submitSucceeded({ type: "json", data: { flagged: false, categories: { nsfw: [], special_care: [] } } });
    });

    const gate = moderator.moderateInputs(
      { imageUrls: ["https://cdn.example.com/1.jpg", "https://cdn.example.com/2.jpg"] },
      {}
    );
    await Promise.race([
      gate,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("inputs were not moderated in parallel")), 1000).unref()
      ),
    ]);
    assert.equal(started, 2);
  });

  it("batches multiple text fields into a single moderation call", async () => {
    const { moderator, calls } = harness(() => submitSucceeded(textResult(false)));
    await moderator.moderateInputs({ texts: ["one", "two", "three"] }, {});
    assert.equal(calls.length, 1);
  });

  it("blocks a violating generated output", async () => {
    const { moderator, logs } = harness(() =>
      submitSucceeded(textResult(true, { sexual_explicit: true }))
    );
    const outcome = await moderator.moderateOutputs(
      { texts: ["generated note with bad content"] },
      { userId: "user_1" }
    );
    assert.equal(outcome.blocked, true);
    assert.equal(outcome.flagged, true);
    assert.match(logs[0], /"stage":"output"/);
  });

  it("skips empty inputs and allows when nothing needs checking", async () => {
    const { moderator, calls } = harness(() => submitSucceeded(textResult(false)));
    const outcome = await moderator.moderateInputs({ texts: ["", "   ", null], imageUrls: [] }, {});
    assert.equal(outcome.allowed, true);
    assert.equal(calls.length, 0);
  });
});

describe("SeeAPI Fail-Closed behavior", () => {
  it("fails closed when the API key is missing", async () => {
    const { moderator, calls } = harness(() => submitSucceeded(textResult(false)), { apiKey: "" });
    const outcome = await moderator.moderateText("hello", context);
    assert.equal(outcome.blocked, true);
    assert.equal(outcome.allowed, false);
    assert.deepEqual(outcome.reasons, ["missing_api_key"]);
    assert.equal(calls.length, 0);
  });

  it("fails closed on a network error", async () => {
    const { moderator } = harness(() => {
      throw new Error("socket exploded");
    });
    const outcome = await moderator.moderateText("hello", context);
    assert.equal(outcome.blocked, true);
    assert.deepEqual(outcome.reasons, ["request_failed"]);
  });

  it("fails closed on a timeout", async () => {
    const { moderator } = harness(() => {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    const outcome = await moderator.moderateText("hello", context);
    assert.equal(outcome.blocked, true);
    assert.deepEqual(outcome.reasons, ["timeout"]);
  });

  it("fails closed when the submit response has no task id", async () => {
    const { moderator } = harness(() => jsonResponse({ status: "processing" }));
    const outcome = await moderator.moderateText("hello", context);
    assert.equal(outcome.blocked, true);
    assert.deepEqual(outcome.reasons, ["missing_task_id"]);
  });

  it("fails closed on an HTTP error", async () => {
    const { moderator } = harness(() => jsonResponse({ error: "boom" }, 500));
    const outcome = await moderator.moderateText("hello", context);
    assert.equal(outcome.blocked, true);
    assert.deepEqual(outcome.reasons, ["http_500"]);
  });

  it("fails closed when the task fails", async () => {
    const { moderator } = harness(() =>
      jsonResponse({ id: "task_1", status: "failed", error: { code: "X", message: "raw upstream" } })
    );
    const outcome = await moderator.moderateText("hello", context);
    assert.equal(outcome.blocked, true);
    assert.deepEqual(outcome.reasons, ["task_failed"]);
  });

  it("fails closed when a succeeded task has an unparseable result", async () => {
    const { moderator } = harness(() => submitSucceeded(null));
    const outcome = await moderator.moderateText("hello", context);
    assert.equal(outcome.blocked, true);
    assert.deepEqual(outcome.reasons, ["invalid_result"]);
  });

  it("fails closed when polling exceeds the total timeout", async () => {
    let clock = 0;
    const { moderator } = harness(
      (url) =>
        url.includes("/v1/inferences/")
          ? jsonResponse({ id: "task_1", status: "processing" })
          : jsonResponse({ id: "task_1", status: "processing" }),
      { now: () => clock, sleep: async (ms) => { clock += ms + 60000; } }
    );
    const outcome = await moderator.moderateText("hello", context);
    assert.equal(outcome.blocked, true);
    assert.deepEqual(outcome.reasons, ["timeout"]);
  });

  it("polls until the task succeeds", async () => {
    const { moderator, calls } = harness((url, index) => {
      if (index === 1) return jsonResponse({ id: "task_9", status: "processing" });
      assert.match(url, /\/v1\/inferences\/task_9$/);
      return jsonResponse({ id: "task_9", status: "succeeded", result: textResult(false) });
    });
    const outcome = await moderator.moderateText("hello", context);
    assert.equal(outcome.allowed, true);
    assert.equal(calls.length, 2);
  });

  it("fails closed for blob: and relative image paths without calling the API", async () => {
    const { moderator, calls } = harness(() => submitSucceeded({ type: "json", data: { flagged: false, categories: { nsfw: [], special_care: [] } } }));
    for (const url of ["blob:https://site/123", "/images/a.jpg", "data:text/plain;base64,aGk="]) {
      const outcome = await moderator.moderateImage(url, context);
      assert.equal(outcome.blocked, true, url);
      assert.deepEqual(outcome.reasons, ["unmoderatable_input"], url);
    }
    assert.equal(calls.length, 0);
  });

  it("accepts an image data URL", async () => {
    const { moderator, calls } = harness(() =>
      submitSucceeded({ type: "json", data: { flagged: false, categories: { nsfw: [], special_care: [] } } })
    );
    const outcome = await moderator.moderateImage("data:image/png;base64,aGVsbG8=", context);
    assert.equal(outcome.allowed, true);
    assert.equal(calls.length, 1);
  });

  it("rejects non-http video URLs", async () => {
    const { moderator, calls } = harness(() => submitSucceeded({ type: "json", data: { flagged: false, output: { nsfw_detected: false } } }));
    const outcome = await moderator.moderateVideo("blob:https://site/123", context);
    assert.equal(outcome.blocked, true);
    assert.equal(calls.length, 0);
  });
});

describe("SeeAPI request shape", () => {
  it("sends the model, endpoint, provider, input and an Idempotency-Key", async () => {
    const { moderator, requests, calls } = harness(() => submitSucceeded(textResult(false)));
    await moderator.moderateText("hello", context);
    assert.equal(calls[0], "https://api.test/v1/inferences");
    const headers = requests[0].headers as Record<string, string>;
    assert.match(headers["Idempotency-Key"], /^ht-mod-input-text-/);
    assert.equal(headers.Authorization, "Bearer test-key");
    const body = JSON.parse(String(requests[0].body));
    assert.deepEqual(body, {
      model: "text-nsfw-filter",
      endpoint: "text-moderation",
      provider: "seeapi",
      input: { text: "hello" },
    });
  });

  it("uses a fresh Idempotency-Key per call", async () => {
    const { moderator, requests } = harness(() => submitSucceeded(textResult(false)));
    await moderator.moderateText("one", context);
    await moderator.moderateText("two", context);
    const first = (requests[0].headers as Record<string, string>)["Idempotency-Key"];
    const second = (requests[1].headers as Record<string, string>)["Idempotency-Key"];
    assert.notEqual(first, second);
  });
});

describe("Audit logging", () => {
  it("never logs user text, media URLs or raw upstream errors", async () => {
    const secretPrompt = "SECRET_PROMPT_MARKER";
    const secretUrl = "https://cdn.example.com/SECRET_IMAGE_MARKER.jpg";
    const { moderator, logs } = harness(() =>
      jsonResponse({ id: "task_1", status: "failed", error: { code: "RAW", message: "RAW_UPSTREAM_MARKER" } })
    );
    await moderator.moderateText(secretPrompt, context);
    await moderator.moderateImage(secretUrl, context);

    assert.equal(logs.length, 2);
    const joined = logs.join("\n");
    assert.doesNotMatch(joined, /SECRET_PROMPT_MARKER/);
    assert.doesNotMatch(joined, /SECRET_IMAGE_MARKER/);
    assert.doesNotMatch(joined, /RAW_UPSTREAM_MARKER/);

    const parsed = JSON.parse(logs[0].replace("[HT-MODERATION] ", ""));
    for (const key of ["stage", "endpoint", "action", "model", "categories", "elapsedMs", "userId"]) {
      assert.ok(key in parsed, `missing ${key}`);
    }
    assert.equal(parsed.stage, "input");
    assert.equal(parsed.endpoint, "text-moderation");
    assert.equal(parsed.action, "fail_closed");
    assert.equal(parsed.reason, "task_failed");
    assert.equal(parsed.userId, "user_1");
  });

  it("logs the client IP when there is no signed-in user", async () => {
    const { moderator, logs } = harness(() => submitSucceeded(textResult(false)));
    await moderator.moderateText("hello", { stage: "input", ip: "203.0.113.9" });
    const parsed = JSON.parse(logs[0].replace("[HT-MODERATION] ", ""));
    assert.equal(parsed.ip, "203.0.113.9");
  });
});

describe("Helpers", () => {
  it("splits long text into bounded chunks that preserve the content", () => {
    const text = `${"word ".repeat(4000)}\n${"tail ".repeat(3000)}`;
    const chunks = splitTextForModeration(text, 19000);
    assert.ok(chunks.length > 1);
    assert.ok(chunks.every((chunk) => chunk.length <= 19000));
    assert.equal(chunks.join(""), text);
    assert.deepEqual(splitTextForModeration("short"), ["short"]);
    assert.deepEqual(splitTextForModeration(""), []);
  });

  it("extracts nested image and video URLs, deduplicates and ignores audio", () => {
    const result = {
      status: "succeeded",
      result: {
        assets: [
          { type: "image", url: "https://cdn.example.com/asset-without-extension" },
          { type: "video", url: "https://cdn.example.com/asset-video" },
          { type: "audio", url: "https://cdn.example.com/song.mp3" },
        ],
        thumbnail_url: "https://cdn.example.com/thumb.jpg",
        nested: { image_url: "https://cdn.example.com/thumb.jpg" },
        frames: ["https://cdn.example.com/clip.mp4", "data:image/png;base64,aGVsbG8="],
      },
    };
    const { images, videos } = extractMediaUrls(result);
    assert.deepEqual(images.sort(), [
      "data:image/png;base64,aGVsbG8=",
      "https://cdn.example.com/asset-without-extension",
      "https://cdn.example.com/thumb.jpg",
    ]);
    assert.deepEqual(videos.sort(), [
      "https://cdn.example.com/asset-video",
      "https://cdn.example.com/clip.mp4",
    ]);
  });

  it("collects every nested text value", () => {
    const values = collectTextValues({
      a: "one",
      b: ["two", { c: "three", d: 4 }],
      e: null,
      f: "  ",
    });
    assert.deepEqual(values, ["one", "two", "three"]);
  });

  it("parses category flags even when the top-level flag is false", () => {
    assert.deepEqual(
      parseModerationResult("text", textResult(false, { violence: true })),
      { flagged: true, categories: ["violence"] }
    );
    assert.deepEqual(
      parseModerationResult("image", {
        type: "json",
        data: { flagged: false, categories: { nsfw: ["nudity"], special_care: [] } },
      }),
      { flagged: true, categories: ["nudity"] }
    );
    assert.equal(parseModerationResult("text", { type: "json", data: {} }), null);
    assert.equal(parseModerationResult("video", null), null);
  });

  it("validates image URL forms", () => {
    assert.equal(isModeratableImageUrl("https://cdn.example.com/a.jpg"), true);
    assert.equal(isModeratableImageUrl("data:image/jpeg;base64,aGVsbG8="), true);
    assert.equal(isModeratableImageUrl("data:image/svg+xml;base64,aGVsbG8="), false);
    assert.equal(isModeratableImageUrl("blob:https://site/1"), false);
    assert.equal(isModeratableImageUrl("/relative.png"), false);
  });

  it("combines outcomes with union categories and any-blocked semantics", () => {
    const allow: ModerationOutcome = {
      allowed: true, blocked: false, flagged: false, categories: [], taskIds: ["a"], reasons: [], elapsedMs: 10,
    };
    const block: ModerationOutcome = {
      allowed: false, blocked: true, flagged: true, categories: ["nudity"], taskIds: ["b"], reasons: [], elapsedMs: 20,
    };
    const failed: ModerationOutcome = {
      allowed: false, blocked: true, flagged: false, categories: [], taskIds: [], reasons: ["timeout"], elapsedMs: 30,
    };
    const combined = combineModerationOutcomes([allow, block, failed]);
    assert.equal(combined.blocked, true);
    assert.equal(combined.flagged, true);
    assert.deepEqual(combined.categories, ["nudity"]);
    assert.deepEqual(combined.taskIds, ["a", "b"]);
    assert.deepEqual(combined.reasons, ["timeout"]);
    assert.equal(combined.elapsedMs, 30);
    assert.equal(combineModerationOutcomes([]).allowed, true);
  });
});
