import { describe, expect, it } from "@effect/vitest";

import { redactCookieBlocks } from "./logCookieBlocks.ts";
import { joinContinuedLine } from "./logContinuation.ts";
import { redactLogLine } from "./logFileGuard.ts";
import { buildRecentTail, formatRedactedCommand } from "./jobMetricFilter.ts";
import { resolveCommandTerminalOutcome } from "./commandJobParser.ts";
import { DISCARD_REST_OF_LINE, splitLogLines } from "./extractors.ts";

// Neutral synthetic cookie values, built at run time so no literal looks like a live session.
const fill = (char: string, length: number) => char.repeat(length);
const SID = `sid0${fill("x1", 10)}`;
const CSRF = `csrf${fill("y2", 10)}`;
const PREF = `pref${fill("z3", 6)}`;
const B64 = `${fill("c2Vzc2lvbg", 2)}==`;

const expectNoSecrets = (redacted: string, secrets: ReadonlyArray<string>) => {
  for (const secret of secrets) expect(redacted).not.toContain(secret);
};

describe("redactLogLine Cookie headers", () => {
  it.each(["Cookie", "cookie", "COOKIE", "CoOkIe"])("redacts a bare %s header line", (name) => {
    const line = `${name}: session=${SID}; theme=${PREF}`;
    expect(redactLogLine(line)).toBe(`${name}: session=[REDACTED]; theme=[REDACTED]`);
  });

  it("redacts a single cookie and curl verbose request headers", () => {
    expect(redactLogLine(`Cookie: sid=${SID}`)).toBe("Cookie: sid=[REDACTED]");
    expect(redactLogLine(`> Cookie: sid=${SID}; csrf=${CSRF}`)).toBe(
      "> Cookie: sid=[REDACTED]; csrf=[REDACTED]",
    );
  });

  it("redacts the whole value when it holds = (base64) and keeps names", () => {
    const redacted = redactLogLine(`Cookie: blob=${B64}; sid=${SID}`);
    expect(redacted).toBe("Cookie: blob=[REDACTED]; sid=[REDACTED]");
    expectNoSecrets(redacted, [B64, "=="]);
  });

  it("handles empty values, nameless values and stray punctuation", () => {
    expect(redactLogLine("Cookie: empty=; sid=")).toBe("Cookie: [REDACTED]; [REDACTED]");
    expect(redactLogLine(`Cookie: ${SID}`)).toBe("Cookie: [REDACTED]");
    expect(redactLogLine(`Cookie: a=${SID};; b=${CSRF};`)).toBe(
      "Cookie: a=[REDACTED];; b=[REDACTED];",
    );
    const punct = `${fill("!#$%&*+-.^_|~", 2)}`;
    expect(redactLogLine(`Cookie: p="${punct}"; q=${PREF},${CSRF}`)).toBe(
      "Cookie: p=[REDACTED]; q=[REDACTED]",
    );
  });

  it("redacts prefixed cookie header names", () => {
    expect(redactLogLine(`X-Session-Cookie: ${SID}`)).toBe("X-Session-Cookie: [REDACTED]");
  });
});

describe("redactLogLine Set-Cookie headers", () => {
  it.each(["Set-Cookie", "set-cookie", "SET-COOKIE"])(
    "keeps the %s attributes and redacts the value",
    (name) => {
      const line = `${name}: sid=${SID}; Path=/; Domain=example.test; HttpOnly; Secure; SameSite=Lax`;
      expect(redactLogLine(line)).toBe(
        `${name}: sid=[REDACTED]; Path=/; Domain=example.test; HttpOnly; Secure; SameSite=Lax`,
      );
    },
  );

  it("keeps Max-Age and an Expires date with its comma", () => {
    const line = `< Set-Cookie: sid=${B64}; Max-Age=3600; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Partitioned`;
    expect(redactLogLine(line)).toBe(
      "< Set-Cookie: sid=[REDACTED]; Max-Age=3600; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Partitioned",
    );
  });

  it("redacts every cookie of a folded Set-Cookie line", () => {
    const line = `Set-Cookie: sid=${SID}; Path=/, csrf=${CSRF}; Expires=Thu, 01 Jan 2027 00:00:00 GMT; Secure`;
    const redacted = redactLogLine(line);
    expectNoSecrets(redacted, [SID, CSRF]);
    expect(redacted).toBe(
      "Set-Cookie: sid=[REDACTED]; Path=/, csrf=[REDACTED]; Expires=Thu, 01 Jan 2027 00:00:00 GMT; Secure",
    );
  });

  it("redacts unknown Set-Cookie attributes", () => {
    expect(redactLogLine(`Set-Cookie: sid=${SID}; Extra=${CSRF}; Flag`)).toBe(
      "Set-Cookie: sid=[REDACTED]; Extra=[REDACTED]; [REDACTED]",
    );
  });
});

describe("redactLogLine curl cookie arguments", () => {
  it("redacts single- and double-quoted -H / --header cookies and keeps the rest", () => {
    expect(
      redactLogLine(`curl -sS -H 'Cookie: sid=${SID}; csrf=${CSRF}' https://example.test/a`),
    ).toBe("curl -sS -H 'Cookie: sid=[REDACTED]; csrf=[REDACTED]' https://example.test/a");
    expect(
      redactLogLine(
        `curl --header "Set-Cookie: sid=${SID}; Path=/; HttpOnly" https://example.test`,
      ),
    ).toBe('curl --header "Set-Cookie: sid=[REDACTED]; Path=/; HttpOnly" https://example.test');
  });

  it("stops an unquoted one-word header at the next space", () => {
    expect(redactLogLine(`curl -H Cookie:sid=${SID} https://example.test/a`)).toBe(
      "curl -H Cookie:sid=[REDACTED] https://example.test/a",
    );
    expect(redactLogLine(`wget --header=Cookie:sid=${SID} https://example.test/a`)).toBe(
      "wget --header=Cookie:sid=[REDACTED] https://example.test/a",
    );
  });

  it.each([
    ["-b single-quoted", `curl -b 'sid=${SID}; pref=${PREF}' https://example.test`],
    ["-b double-quoted", `curl -b "sid=${SID}; pref=${PREF}" https://example.test`],
    ["--cookie double-quoted", `curl --cookie "sid=${SID}; pref=${PREF}" https://example.test`],
    ["--cookie=", `curl --cookie='sid=${SID}; pref=${PREF}' https://example.test`],
  ])("redacts %s cookie data", (_label, line) => {
    const redacted = redactLogLine(line);
    expectNoSecrets(redacted, [SID, PREF]);
    expect(redacted).toContain("sid=[REDACTED]; pref=[REDACTED]");
    expect(redacted).toContain("https://example.test");
  });

  it("redacts unquoted and attached cookie data", () => {
    expect(redactLogLine(`curl -b sid=${SID} https://example.test`)).toBe(
      "curl -b sid=[REDACTED] https://example.test",
    );
    expect(redactLogLine(`/usr/bin/curl -bsid=${SID} https://example.test`)).toBe(
      "/usr/bin/curl -bsid=[REDACTED] https://example.test",
    );
    expect(redactLogLine(`curl --cookie=sid=${B64} https://example.test`)).toBe(
      "curl --cookie=sid=[REDACTED] https://example.test",
    );
  });

  it("leaves cookie file names, cookie jars and non-curl -b flags", () => {
    for (const line of [
      "curl -b cookies.txt https://example.test",
      "curl --cookie jar.txt --cookie-jar out.txt https://example.test",
      "git checkout -b feature-branch",
    ]) {
      expect(redactLogLine(line)).toBe(line);
    }
  });
});

describe("redactLogLine JSON cookie fields", () => {
  it("redacts a JSON cookie string and keeps other fields", () => {
    const json = JSON.stringify({ cookie: `sid=${SID}; pref=1`, accept: "text/plain" });
    expect(redactLogLine(json)).toBe(
      '{"cookie":"sid=[REDACTED]; pref=[REDACTED]","accept":"text/plain"}',
    );
  });

  it("redacts a JSON Set-Cookie string and keeps attributes", () => {
    const json = JSON.stringify({ "Set-Cookie": `sid=${SID}; Path=/; HttpOnly` });
    expect(redactLogLine(json)).toBe('{"Set-Cookie":"sid=[REDACTED]; Path=/; HttpOnly"}');
  });

  it("redacts every string of a set-cookie array", () => {
    const json = JSON.stringify({
      headers: { "set-cookie": [`sid=${SID}; Path=/; Secure`, `csrf=${CSRF}; SameSite=Strict`] },
      status: 200,
    });
    const redacted = redactLogLine(json);
    expectNoSecrets(redacted, [SID, CSRF]);
    expect(redacted).toBe(
      '{"headers":{"set-cookie":["sid=[REDACTED]; Path=/; Secure","csrf=[REDACTED]; SameSite=Strict"]},"status":200}',
    );
  });

  it("redacts the values of a cookies object and keeps its keys", () => {
    const json = JSON.stringify({ cookies: { sid: SID, csrf: CSRF, empty: "" }, ok: true });
    expect(redactLogLine(json)).toBe(
      '{"cookies":{"sid":"[REDACTED]","csrf":"[REDACTED]","empty":""},"ok":true}',
    );
  });

  it("redacts escaped quotes inside a JSON cookie value", () => {
    const json = JSON.stringify({ cookie: `sid="${SID}"; pref=${PREF}` });
    const redacted = redactLogLine(json);
    expectNoSecrets(redacted, [SID, PREF]);
    expect(redacted).toBe('{"cookie":"sid=[REDACTED]; pref=[REDACTED]"}');
  });

  it("keeps a null cookie field and a JSON array of header strings", () => {
    expect(redactLogLine('{"cookie":null,"a":1}')).toBe('{"cookie":null,"a":1}');
    expect(redactLogLine(`["Cookie: sid=${SID}", "Accept: */*"]`)).toBe(
      '["Cookie: sid=[REDACTED]", "Accept: */*"]',
    );
  });

  it("redacts a Python-style single-quoted header dict", () => {
    expect(redactLogLine(`{'Cookie': 'sid=${SID}; pref=${PREF}', 'Host': 'example.test'}`)).toBe(
      "{'Cookie': 'sid=[REDACTED]; pref=[REDACTED]', 'Host': 'example.test'}",
    );
  });

  it("redacts an unclosed quoted cookie value to the end of the line", () => {
    const redacted = redactLogLine(`curl -H 'Cookie: sid=${SID}; csrf=${CSRF}`);
    expectNoSecrets(redacted, [SID, CSRF]);
    expect(redactLogLine(`curl -b 'sid=${SID}`)).toBe("curl -b 'sid=[REDACTED]");
  });
});

describe("redactLogLine cookie review regressions", () => {
  it("redacts a value that runs into other text with spaces", () => {
    const logfmt = redactLogLine(`level=info cookie=${SID} path=/x status=200`);
    expectNoSecrets(logfmt, [SID]);
    expect(logfmt).toBe("level=info cookie=[REDACTED]");
    expect(redactLogLine(`Cookie: ${SID} trace=${PREF}`)).toBe("Cookie: [REDACTED]");
  });

  it("redacts every cookie of an unquoted value after a quoted key", () => {
    expect(redactLogLine(`"Cookie": sid=${SID}; b=${CSRF}`)).toBe(
      '"Cookie": sid=[REDACTED]; b=[REDACTED]',
    );
    expect(redactLogLine(`{"cookie": sid=${SID}; b=${CSRF}, "x": 1}`)).toBe(
      '{"cookie": sid=[REDACTED]; b=[REDACTED], "x": 1}',
    );
  });

  it("redacts cookies in JSON escaped inside a JSON string", () => {
    const inner = JSON.stringify({ cookie: `sid=${SID}`, x: "keep" });
    const outer = JSON.stringify({ msg: inner });
    const redacted = redactLogLine(outer);
    expectNoSecrets(redacted, [SID]);
    expect(redacted).toBe(String.raw`{"msg":"{\"cookie\":\"sid=[REDACTED]\",\"x\":\"keep\"}"}`);
    expect(redactLogLine(String.raw`set-cookie\": \"sid=${SID}; Path=/\"`)).toBe(
      String.raw`set-cookie\": \"sid=[REDACTED]; Path=/\"`,
    );
  });

  it("redacts combined curl short flags", () => {
    expect(redactLogLine(`curl -sb sid=${SID} https://example.test`)).toBe(
      "curl -sb sid=[REDACTED] https://example.test",
    );
    expect(redactLogLine(`curl -Lb 'sid=${SID}' https://example.test`)).toBe(
      "curl -Lb 'sid=[REDACTED]' https://example.test",
    );
    expect(redactLogLine(`curl -HCookie:sid=${SID} https://example.test`)).toBe(
      "curl -HCookie:sid=[REDACTED] https://example.test",
    );
    expect(redactLogLine(`curl -sH Cookie:sid=${SID} https://example.test`)).toBe(
      "curl -sH Cookie:sid=[REDACTED] https://example.test",
    );
  });

  it("keeps -b data with no = because curl reads it as a cookie file name", () => {
    const line = "curl -b 'session-jar' https://example.test";
    expect(redactLogLine(line)).toBe(line);
  });

  it("leaves header names with no separator before cookie", () => {
    const line = "mycookie: value";
    expect(redactLogLine(line)).toBe(line);
  });
});

describe("redactLogLine cookie playbook review regressions", () => {
  it("redacts a quoted cookie value inside double-encoded JSON", () => {
    const inner = JSON.stringify({ cookie: `sid="${SID}"; pref=${PREF}`, x: "keep" });
    const redacted = redactLogLine(JSON.stringify({ msg: inner }));
    expectNoSecrets(redacted, [SID, PREF]);
    expect(redacted).toContain(String.raw`\"x\":\"keep\"`);
    const triple = JSON.stringify({ msg: JSON.stringify({ msg: inner }) });
    expectNoSecrets(redactLogLine(triple), [SID, PREF]);
  });

  it("redacts curl cookie data quoted in the middle of the shell word", () => {
    const redacted = redactLogLine(`curl -b first="one; sid=${SID}" https://example.test`);
    expectNoSecrets(redacted, [SID]);
    expect(redacted).toContain("https://example.test");
    expect(redactLogLine(`curl --cookie a='x y; sid=${SID}' https://example.test`)).toBe(
      "curl --cookie 'a=[REDACTED]; sid=[REDACTED]' https://example.test",
    );
    const header = redactLogLine(`curl -H Cookie:a="one; sid=${SID}" https://example.test`);
    expectNoSecrets(header, [SID]);
    expect(header).toContain("https://example.test");
  });
});

describe("redactLogLine cookie second playbook review regressions", () => {
  it("redacts an opaque value with one Base64 padding character", () => {
    const padded = `${fill("b3BhcXVl", 3)}=`;
    for (const line of [`cookie=${padded}`, `Cookie: ${padded}`, `{"cookie":"${padded}"}`]) {
      expectNoSecrets(redactLogLine(line), [padded.slice(0, -1)]);
    }
  });

  it("redacts a value the shell joins onto a quoted header", () => {
    for (const line of [
      `curl -H 'Cookie: sid='${SID} https://example.test`,
      `curl -H "Cookie: sid="${SID}'; csrf='${CSRF} https://example.test`,
      `curl -H 'Set-Cookie: sid='${SID}'; Path=/' https://example.test`,
    ]) {
      const redacted = redactLogLine(line);
      expectNoSecrets(redacted, [SID, CSRF]);
      expect(redacted).toContain("https://example.test");
    }
  });
});

describe("redactLogLine cookie third playbook review regressions", () => {
  it("redacts an opaque value with two Base64 padding characters", () => {
    const padded = `${fill("b3BhcXVl", 3)}YQ==`;
    for (const line of [`cookie=${padded}`, `Cookie: ${padded}`, "cookie=YQ=="]) {
      expect(redactLogLine(line)).toMatch(/^(cookie=|Cookie: )\[REDACTED\]$/);
    }
  });

  it("redacts curl cookie data in a JSON field that starts with curl", () => {
    const redacted = redactLogLine(
      JSON.stringify({ cmd: `curl -b sid=${SID} https://example.test` }),
    );
    expectNoSecrets(redacted, [SID]);
    expect(redacted).toContain("sid=[REDACTED]");
  });

  it("redacts a colon-led value the shell joins onto a quoted header", () => {
    const redacted = redactLogLine(`curl -H 'Cookie: sid=':${SID} https://example.test`);
    expectNoSecrets(redacted, [SID]);
    expect(redacted).toContain("https://example.test");
  });
});

describe("redactLogLine cookie fourth playbook review regressions", () => {
  it("redacts escaped-quoted curl cookie data in a JSON-logged command", () => {
    const cmd = `curl -b "a=1; sid=${SID}" https://example.test`;
    const redacted = redactLogLine(JSON.stringify({ cmd }));
    expectNoSecrets(redacted, [SID]);
    expect(redacted).toBe(
      String.raw`{"cmd":"curl -b \"a=[REDACTED]; sid=[REDACTED]\" https://example.test"}`,
    );
  });

  it("redacts combined curl options with digits before b", () => {
    expect(redactLogLine(`curl -4b sid=${SID} https://example.test`)).toBe(
      "curl -4b sid=[REDACTED] https://example.test",
    );
  });

  it("redacts a joined value that starts with a bracket after a header quote", () => {
    for (const line of [
      `curl -H 'Cookie: sid='}${SID} https://example.test`,
      `curl -H "Cookie: sid="]${SID} https://example.test`,
    ]) {
      expectNoSecrets(redactLogLine(line), [SID]);
    }
  });

  it("redacts curl cookie data in a logged argv list", () => {
    const argv = JSON.stringify({
      argv: ["curl", "-b", `a=1; sid=${SID}`, "--cookie", `b=${CSRF}`],
    });
    const redacted = redactLogLine(argv);
    expectNoSecrets(redacted, [SID, CSRF]);
    expect(redacted).toBe(
      '{"argv":["curl","-b","a=[REDACTED]; sid=[REDACTED]","--cookie","b=[REDACTED]"]}',
    );
    const file = "['curl', '-b', 'jar.txt']";
    expect(redactLogLine(file)).toBe(file);
  });

  it("redacts an attached cookie option inside a quoted argv element", () => {
    for (const line of [
      JSON.stringify({ argv: ["curl", `--cookie=sid=${SID}`, "https://example.test"] }),
      JSON.stringify({ argv: ["curl", `-bsid=${SID}`, "https://example.test"] }),
      `['curl', '--cookie=a=1; sid=${SID}', 'https://example.test']`,
    ]) {
      const redacted = redactLogLine(line);
      expectNoSecrets(redacted, [SID]);
      expect(redacted).toContain("https://example.test");
    }
  });

  it("redacts a Fetch-style [name, value] Cookie header pair", () => {
    const pairs = JSON.stringify([
      ["Accept", "*/*"],
      ["Cookie", `sid=${SID}; pref=${PREF}`],
    ]);
    expect(redactLogLine(pairs)).toBe(
      '[["Accept","*/*"],["Cookie","sid=[REDACTED]; pref=[REDACTED]"]]',
    );
    const tuple = redactLogLine(`[('set-cookie', 'sid=${SID}; Path=/')]`);
    expect(tuple).toBe("[('set-cookie', 'sid=[REDACTED]; Path=/')]");
  });

  it("redacts a cookie flag and data quoted as separate shell words", () => {
    for (const line of [
      `curl '-b' 'sid=${SID}' https://example.test`,
      `curl "--cookie" "a=1; sid=${SID}" https://example.test`,
      `curl '-b' sid=${SID} https://example.test`,
      `curl "-b"sid=${SID} https://example.test`,
      `curl '-b''sid=${SID}' https://example.test`,
      `curl '-HCookie: sid=${SID}' https://example.test`,
    ]) {
      const redacted = redactLogLine(line);
      expectNoSecrets(redacted, [SID]);
      expect(redacted).toContain("https://example.test");
    }
    expect(redactLogLine("curl '-b' 'jar.txt' https://example.test")).toBe(
      "curl '-b' 'jar.txt' https://example.test",
    );
  });

  it("redacts an attached -H header after a digit flag and curl.exe commands", () => {
    expect(redactLogLine(`curl -4HCookie:sid=${SID} https://example.test`)).toBe(
      "curl -4HCookie:sid=[REDACTED] https://example.test",
    );
    for (const line of [
      `curl.exe -b sid=${SID} https://example.test`,
      `C:\\tools\\CURL.EXE -b sid=${SID} https://example.test`,
    ]) {
      expectNoSecrets(redactLogLine(line), [SID]);
    }
  });

  it("redacts a value the shell joins onto a quoted word that starts with -H or -b", () => {
    for (const line of [
      `curl '-HCookie: sid='${SID} https://example.test`,
      `curl "-HCookie: a=1; sid="${SID} https://example.test`,
      `curl '-bsid='${SID} https://example.test`,
      `curl "--cookie=a=1; sid="${SID} https://example.test`,
    ]) {
      const redacted = redactLogLine(line);
      expectNoSecrets(redacted, [SID]);
      expect(redacted).toContain("https://example.test");
    }
  });

  it("finds curl right after a shell operator", () => {
    for (const line of [
      `echo go|curl -b sid=${SID} https://example.test`,
      `cd /tmp;curl -b sid=${SID} https://example.test`,
      `true&&curl -b sid=${SID} https://example.test`,
      `x=\`curl -b sid=${SID} https://example.test\``,
    ]) {
      expectNoSecrets(redactLogLine(line), [SID]);
    }
  });
});

describe("redactLogLine shell-word reading of cookie arguments", () => {
  // The shell joins quoted parts into one word, so quotes may split a flag or a header name.
  const SPLIT_FORMS: ReadonlyArray<string> = [
    `curl "--h""eader" 'Cookie:'' sid=${SID}' https://example.test`,
    `curl '-H' 'Cooki''e: a=1; sid=${SID}' https://example.test`,
    `curl '-'b 'a=1; s'"id=${SID}" https://example.test`,
    `curl "-"'-header' 'Set-Cookie'': sid=${SID}; Path=/' https://example.test`,
    `curl -'b' "a="'1; sid=${SID}' https://example.test`,
    `curl --header $'Cookie: sid=${SID}' https://example.test`,
    `wget --header=Cooki$'e: a=1; sid=${SID}' https://example.test`,
    `http GET example.test Cook'ie:sid=${SID}'`,
  ];

  it.each(SPLIT_FORMS)("redacts %s", (line) => {
    const redacted = redactLogLine(line);
    expectNoSecrets(redacted, [SID]);
    expect(redacted).toContain("[REDACTED]");
  });

  it.each(SPLIT_FORMS)("redacts %s inside JSON and JSON inside JSON", (line) => {
    expectNoSecrets(redactLogLine(JSON.stringify({ cmd: line })), [SID]);
    expectNoSecrets(redactLogLine(JSON.stringify({ m: JSON.stringify({ cmd: line }) })), [SID]);
  });

  it("keeps the quote style of the word it redacts", () => {
    expect(redactLogLine(`curl "-"b "sid=${SID}" https://example.test`)).toBe(
      'curl "-"b "sid=[REDACTED]" https://example.test',
    );
    expect(redactLogLine(`curl -b sid=${SID} https://example.test`)).toBe(
      "curl -b sid=[REDACTED] https://example.test",
    );
  });

  it("leaves prose with apostrophes and unrelated JSON strings alone", () => {
    for (const line of [
      "can't reach host; it's down",
      '{"msg":"it\'s a plain message","n":1}',
      '{"msg":"line one\\nline two"}',
    ]) {
      expect(redactLogLine(line)).toBe(line);
    }
  });
});

describe("redactLogLine cookie eighth playbook review regressions", () => {
  it("redacts the value of a HAR-style Cookie header record", () => {
    const har = JSON.stringify({
      headers: [
        { name: "Accept", value: "*/*" },
        { name: "Cookie", value: `sid=${SID}; pref=${PREF}` },
        { value: `sid=${SID}; Path=/`, name: "set-cookie" },
      ],
    });
    const redacted = redactLogLine(har);
    expectNoSecrets(redacted, [SID, PREF]);
    expect(redacted).toContain('{"name":"Accept","value":"*/*"}');
    expect(redacted).toContain('{"name":"Cookie","value":"sid=[REDACTED]; pref=[REDACTED]"}');
    expect(redacted).toContain('{"value":"sid=[REDACTED]; Path=/","name":"set-cookie"}');
  });

  it("reads a quoted Cookie name before a key as a record, not a pair", () => {
    expect(redactLogLine(`{"name":"Cookie","value":"sid=${SID}"}`)).toBe(
      '{"name":"Cookie","value":"sid=[REDACTED]"}',
    );
  });

  it("decodes ANSI-C escapes in a shell word", () => {
    for (const line of [
      `curl -H $'\\x43ookie: sid=${SID}' https://example.test`,
      `curl -H $'\\u0043ookie: sid=${SID}' https://example.test`,
      `curl -H $'\\103ookie: sid=${SID}' https://example.test`,
      `curl $'-\\x62' $'sid=${SID}' https://example.test`,
    ]) {
      expectNoSecrets(redactLogLine(line), [SID]);
    }
  });
});

describe("redactLogLine named cookie formats", () => {
  it("redacts Postman and .NET style header records", () => {
    for (const line of [
      JSON.stringify({ key: "Cookie", value: `sid=${SID}` }),
      JSON.stringify({ Name: "Cookie", Value: `sid=${SID}` }),
      JSON.stringify({ header: "set-cookie", val: `sid=${SID}; Path=/` }),
    ]) {
      const redacted = redactLogLine(line);
      expectNoSecrets(redacted, [SID]);
      expect(redacted).toContain("sid=[REDACTED]");
    }
  });

  it("redacts Playwright-style cookie objects and keeps their other fields", () => {
    const cookies = JSON.stringify([
      { name: "sid", value: SID, domain: ".example.test", path: "/" },
    ]);
    expect(redactLogLine(cookies)).toBe(
      '[{"name":"sid","value":"[REDACTED]","domain":".example.test","path":"/"}]',
    );
  });

  it("leaves objects that are not cookies alone", () => {
    const config = JSON.stringify({ path: "/x", value: "42" });
    expect(redactLogLine(config)).toBe(config);
  });

  it("redacts the Map inspect separator", () => {
    expect(redactLogLine(`Map(1) { 'cookie' => 'sid=${SID}' }`)).toBe(
      "Map(1) { 'cookie' => 'sid=[REDACTED]' }",
    );
  });

  it("redacts curl verbose cookie engine lines", () => {
    expect(
      redactLogLine(`* Added cookie sid="${SID}" for domain example.test, path /, expire 0`),
    ).toBe('* Added cookie sid="[REDACTED]" for domain example.test, path /, expire 0');
    expectNoSecrets(redactLogLine(`* Replaced cookie csrf=${CSRF} for domain example.test`), [
      CSRF,
    ]);
  });

  it("redacts Python cookie jar and SimpleCookie reprs", () => {
    expect(redactLogLine(`<RequestsCookieJar[<Cookie sid=${SID} for example.test/>]>`)).toBe(
      "<RequestsCookieJar[<Cookie sid=[REDACTED] for example.test/>]>",
    );
    const simple = redactLogLine(`<SimpleCookie: pref='${PREF}' sid='${SID}'>`);
    expectNoSecrets(simple, [SID, PREF]);
  });

  it("redacts the value column of a Netscape cookie jar line", () => {
    expect(redactLogLine(`example.test\tFALSE\t/\tTRUE\t0\tsid\t${SID}`)).toBe(
      "example.test FALSE / TRUE 0 sid [REDACTED]",
    );
    expectNoSecrets(
      redactLogLine(`#HttpOnly_.example.test\tTRUE\t/\tFALSE\t1700000000\tcsrf\t${CSRF}`),
      [CSRF],
    );
  });
});

describe("redactLogLine cookie ninth playbook review regressions", () => {
  it("never throws on an incomplete ANSI-C escape", () => {
    for (const line of [
      "echo $'\\x'",
      "echo $'\\u'",
      "printf $'\\U' done",
      `curl -b $'\\xsid=${SID}'`,
    ]) {
      expect(() => redactLogLine(line)).not.toThrow();
      expectNoSecrets(redactLogLine(line), [SID]);
    }
  });

  it("redacts cookie records with nested objects and braces inside strings", () => {
    const nested = JSON.stringify([
      {
        name: "sid",
        value: SID,
        domain: ".example.test",
        partitionKey: { topLevelSite: "https://example.test" },
      },
    ]);
    expectNoSecrets(redactLogLine(nested), [SID]);
    const brace = JSON.stringify({ name: "Cookie", value: `sid=${SID}; note={x}` });
    expectNoSecrets(redactLogLine(brace), [SID]);
  });

  it("redacts Node and Python inspect output with unquoted keys", () => {
    for (const line of [
      `[ { name: 'sid', value: '${SID}', domain: '.example.test', path: '/' } ]`,
      `{ name: 'Cookie', value: 'sid=${SID}' }`,
      `Cookie(version=0, name='sid', value='${SID}', port=None, domain='example.test', path='/')`,
    ]) {
      const redacted = redactLogLine(line);
      expectNoSecrets(redacted, [SID]);
      expect(redacted).toContain("[REDACTED]");
    }
  });

  it("redacts a .NET header record whose value is an array of strings", () => {
    const record = JSON.stringify({ Key: "Cookie", Value: [`sid=${SID}`, `csrf=${CSRF}`] });
    const redacted = redactLogLine(record);
    expectNoSecrets(redacted, [SID, CSRF]);
    expect(redacted).toBe('{"Key":"Cookie","Value":["sid=[REDACTED]","csrf=[REDACTED]"]}');
  });

  it("leaves a parent object's value alone when only a child is a cookie record", () => {
    const parent = JSON.stringify({
      value: "keep-me",
      headers: [{ name: "Cookie", value: `sid=${SID}` }],
    });
    const redacted = redactLogLine(parent);
    expectNoSecrets(redacted, [SID]);
    expect(redacted).toContain('"value":"keep-me"');
  });
});

describe("redactCookieBlocks across pretty-printed lines", () => {
  const redactTail = (text: string) => redactCookieBlocks(text.split("\n")).map(redactLogLine);

  it("redacts a HAR header record spread over lines and keeps the line count", () => {
    const har = JSON.stringify(
      {
        headers: [
          { name: "Cookie", value: `sid=${SID}` },
          { name: "Accept", value: "*/*" },
        ],
      },
      null,
      2,
    );
    const lines = redactTail(har);
    expect(lines).toHaveLength(har.split("\n").length);
    expectNoSecrets(lines.join("\n"), [SID]);
    expect(lines.join("\n")).toContain('"value": "*/*"');
  });

  it("redacts a cookie object and a set-cookie array spread over lines", () => {
    const text = JSON.stringify(
      {
        cookies: [{ name: "sid", value: SID, url: "https://example.test" }],
        headers: { "set-cookie": [`sid=${SID}; Path=/`, `csrf=${CSRF}`] },
      },
      null,
      2,
    );
    expectNoSecrets(redactTail(text).join("\n"), [SID, CSRF]);
  });

  it("redacts Node inspect output spread over lines", () => {
    const text = `[\n  {\n    name: 'sid',\n    value: '${SID}',\n    domain: '.example.test'\n  }\n]`;
    expectNoSecrets(redactTail(text).join("\n"), [SID]);
  });

  it("returns lines without cookies unchanged", () => {
    const lines = ["{", '  "value": "keep",', '  "path": "/x"', "}"];
    expect(redactCookieBlocks(lines)).toEqual(lines);
  });
});

describe("redactLogLine tenth playbook review regressions", () => {
  it("redacts a cookie object whose long value pushes its domain past the read limit", () => {
    const long = `${SID}${fill("v", 3000)}`;
    const record = JSON.stringify([{ name: "sid", value: long, domain: ".example.test" }]);
    expectNoSecrets(redactLogLine(record), [SID]);
  });

  it("redacts a Playwright cookie object with a url instead of a domain", () => {
    const record = JSON.stringify([{ name: "sid", value: SID, url: "https://example.test" }]);
    expect(redactLogLine(record)).toBe(
      '[{"name":"sid","value":"[REDACTED]","url":"https://example.test"}]',
    );
  });

  it("redacts every character of an unclosed record value", () => {
    const redacted = redactLogLine(`{"name":"Cookie","value":"sid=${SID}`);
    expectNoSecrets(redacted, [SID, SID.slice(-1) + '"']);
    expect(redacted).not.toMatch(/x1$/);
  });
});

describe("redactLogLine eleventh playbook review regressions", () => {
  const har = JSON.stringify({ name: "Cookie", value: `sid=${SID}` }, null, 2).split("\n");

  it("redacts a pretty-printed record in the recent tail of a job summary", () => {
    const recent = buildRecentTail(har) ?? [];
    expectNoSecrets(recent.join("\n"), [SID]);
  });

  it("redacts a pretty-printed cookies object that maps names to values", () => {
    const text = JSON.stringify({ cookies: { sid: SID, csrf: CSRF } }, null, 2).split("\n");
    expectNoSecrets(redactCookieBlocks(text).map(redactLogLine).join("\n"), [SID, CSRF]);
  });

  it("redacts a record whose long value pushes its name past the read limit", () => {
    const long = `sid=${SID}${fill("v", 70000)}`;
    expectNoSecrets(redactLogLine(JSON.stringify({ value: long, name: "Cookie" })), [SID]);
  });

  it("redacts a record cut open at the top of a tail window", () => {
    const window = [`  "value": "sid=${SID}"`, "}", "next line"];
    expectNoSecrets(redactCookieBlocks(window).map(redactLogLine).join("\n"), [SID]);
    // Fail safe: a cut object's values are redacted, even one that names another header.
    const named = ['  "name": "Accept",', '  "value": "*/*"', "}"];
    expect(redactCookieBlocks(named).join("\n")).toContain('"value": "[REDACTED]"');
  });
});

describe("redactLogLine twelfth playbook review regressions", () => {
  it("redacts a Fetch-style header pair spread over lines", () => {
    const pairs = JSON.stringify(
      [
        ["Accept", "*/*"],
        ["Cookie", `sid=${SID}`],
      ],
      null,
      2,
    ).split("\n");
    const out = redactCookieBlocks(pairs).map(redactLogLine).join("\n");
    expectNoSecrets(out, [SID]);
    expect(out).toContain('"*/*"');
  });

  it("redacts a cookie record whose window starts inside a nested child", () => {
    const window = [
      '    "topLevelSite": "https://example.test"',
      "  },",
      `  "value": "${SID}"`,
      "}",
      "done",
    ];
    expectNoSecrets(redactCookieBlocks(window).map(redactLogLine).join("\n"), [SID]);
  });

  it("block-redacts a failed command's last output line", () => {
    const output = JSON.stringify({ name: "Cookie", value: `sid=${SID}` }, null, 2).replace(
      /\n}$/,
      "",
    );
    const outcome = resolveCommandTerminalOutcome({
      status: "failed",
      output,
      wasCancelling: false,
    });
    expectNoSecrets(outcome.summary ?? "", [SID]);
  });
});

describe("redactLogLine thirteenth playbook review regressions", () => {
  it("redacts a HAR record whose window starts inside a nested header record", () => {
    const window = [`      "value": "sid=${SID}"`, "    }", "  ]", "}", "next"];
    expectNoSecrets(redactCookieBlocks(window).map(redactLogLine).join("\n"), [SID]);
  });

  it("redacts a curl argv list spread over lines", () => {
    const argv = JSON.stringify(
      ["curl", "-b", `a=1; sid=${SID}`, "https://example.test"],
      null,
      2,
    ).split("\n");
    const out = redactCookieBlocks(argv).map(redactLogLine).join("\n");
    expectNoSecrets(out, [SID]);
    expect(out).toContain("https://example.test");
  });

  it("redacts every value of a cut child, even one that names another header (fail safe)", () => {
    const window = ['    "name": "Accept",', '    "value": "*/*"', "  }", "]"];
    expect(redactCookieBlocks(window).join("\n")).toContain('"value": "[REDACTED]"');
  });
});

describe("redactLogLine fourteenth playbook review regressions", () => {
  it("redacts the value of a record still being written before its name line arrives", () => {
    const live = ["{", `  "value": "sid=${SID}",`];
    expectNoSecrets(redactCookieBlocks(live).map(redactLogLine).join("\n"), [SID]);
    expectNoSecrets(redactLogLine(`{"value": "sid=${SID}",`), [SID]);
  });

  it("redacts a Set-Cookie array cut open at the top of a tail window", () => {
    const window = [`    "sid=${SID}; Path=/",`, `    "csrf=${CSRF}; Secure"`, "  ]", "}", "done"];
    const out = redactCookieBlocks(window).map(redactLogLine).join("\n");
    expectNoSecrets(out, [SID, CSRF]);
    expect(out).toContain("Path=/");
  });
});

describe("redactLogLine fifteenth playbook review regressions", () => {
  it("still redacts a URL password of any length", () => {
    const password = `${SID}${fill("p", 2000)}`;
    const redacted = redactLogLine(`git clone https://user:${password}@example.test/repo.git`);
    expectNoSecrets(redacted, [SID]);
    expect(redacted).toContain("https://user:[REDACTED]@example.test/repo.git");
  });

  it("redacts a cookies map cut open at the top of a tail window", () => {
    const window = [
      `    "sid": "${SID}",`,
      `    "csrf": "${CSRF}"`,
      "  },",
      '  "status": 200',
      "}",
    ];
    const out = redactCookieBlocks(window).map(redactLogLine).join("\n");
    expectNoSecrets(out, [SID, CSRF]);
    expect(out).toContain('"status": 200');
  });
});

describe("redactLogLine sixteenth playbook review regressions", () => {
  it("redacts a proxy URL password attached to curl -x", () => {
    for (const line of [
      `curl -xhttp://user:${SID}@proxy.example.test:8080 https://example.test`,
      `curl --proxy=http://user:${SID}@proxy.example.test https://example.test`,
      `x-a-b-c+svn://user:${SID}@example.test/repo`,
    ]) {
      const redacted = redactLogLine(line);
      expectNoSecrets(redacted, [SID]);
      expect(redacted).toContain("://user:[REDACTED]@");
    }
  });

  it("redacts a cut cookie object that kept its name and value but lost its domain", () => {
    const window = ['    "name": "sid",', `    "value": "${SID}"`, "  }", "]"];
    expectNoSecrets(redactCookieBlocks(window).map(redactLogLine).join("\n"), [SID]);
  });

  it("redacts a cut cookies map even when a cookie is named name or value", () => {
    const window = [
      '    "name": "x",',
      `    "value": "${SID}",`,
      `    "sid": "${CSRF}"`,
      "  },",
      '  "ok": true',
      "}",
    ];
    expectNoSecrets(redactCookieBlocks(window).map(redactLogLine).join("\n"), [SID, CSRF]);
  });
});

describe("redactLogLine seventeenth playbook review regressions", () => {
  it("redacts a URL password that holds a cookie-like suffix", () => {
    const redacted = redactLogLine(`git clone https://user:${SID}.cookie=x@example.test/repo.git`);
    expectNoSecrets(redacted, [SID]);
    expect(redacted).toContain("https://user:[REDACTED]@example.test/repo.git");
  });

  it("redacts a header map value on the line after its key", () => {
    const lines = ["{", '  "Cookie":', `    "sid=${SID}; pref=${PREF}",`, '  "Accept": "*/*"', "}"];
    const out = redactCookieBlocks(lines).map(redactLogLine).join("\n");
    expectNoSecrets(out, [SID, PREF]);
    expect(out).toContain('"Accept": "*/*"');
  });

  it("redacts a same-line record after an apostrophe in prose", () => {
    const line = `It's done: {"name":"Cookie","value":"sid=${SID}"}`;
    expectNoSecrets(redactLogLine(line), [SID]);
    expectNoSecrets(redactCookieBlocks([line, "next"]).map(redactLogLine).join("\n"), [SID]);
  });

  it("keeps a cookie value with a long run of spaces linear", () => {
    const line = `Cookie: a=${" ".repeat(200000)}b; sid=${SID}`;
    expectNoSecrets(redactLogLine(line), [SID]);
  });
});

describe("redactLogLine eighteenth playbook review regressions", () => {
  it("masks a URL password in a live record before the block pass", () => {
    const password = `${SID}=`;
    const live = ["{", `  "value": "https://user:${password}@example.test/x"`];
    const out = redactCookieBlocks(live).map(redactLogLine).join("\n");
    expectNoSecrets(out, [SID]);
  });

  it("redacts a Cookie value in a flat Node rawHeaders list spread over lines", () => {
    const raw = JSON.stringify(
      ["Host", "example.test", "Cookie", `sid=${SID}`, "Accept", "*/*"],
      null,
      2,
    ).split("\n");
    const out = redactCookieBlocks(raw).map(redactLogLine).join("\n");
    expectNoSecrets(out, [SID]);
    expect(out).toContain('"example.test"');
  });
});

describe("redactLogLine nineteenth playbook review regressions", () => {
  it("drops the rest of an oversized line instead of starting a new line inside it", () => {
    const first = splitLogLines("", `Cookie: ${"y".repeat(9000)}`);
    expect(first.remainder).toBe(DISCARD_REST_OF_LINE);
    const next = splitLogLines(first.remainder, `; sid=${SID}\nnext line\n`);
    expect(next.lines).toEqual(["next line"]);
    expect(splitLogLines(DISCARD_REST_OF_LINE, `more ${SID}`).lines).toEqual([]);
  });

  it("redacts curl -b data after a backslash-newline continuation", () => {
    const lines = ["curl -sS -b \\", `  'sid=${SID}' https://example.test`];
    const out = redactCookieBlocks(lines).map(redactLogLine).join("\n");
    expectNoSecrets(out, [SID]);
    expect(out).toContain("https://example.test");
  });

  it("does not carry curl context across separate commands on separate lines", () => {
    const lines = ["curl https://example.test", "git checkout -b feature=x"];
    expect(redactCookieBlocks(lines)).toEqual(lines);
  });

  it("redacts a Python header tuple spread over lines", () => {
    const lines = ["[", "  (", "    'Cookie',", `    'sid=${SID}'`, "  )", "]"];
    expectNoSecrets(redactCookieBlocks(lines).map(redactLogLine).join("\n"), [SID]);
  });
});

describe("redactLogLine twentieth playbook review regressions", () => {
  it("redacts a curl cookie value that continues after a backslash-newline inside the word", () => {
    const lines = [`curl -b 'sid=${SID.slice(0, 8)}\\`, `${SID.slice(8)}' https://example.test`];
    const out = redactCookieBlocks(lines);
    expect(out).toHaveLength(2);
    expectNoSecrets(out.map(redactLogLine).join("\n"), [SID.slice(0, 8), SID.slice(8)]);
  });

  it("keeps other block redactions when one pass cannot keep the line count", () => {
    const lines = [
      "{",
      '  "name": "Cookie",',
      `  "value": "sid=${SID}"`,
      "}",
      `curl -b "a=1; csrf=${CSRF}`,
      "unterminated",
    ];
    const out = redactCookieBlocks(lines);
    expect(out).toHaveLength(lines.length);
    expectNoSecrets(out.map(redactLogLine).join("\n"), [SID, CSRF]);
  });

  it("keeps shellWordEnd linear on long backslash runs", () => {
    const line = `curl -b a=1${"\\".repeat(200000)}x https://example.test`;
    expect(redactLogLine(line)).toContain("https://example.test");
  });
});

describe("redactLogLine twenty-first playbook review regressions", () => {
  it("joins a command continued right after = as the shell does", () => {
    const shown = formatRedactedCommand(`curl -b sid=\\\n${SID} https://example.test`) ?? "";
    expectNoSecrets(shown, [SID]);
    expect(shown).toContain("https://example.test");
  });

  it("joins continued tail lines into one logical line before redaction", () => {
    const first = joinContinuedLine("", "curl -b sid=\\");
    expect(first.line).toBeUndefined();
    const second = joinContinuedLine(first.pending, `${SID} https://example.test`);
    expect(second.pending).toBe("");
    expectNoSecrets(redactLogLine(second.line ?? ""), [SID]);
    expect(joinContinuedLine("", "ends with two \\\\").line).toBe("ends with two \\\\");
  });

  it("redacts a value line in a window that lost both its record's opener and closer", () => {
    const window = ['  "name": "Cookie",', `  "value": "sid=${SID}",`, '  "comment": "x"'];
    expectNoSecrets(redactCookieBlocks(window).map(redactLogLine).join("\n"), [SID]);
  });

  it("leaves logfmt value pairs in a tail alone", () => {
    const lines = ['level=info value="steady" step=3', "done"];
    expect(redactCookieBlocks(lines)).toEqual(lines);
  });
});
