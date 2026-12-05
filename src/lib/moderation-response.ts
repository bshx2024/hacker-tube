import { NextResponse } from "next/server";
import type { ModerationOutcome } from "./seeapi-moderation";

/**
 * Builds the HTTP response for a blocked moderation gate.
 *
 * - Policy violation or unmoderatable client input -> 400.
 * - Moderation unavailable (missing key, timeout, upstream failure) -> 503.
 *
 * Both are Fail-Closed: the caller must return this response and stop.
 */
export function moderationBlockedResponse(outcome: ModerationOutcome): NextResponse {
  const isClientError =
    outcome.flagged || outcome.reasons.includes("unmoderatable_input");

  if (outcome.flagged) {
    return NextResponse.json(
      {
        error: "content_policy_violation",
        message:
          "This content was blocked by our content safety policy. Please revise it and try again.",
      },
      { status: 400 }
    );
  }

  return NextResponse.json(
    {
      error: isClientError ? "invalid_content" : "content_safety_unavailable",
      message: isClientError
        ? "This content could not be checked against our safety policy. Please revise it and try again."
        : "Content safety check could not be completed. Please try again later.",
    },
    { status: isClientError ? 400 : 503 }
  );
}

/** Best-effort client IP for audit logs (never returned to the client). */
export function clientIpFrom(request: Request): string | undefined {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("cf-connecting-ip") || undefined;
}
