import { expect, it } from "vite-plus/test";
import { proofObservations } from "./proofObservations.ts";

const result = {
  mode: "observe",
  trigger: "src/workers.rs",
  reason: null,
  name: "resilience.worker",
  status: "covered",
  suite: "rust-db",
  requires: ["pg-live-supervised-workers"],
};
const row = (data: unknown) => "  +  10.038 | PLAYBOOK_PROOF " + JSON.stringify(data);

it("extracts structured observations from timed CI logs and ignores unrelated output", () => {
  const gap = { ...result, name: "resilience.client", status: "gap", suite: null };
  expect(proofObservations(["PASS ci", row(result), row(gap)].join("\n"))).toEqual([result, gap]);
});

it("does not credit corrupt rows, repeated names or missing suite identity", () => {
  expect(proofObservations(row({ ...result, suite: null }))).toEqual([]);
  expect(proofObservations(row(result) + "\n" + row(result))).toEqual([]);
  expect(proofObservations(row(result).slice(0, -1))).toEqual([]);
  expect(proofObservations("message " + row(result))).toEqual([]);
  expect(proofObservations(row(null))).toEqual([]);
});
