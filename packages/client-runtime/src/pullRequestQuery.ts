import type { PullRequestListFilters } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

const REVIEW_VALUES: Record<string, PullRequestListFilters["review"]> = {
  approved: "approved",
  changes_requested: "changes-requested",
  "changes-requested": "changes-requested",
  required: "review-required",
  "review-required": "review-required",
  none: "none",
};
const CHECKS_VALUES: Record<string, PullRequestListFilters["checks"]> = {
  success: "passing",
  passing: "passing",
  failure: "failing",
  failing: "failing",
};

// `\"` escapes a quote unless a space, comma or the end follows: then it closes after a literal `\`.
const QUOTED = String.raw`"((?:[^"\\]|\\"(?![\s,]|$)|\\)*)"`;
const QUERY_TOKEN = new RegExp(String.raw`(?:[^\s"]|${QUOTED})+`, "g");
const QUOTED_OR_STRAY_QUOTE = new RegExp(String.raw`${QUOTED}|"`, "g");
const LIST_ITEM = new RegExp(String.raw`(?:[^,"]|${QUOTED})+`, "g");
const MAX_QUALIFIER_VALUES = 10;
const MAX_QUALIFIER_LENGTH = 200;
const MAX_TEXT_LENGTH = 200;

function boundedText(value: string, limit: number): string {
  return value.slice(0, splitsSurrogatePair(value, limit) ? limit - 1 : limit).trim();
}

function qualifierValue(raw: string): string {
  return raw
    .replace(QUOTED_OR_STRAY_QUOTE, (_, quoted?: string) => (quoted ?? "").replaceAll('\\"', '"'))
    .trim();
}

function splitQualifierList(raw: string): string[] {
  return (raw.match(LIST_ITEM) ?? [])
    .map((part) => qualifierValue(part))
    .filter((part) => part.length > 0);
}

/** `me` and `@me` both name the viewer; logins are case-insensitive. */
function authorKey(login: string): string {
  return login.toLowerCase().replace(/^@me$/, "me");
}

function boundedNames(names: ReadonlyArray<string>): string[] {
  return names
    .slice(0, MAX_QUALIFIER_VALUES)
    .map((name) => boundedText(name, MAX_QUALIFIER_LENGTH))
    .filter((name) => name.length > 0);
}

export function parsePullRequestQuery(raw: string): {
  readonly text: string;
  readonly filters: PullRequestListFilters;
} {
  const text: string[] = [];
  const labels: string[][] = [];
  const excludedLabels: string[] = [];
  // `null` once two different logins are named: GitHub ORs them, the contract carries one.
  let author: string | null | undefined;
  let draft: PullRequestListFilters["draft"];
  let review: PullRequestListFilters["review"];
  let checks: PullRequestListFilters["checks"];
  for (const [token] of raw.matchAll(QUERY_TOKEN)) {
    const qualifier = /^(-?)([A-Za-z][A-Za-z0-9_-]*):(.*)$/.exec(token);
    const value = qualifier === null ? "" : qualifierValue(qualifier[3] ?? "");
    const negated = qualifier?.[1] === "-";
    const qualifierKey = value.length === 0 ? "" : (qualifier?.[2]?.toLowerCase() ?? "");
    switch (qualifierKey) {
      case "label": {
        const names = boundedNames(splitQualifierList(qualifier?.[3] ?? ""));
        if (names.length === 0) break;
        if (negated) excludedLabels.push(...names);
        else labels.push(names);
        continue;
      }
      case "author": {
        if (negated) break;
        const login = boundedText(value, MAX_QUALIFIER_LENGTH);
        if (author === undefined) author = login;
        else if (author === null || authorKey(author) !== authorKey(login)) author = null;
        continue;
      }
      case "draft":
        if (value.toLowerCase() !== "true" && value.toLowerCase() !== "false") break;
        draft = (value.toLowerCase() === "true") !== negated ? "only" : "hide";
        continue;
      case "review": {
        const key = value.toLowerCase();
        const decision =
          !negated && Object.hasOwn(REVIEW_VALUES, key) ? REVIEW_VALUES[key] : undefined;
        if (decision === undefined) break;
        review = decision;
        continue;
      }
      case "status":
      case "checks": {
        const key = value.toLowerCase();
        const state =
          !negated && Object.hasOwn(CHECKS_VALUES, key) ? CHECKS_VALUES[key] : undefined;
        if (state === undefined) break;
        checks = state;
        continue;
      }
      // GitHub's own search qualifiers, not labels: the list sets scope and order itself.
      case "is":
        if (value.toLowerCase() === "draft") draft = negated ? "hide" : "only";
        continue;
      case "archived":
      case "state":
      case "repo":
      case "org":
      case "user":
      case "sort":
        continue;
      case "":
        break;
      default:
        // GitHub also scopes PR searches with `type:pr`; keep other `type:*` tokens as labels.
        if (!negated && qualifierKey === "type" && value.toLowerCase() === "pr") continue;
        if (!value.startsWith("/")) {
          const namespace = `${qualifier?.[2] ?? ""}:`;
          const names = boundedNames(
            splitQualifierList(`${namespace}${qualifier?.[3] ?? ""}`)
              .map((name, index) =>
                index === 0 || name.includes(":") ? name : `${namespace}${name}`,
              )
              .filter((name, index) => index > 0 || name !== namespace),
          );
          if (names.length === 0) break;
          if (negated) excludedLabels.push(...names);
          else labels.push(names);
          continue;
        }
    }
    text.push(token);
  }
  return {
    text: boundedText(text.join(" "), MAX_TEXT_LENGTH),
    filters: {
      ...(labels.length === 0 ? {} : { labels: labels.slice(0, MAX_QUALIFIER_VALUES) }),
      ...(excludedLabels.length === 0
        ? {}
        : { excludedLabels: excludedLabels.slice(0, MAX_QUALIFIER_VALUES) }),
      ...(typeof author === "string" ? { author } : {}),
      ...(draft === undefined ? {} : { draft }),
      ...(review === undefined ? {} : { review }),
      ...(checks === undefined ? {} : { checks }),
    },
  };
}

/**
 * The Draft menu shows a typed `draft:` qualifier, so picking another value has to take the
 * qualifier out of the query: left in, it would keep outranking whatever the menu stores.
 */
export function applyPullRequestDraftFilterChange(
  query: string,
  menuFilters: PullRequestListFilters,
  next: PullRequestListFilters,
) {
  const typedDraft = parsePullRequestQuery(query).filters.draft;
  if (next.draft === (typedDraft ?? menuFilters.draft))
    return { query, filters: { ...next, draft: menuFilters.draft } };
  return {
    query:
      typedDraft === undefined
        ? query
        : [...query.matchAll(QUERY_TOKEN)]
            .map(([token]) => token)
            .filter((token) => parsePullRequestQuery(token).filters.draft === undefined)
            .join(" "),
    filters: next,
  };
}
