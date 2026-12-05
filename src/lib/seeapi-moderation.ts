/**
 * SeeAPI content moderation client.
 *
 * Wraps the SeeAPI inference API for the three moderation models used by
 * HackerTube:
 *   - text  -> `text-nsfw-filter`  (endpoint `text-moderation`)
 *   - image -> `nsfw-filter-2`     (endpoint `image-moderation`)
 *   - video -> `video-nsfw-filter` (endpoint `video-moderation`)
 *
 * Design rules:
 *   - The API key is read from `SEEAPI_API_KEY` only (optionally `SEEAPI_BASE_URL`).
 *   - Every failure mode (missing key, HTTP error, timeout, task failure,
 *     missing task id, malformed result, unmoderatable input) is Fail-Closed:
 *     `allowed` is false and `blocked` is true.
 *   - Audit logs never contain user text, media URLs, prompts or raw upstream
 *     errors. Only stage / endpoint / action / model / categories / taskId /
 *     elapsedMs / reason (+ userId or ip) are emitted.
 */

export type ModerationKind = "text" | "image" | "video";
export type ModerationStage = "input" | "output";

export interface ModerationContext {
  stage: ModerationStage;
  userId?: string;
  ip?: string;
}

export interface ModerationOutcome {
  /** True only when nothing was flagged and no moderation error occurred. */
  allowed: boolean;
  /** True when the request must be rejected (violation or moderation failure). */
  blocked: boolean;
  /** True only for an actual policy violation. */
  flagged: boolean;
  categories: string[];
  taskIds: string[];
  /** Short machine-readable reason codes for failures (never raw upstream text). */
  reasons: string[];
  elapsedMs: number;
}

export interface ModerationInputs {
  texts?: Array<string | null | undefined>;
  imageUrls?: Array<string | null | undefined>;
  videoUrls?: Array<string | null | undefined>;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface SeeApiModerationOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: (line: string) => void;
  /** Timeout for a single HTTP request. */
  requestTimeoutMs?: number;
  /** Total budget for submit + polling. */
  totalTimeoutMs?: number;
  pollIntervalMs?: number;
  maxRetries?: number;
}

export const SEEAPI_MODERATION_MODELS = {
  text: { model: "text-nsfw-filter", endpoint: "text-moderation" },
  image: { model: "nsfw-filter-2", endpoint: "image-moderation" },
  video: { model: "video-nsfw-filter", endpoint: "video-moderation" },
} as const;

export const MODERATION_MAX_TEXT_LENGTH = 19000;

const DEFAULT_BASE_URL = "https://api.seeapi.com";
const TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "canceled",
  "cancelled",
  "refunded",
  "expired",
]);
const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;
const VIDEO_EXTENSIONS = /\.(mp4|m4v|mov|webm|mkv|avi)$/i;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function unique(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimeoutError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError";
}

function emptyOutcome(): ModerationOutcome {
  return {
    allowed: true,
    blocked: false,
    flagged: false,
    categories: [],
    taskIds: [],
    reasons: [],
    elapsedMs: 0,
  };
}

/** Combines per-item outcomes into one gate decision. */
export function combineModerationOutcomes(outcomes: ModerationOutcome[]): ModerationOutcome {
  if (outcomes.length === 0) return emptyOutcome();
  return {
    allowed: outcomes.every((outcome) => outcome.allowed),
    blocked: outcomes.some((outcome) => outcome.blocked),
    flagged: outcomes.some((outcome) => outcome.flagged),
    categories: unique(outcomes.flatMap((outcome) => outcome.categories)),
    taskIds: unique(outcomes.flatMap((outcome) => outcome.taskIds)),
    reasons: unique(outcomes.flatMap((outcome) => outcome.reasons)),
    elapsedMs: Math.max(...outcomes.map((outcome) => outcome.elapsedMs)),
  };
}

/** Splits long text into chunks accepted by the text moderation endpoint. */
export function splitTextForModeration(
  text: string,
  maxLength: number = MODERATION_MAX_TEXT_LENGTH
): string[] {
  if (!text) return [];
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    let cut = remaining.lastIndexOf("\n", maxLength);
    if (cut < maxLength * 0.5) cut = remaining.lastIndexOf(" ", maxLength);
    if (cut < maxLength * 0.5) cut = maxLength;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/** Recursively collects non-empty string values from a JSON-like value. */
export function collectTextValues(value: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      if (node.trim()) out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (isRecord(node)) {
      Object.values(node).forEach(walk);
    }
  };
  walk(value);
  return out;
}

/**
 * Extracts image/video media URLs from an arbitrary generation result.
 * Understands URL extensions, data URLs and `{ type: "image", url }` assets.
 */
export function extractMediaUrls(value: unknown): { images: string[]; videos: string[] } {
  const images = new Set<string>();
  const videos = new Set<string>();

  const classify = (candidate: string, hint?: ModerationKind): void => {
    const url = candidate.trim();
    if (!url) return;
    const isHttp = /^https?:\/\//i.test(url);
    const isData = /^data:/i.test(url);
    // Bare labels such as `type: "image"` are not media URLs.
    if (!isHttp && !isData) return;
    if (/^data:image\//i.test(url)) {
      images.add(url);
      return;
    }
    if (/^data:video\//i.test(url)) {
      videos.add(url);
      return;
    }
    if (!isHttp) return; // other data URLs (audio/text) are not moderated media
    let pathname = url;
    try {
      pathname = new URL(url).pathname;
    } catch {
      // keep the raw string
    }
    if (VIDEO_EXTENSIONS.test(pathname) || hint === "video") {
      videos.add(url);
    } else if (IMAGE_EXTENSIONS.test(pathname) || hint === "image") {
      images.add(url);
    }
  };

  const walk = (node: unknown, hint?: ModerationKind): void => {
    if (typeof node === "string") {
      classify(node, hint);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, hint));
      return;
    }
    if (!isRecord(node)) return;

    const typeHint = typeof node.type === "string" ? node.type.toLowerCase() : "";
    const objectHint: ModerationKind | undefined =
      typeHint === "image" || typeHint === "video"
        ? (typeHint as ModerationKind)
        : typeHint === "audio"
          ? undefined
          : hint;

    for (const [key, child] of Object.entries(node)) {
      let keyHint: ModerationKind | undefined = objectHint;
      if (/video/i.test(key)) keyHint = "video";
      else if (/image|thumbnail|poster|photo/i.test(key)) keyHint = "image";
      walk(child, keyHint);
    }
  };

  walk(value);
  return { images: Array.from(images), videos: Array.from(videos) };
}

function normalizeCategory(item: unknown): string | null {
  if (typeof item === "string") return item;
  if (!isRecord(item)) return null;
  for (const key of ["category", "label", "name", "type"]) {
    const value = item[key];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

function normalizeCategoryList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeCategory).filter((item): item is string => Boolean(item));
}

/**
 * Parses a SeeAPI inference result into a flag decision.
 * Returns null when the payload is not a recognizable moderation report
 * (callers must Fail-Closed on null).
 */
export function parseModerationResult(
  kind: ModerationKind,
  result: unknown
): { flagged: boolean; categories: string[] } | null {
  if (!isRecord(result) || !isRecord(result.data)) return null;
  const data = result.data;

  if (kind === "text") {
    if (typeof data.flagged !== "boolean" && !isRecord(data.categories)) return null;
    const categories: string[] = [];
    if (isRecord(data.categories)) {
      for (const [name, value] of Object.entries(data.categories)) {
        if (isRecord(value) && value.flagged === true) categories.push(name);
      }
    }
    return { flagged: data.flagged === true || categories.length > 0, categories };
  }

  if (kind === "image") {
    const categories = isRecord(data.categories)
      ? [
          ...normalizeCategoryList(data.categories.nsfw),
          ...normalizeCategoryList(data.categories.special_care),
        ]
      : [];
    if (typeof data.flagged !== "boolean" && categories.length === 0) return null;
    return { flagged: data.flagged === true || categories.length > 0, categories: unique(categories) };
  }

  // video
  const output = isRecord(data.output) ? data.output : null;
  if (typeof data.flagged !== "boolean" && !output) return null;
  const categories: string[] = [];
  let frameFlagged = false;
  const frames = output && Array.isArray(output.frames) ? output.frames : [];
  for (const frame of frames) {
    if (!isRecord(frame)) continue;
    if (frame.nsfw_detected === true) frameFlagged = true;
    categories.push(...normalizeCategoryList(frame.nsfw), ...normalizeCategoryList(frame.special));
  }
  const nsfwDetected = output?.nsfw_detected === true;
  return {
    flagged: data.flagged === true || nsfwDetected || frameFlagged || categories.length > 0,
    categories: unique(categories),
  };
}

/** True for HTTPS/HTTP URLs or image data URLs accepted by the image model. */
export function isModeratableImageUrl(url: string): boolean {
  if (/^https?:\/\//i.test(url)) return true;
  return /^data:image\/(png|jpe?g);base64,/i.test(url);
}

/** True for HTTPS/HTTP URLs. */
export function isModeratableRemoteUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

interface ParsedOutcome {
  flagged: boolean;
  categories: string[];
}

export class SeeApiModerator {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly logger: (line: string) => void;
  private readonly requestTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxRetries: number;

  constructor(options: SeeApiModerationOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.SEEAPI_API_KEY;
    this.baseUrl = (options.baseUrl ?? process.env.SEEAPI_BASE_URL ?? DEFAULT_BASE_URL).replace(
      /\/+$/,
      ""
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? ((line) => console.log(line));
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
    this.totalTimeoutMs = options.totalTimeoutMs ?? 120000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
    this.maxRetries = options.maxRetries ?? 1;
  }

  moderateText(text: string, context: ModerationContext): Promise<ModerationOutcome> {
    return this.run("text", { text }, context);
  }

  moderateImage(imageUrl: string, context: ModerationContext): Promise<ModerationOutcome> {
    return this.run("image", { image_url: imageUrl }, context, isModeratableImageUrl(imageUrl));
  }

  moderateVideo(videoUrl: string, context: ModerationContext): Promise<ModerationOutcome> {
    return this.run("video", { video_url: videoUrl }, context, isModeratableRemoteUrl(videoUrl));
  }

  /** Moderates every provided input in parallel; any failure blocks the gate. */
  async moderateInputs(
    inputs: ModerationInputs,
    context: Omit<ModerationContext, "stage">
  ): Promise<ModerationOutcome> {
    return this.moderateAll(inputs, context, "input");
  }

  /** Moderates every generated output in parallel; any failure blocks the gate. */
  async moderateOutputs(
    inputs: ModerationInputs,
    context: Omit<ModerationContext, "stage">
  ): Promise<ModerationOutcome> {
    return this.moderateAll(inputs, context, "output");
  }

  private async moderateAll(
    inputs: ModerationInputs,
    context: Omit<ModerationContext, "stage">,
    stage: ModerationStage
  ): Promise<ModerationOutcome> {
    const tasks: Array<Promise<ModerationOutcome>> = [];

    // All text fields are concatenated and chunked, so one request costs at
    // most a couple of text moderation calls instead of one call per field.
    const joinedText = (inputs.texts ?? [])
      .filter((text): text is string => typeof text === "string" && text.trim().length > 0)
      .join("\n\n");
    for (const chunk of splitTextForModeration(joinedText)) {
      tasks.push(this.moderateText(chunk, { ...context, stage }));
    }
    for (const imageUrl of inputs.imageUrls ?? []) {
      if (imageUrl) tasks.push(this.moderateImage(imageUrl, { ...context, stage }));
    }
    for (const videoUrl of inputs.videoUrls ?? []) {
      if (videoUrl) tasks.push(this.moderateVideo(videoUrl, { ...context, stage }));
    }
    return combineModerationOutcomes(await Promise.all(tasks));
  }

  private idempotencyKey(kind: ModerationKind, context: ModerationContext): string {
    const random =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return `ht-mod-${context.stage}-${kind}-${random}`;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const response = await this.fetchImpl(url, {
          ...init,
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
        if ((response.status === 429 || response.status >= 500) && attempt < this.maxRetries) {
          await this.sleep(this.retryAfterMs(response) ?? 800);
          continue;
        }
        return response;
      } catch (error) {
        lastError = error;
        if (isTimeoutError(error) || attempt >= this.maxRetries) throw error;
        await this.sleep(500);
      }
    }
    throw lastError;
  }

  private retryAfterMs(response: Response): number | null {
    const header = response.headers?.get?.("retry-after");
    if (!header) return null;
    const seconds = Number(header);
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, 10000) : null;
  }

  private async run(
    kind: ModerationKind,
    input: Record<string, unknown>,
    context: ModerationContext,
    moderatable: boolean = true
  ): Promise<ModerationOutcome> {
    const started = this.now();
    const { model, endpoint } = SEEAPI_MODERATION_MODELS[kind];
    const taskIds: string[] = [];

    const finish = (
      decision: ParsedOutcome | null,
      reason?: string
    ): ModerationOutcome => {
      const flagged = decision?.flagged === true;
      const failed = !decision || Boolean(reason);
      const outcome: ModerationOutcome = {
        allowed: !flagged && !failed,
        blocked: flagged || failed,
        flagged,
        categories: decision?.categories ?? [],
        taskIds: unique(taskIds),
        reasons: reason ? [reason] : [],
        elapsedMs: Math.max(0, this.now() - started),
      };
      const log: Record<string, unknown> = {
        stage: context.stage,
        endpoint,
        action: outcome.flagged ? "block" : outcome.blocked ? "fail_closed" : "allow",
        model,
        categories: outcome.categories,
        taskId: outcome.taskIds[0],
        elapsedMs: outcome.elapsedMs,
      };
      if (context.userId) log.userId = context.userId;
      else if (context.ip) log.ip = context.ip;
      if (outcome.reasons.length > 0) log.reason = outcome.reasons.join(",");
      this.logger(`[HT-MODERATION] ${JSON.stringify(log)}`);
      return outcome;
    };

    if (!moderatable) return finish(null, "unmoderatable_input");
    if (!this.apiKey) return finish(null, "missing_api_key");

    try {
      const submit = await this.request(`${this.baseUrl}/v1/inferences`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": this.idempotencyKey(kind, context),
        },
        body: JSON.stringify({ model, endpoint, provider: "seeapi", input }),
      });
      if (!submit.ok) return finish(null, `http_${submit.status}`);

      let payload = (await submit.json()) as Record<string, unknown>;
      const taskId = typeof payload.id === "string" ? payload.id : "";
      if (!taskId) return finish(null, "missing_task_id");
      taskIds.push(taskId);

      let status = typeof payload.status === "string" ? payload.status : "";
      while (!TERMINAL_STATUSES.has(status)) {
        if (this.now() - started > this.totalTimeoutMs) return finish(null, "timeout");
        await this.sleep(this.pollIntervalMs);
        const poll = await this.request(
          `${this.baseUrl}/v1/inferences/${encodeURIComponent(taskId)}`,
          { method: "GET", headers: { Authorization: `Bearer ${this.apiKey}` } }
        );
        if (!poll.ok) return finish(null, `http_${poll.status}`);
        payload = (await poll.json()) as Record<string, unknown>;
        status = typeof payload.status === "string" ? payload.status : "";
      }

      if (status !== "succeeded") return finish(null, `task_${status}`);
      const parsed = parseModerationResult(kind, payload.result);
      if (!parsed) return finish(null, "invalid_result");
      return finish(parsed);
    } catch (error) {
      return finish(null, isTimeoutError(error) ? "timeout" : "request_failed");
    }
  }
}

let defaultModerator: SeeApiModerator | null = null;

export function getSeeApiModerator(): SeeApiModerator {
  if (!defaultModerator) defaultModerator = new SeeApiModerator();
  return defaultModerator;
}

/** Input gate for user-supplied content (runs before billing / upstream calls). */
export function moderateInput(
  inputs: ModerationInputs,
  context: { userId?: string; ip?: string } = {}
): Promise<ModerationOutcome> {
  return getSeeApiModerator().moderateInputs(inputs, context);
}

/** Output gate for generated results (runs before returning / marking success). */
export function moderateOutput(
  inputs: ModerationInputs,
  context: { userId?: string; ip?: string } = {}
): Promise<ModerationOutcome> {
  return getSeeApiModerator().moderateOutputs(inputs, context);
}
