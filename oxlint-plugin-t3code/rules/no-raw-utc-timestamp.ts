import { defineRule, type ESTree } from "@oxlint/plugins";

const MESSAGE =
  "Format timestamps with ~/timestampFormat (formatDayAwareTimestamp, formatDateTimeTimestamp, formatShortTimestamp) so they respect the user's timezone and timestampFormat setting.";

const ISO_SLICE_END_OFFSETS = new Set([10, 16, 19]);

const TIMESTAMP_FIELD_NAMES = new Set([
  "timestampUtc",
  "timestamp_utc",
  "scanned_at",
  "scannedAt",
  "cargoLastRun",
  "last_run",
  "createdAt",
  "updatedAt",
  "submitted_at",
  "submittedAt",
  "completedAt",
  "startedAt",
  "endedAt",
  "expiresAt",
  "proposedAt",
]);

const RAW_UTC_JSX_FIELD_NAMES = new Set(["timestampUtc", "timestamp_utc", "scanned_at"]);

function unwrapChain(node: ESTree.Node): ESTree.Node {
  return node.type === "ChainExpression" ? node.expression : node;
}

function terminalName(node: ESTree.Node): string | null {
  const inner = unwrapChain(node);
  if (inner.type === "Identifier") return inner.name;
  if (
    inner.type === "MemberExpression" &&
    !inner.computed &&
    inner.property.type === "Identifier"
  ) {
    return inner.property.name;
  }
  return null;
}

function isStringLiteral(node: ESTree.Node | undefined, value: string): boolean {
  return node?.type === "Literal" && node.value === value;
}

function isNumberLiteral(node: ESTree.Node | undefined): number | null {
  return node?.type === "Literal" && typeof node.value === "number" ? node.value : null;
}

function isToIsoStringCall(node: ESTree.Node): boolean {
  const inner = unwrapChain(node);
  if (inner.type !== "CallExpression") return false;
  const callee = unwrapChain(inner.callee);
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    callee.property.name === "toISOString"
  );
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow slicing or rendering raw UTC ISO timestamps directly in web UI components; use ~/timestampFormat instead.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = unwrapChain(node.callee);
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.property.type !== "Identifier"
        ) {
          return;
        }
        const method = callee.property.name;

        if (
          method === "replace" &&
          node.arguments.length >= 2 &&
          isStringLiteral(node.arguments[0], "T") &&
          isStringLiteral(node.arguments[1], " ")
        ) {
          context.report({ node, message: MESSAGE });
          return;
        }

        if (method === "slice") {
          if (isToIsoStringCall(callee.object)) {
            context.report({ node, message: MESSAGE });
            return;
          }
          const field = terminalName(callee.object);
          const start = isNumberLiteral(node.arguments[0]);
          const end = isNumberLiteral(node.arguments[1]);
          if (
            field !== null &&
            TIMESTAMP_FIELD_NAMES.has(field) &&
            start === 0 &&
            end !== null &&
            ISO_SLICE_END_OFFSETS.has(end)
          ) {
            context.report({ node, message: MESSAGE });
          }
        }
      },

      JSXExpressionContainer(node) {
        if (node.parent?.type === "JSXAttribute") return;
        const field = terminalName(node.expression);
        if (field !== null && RAW_UTC_JSX_FIELD_NAMES.has(field)) {
          context.report({ node: node.expression, message: MESSAGE });
        }
      },
    };
  },
});
