import { defineRule, type ESTree } from "@oxlint/plugins";

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"]);
const RAW_DATE_FORMAT_METHODS = new Set([
  "toLocaleTimeString",
  "toLocaleDateString",
  "getHours",
  "getMinutes",
]);
const RAW_CLIPBOARD_METHODS = new Set(["writeText", "readText"]);

const MESSAGES = {
  dateFormat:
    "Use ~/timestampFormat (formatDayAwareTimestamp, formatDateTimeTimestamp, formatShortTimestamp) instead of raw Date/Intl clock formatting (see primitives.json).",
  clipboard:
    "Use useCopyToClipboard, writeTextToClipboard, or readTextFromClipboard from ~/hooks/useCopyToClipboard instead of raw navigator.clipboard (see primitives.json).",
  intersectionObserver:
    "Use observeIntersection from ~/lib/observeIntersection instead of constructing IntersectionObserver directly (see primitives.json).",
  localStorage:
    "Use useLocalStorage, getLocalStorageItem, setLocalStorageItem, or removeLocalStorageItem from ~/hooks/useLocalStorage instead of raw localStorage (see primitives.json).",
} as const;

function unwrapChain(node: ESTree.Node): ESTree.Node {
  return node.type === "ChainExpression" ? node.expression : node;
}

function staticPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.property.type === "Literal" && typeof node.property.value === "string") {
    return node.property.value;
  }
  return null;
}

function isGlobalOrNamed(node: ESTree.Node, name: string): boolean {
  const inner = unwrapChain(node);
  if (inner.type === "Identifier") return inner.name === name;
  if (inner.type !== "MemberExpression") return false;
  const obj = unwrapChain(inner.object);
  return (
    obj.type === "Identifier" && GLOBAL_OBJECTS.has(obj.name) && staticPropertyName(inner) === name
  );
}

function isIntlDateTimeFormat(node: ESTree.Node): boolean {
  const inner = unwrapChain(node);
  if (inner.type !== "MemberExpression") return false;
  return staticPropertyName(inner) === "DateTimeFormat" && isGlobalOrNamed(inner.object, "Intl");
}

function isNavigatorClipboard(node: ESTree.Node): boolean {
  const inner = unwrapChain(node);
  if (inner.type !== "MemberExpression") return false;
  return staticPropertyName(inner) === "clipboard" && isGlobalOrNamed(inner.object, "navigator");
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow bypassing canonical platform wrappers in primitives.json (timestampFormat, useCopyToClipboard, observeIntersection, useLocalStorage).",
    },
  },
  create(context) {
    return {
      NewExpression(node) {
        if (isGlobalOrNamed(node.callee, "IntersectionObserver")) {
          context.report({ node: node.callee, message: MESSAGES.intersectionObserver });
          return;
        }
        if (isIntlDateTimeFormat(node.callee)) {
          context.report({ node: node.callee, message: MESSAGES.dateFormat });
        }
      },

      CallExpression(node) {
        const callee = unwrapChain(node.callee);
        if (isIntlDateTimeFormat(callee)) {
          context.report({ node: callee, message: MESSAGES.dateFormat });
          return;
        }
        if (callee.type !== "MemberExpression") return;
        const method = staticPropertyName(callee);
        if (method === null) return;

        if (RAW_DATE_FORMAT_METHODS.has(method)) {
          context.report({ node, message: MESSAGES.dateFormat });
          return;
        }
        if (RAW_CLIPBOARD_METHODS.has(method) && isNavigatorClipboard(callee.object)) {
          context.report({ node, message: MESSAGES.clipboard });
        }
      },

      MemberExpression(node) {
        const obj = unwrapChain(node.object);
        if (obj.type === "Identifier" && obj.name === "localStorage") {
          context.report({ node, message: MESSAGES.localStorage });
          return;
        }
        if (
          obj.type === "Identifier" &&
          GLOBAL_OBJECTS.has(obj.name) &&
          staticPropertyName(node) === "localStorage"
        ) {
          context.report({ node, message: MESSAGES.localStorage });
        }
      },
    };
  },
});
