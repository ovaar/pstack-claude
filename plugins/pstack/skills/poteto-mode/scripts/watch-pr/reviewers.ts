// The reviewers --expect-review names, and which of them the head still lacks.
import type * as T from "./types.ts";

// REST spells a bot `name[bot]` and GraphQL spells it `name`.
export const reviewerKey = (login: string): string =>
  login.replace(/\[bot\]$/i, "").toLowerCase();
// A login is satisfied once its latest review, of any state, sits on the head.
export async function reviewersMissingOnHead(
  reader: T.GitHubReader,
  context: T.PrContext,
  head: string | null,
  expected: readonly string[]
): Promise<readonly string[]> {
  if (expected.length === 0) return [];
  const latest = new Map<string, string | null>();
  for (const review of await reader.reviewsOnPr(context))
    latest.set(reviewerKey(review.login), review.commitId);
  return expected.filter((login) => {
    const commit = latest.get(reviewerKey(login));
    return commit === undefined || commit !== head;
  });
}
