import { describe, expect, it } from "bun:test";
import { fakeReader } from "./fakes.test-helper.ts";
import {
  context,
  dependencies,
  kinds,
  options,
  ticking,
} from "./policy.port.test-helper.ts";
import { runSimple } from "./policy.ts";
import type { ProgressVerdict } from "./types.ts";

describe("reviewers named with --expect-review", () => {
  const review = (login: string, commitId: string | null) => ({
    login,
    commitId,
  });
  const watch = async (
    reviews: readonly { login: string; commitId: string | null }[],
    expectedReviewers: readonly string[]
  ) => {
    const emitted: ProgressVerdict[] = [];
    const reader = fakeReader({ reviews, facts: { reviewDecision: null } });
    const verdict = await runSimple({
      dependencies: dependencies(reader, ticking(), emitted, 120),
      contexts: [context(60)],
      mode: "single",
      statusOnly: false,
      options: { ...options, expectedReviewers },
    });
    return { verdict, emitted: kinds(emitted) };
  };

  it("waits while the reviewer has no review, or only one on an older head", async () => {
    for (const reviews of [[], [review("review-bot", "old")]]) {
      const { verdict, emitted } = await watch(reviews, ["review-bot"]);
      expect(new Set(emitted)).toEqual(new Set(["WAITING:awaiting-review"]));
      expect(verdict).toMatchObject({
        kind: "TIMEOUT",
        reason: { kind: "awaiting-review", reviewers: ["review-bot"] },
      });
    }
  });

  it("is ready once the reviewer's latest review is on the head, in either bot spelling", async () => {
    for (const login of ["review-bot", "review-bot[bot]"]) {
      const { verdict } = await watch([review(login, "head")], ["review-bot"]);
      expect(verdict).toMatchObject({ kind: "READY" });
    }
  });

  it("uses the reviewer's latest review, not an earlier one on the head", async () => {
    const { verdict } = await watch(
      [review("review-bot[bot]", "head"), review("review-bot[bot]", "old")],
      ["review-bot"]
    );
    expect(verdict).toMatchObject({
      kind: "TIMEOUT",
      reason: { kind: "awaiting-review" },
    });
  });

  it("does not read reviews, or wait, without the flag", async () => {
    const { verdict } = await watch([], []);
    expect(verdict).toMatchObject({ kind: "READY" });
  });
});
