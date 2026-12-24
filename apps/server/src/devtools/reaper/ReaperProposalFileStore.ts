// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ReaperRuleProposal } from "@t3tools/contracts/reaperProposals";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ReaperProposalStoreError extends Schema.TaggedError<ReaperProposalStoreError>()(
  "ReaperProposalStoreError",
  { operation: Schema.Literals(["read", "write"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.operation} the cleanup rule proposals.`;
  }
}

const StoreFile = Schema.Struct({ proposals: Schema.Array(ReaperRuleProposal) });
const StoreJson = Schema.fromJsonString(StoreFile);
const decodeStoreFile = Schema.decodeUnknownOption(StoreJson);
const encodeStoreFile = Schema.encodeEffect(StoreJson);

export function createReaperProposalFileStore(storePath: string) {
  const keepCorrupt = (text: string) =>
    Effect.logWarning(
      `Reaper proposals file did not decode; kept a copy at ${storePath}.corrupt`,
    ).pipe(
      Effect.andThen(
        Effect.tryPromise({
          try: () => NodeFSP.writeFile(`${storePath}.corrupt`, text, "utf8"),
          catch: (cause) => new ReaperProposalStoreError({ operation: "write", cause }),
        }),
      ),
      Effect.as([] as ReadonlyArray<ReaperRuleProposal>),
    );

  const read = Effect.tryPromise({
    try: () => NodeFSP.readFile(storePath, "utf8"),
    catch: (cause) => new ReaperProposalStoreError({ operation: "read", cause }),
  }).pipe(
    Effect.flatMap((text) => {
      const decoded = decodeStoreFile(text);
      return decoded._tag === "Some" ? Effect.succeed(decoded.value.proposals) : keepCorrupt(text);
    }),
    Effect.catchTags({
      ReaperProposalStoreError: (error) =>
        (error.cause as NodeJS.ErrnoException)?.code === "ENOENT"
          ? Effect.succeed([])
          : Effect.fail(error),
    }),
  );

  const write = (proposals: ReadonlyArray<ReaperRuleProposal>) =>
    encodeStoreFile({ proposals }).pipe(
      Effect.mapError((cause) => new ReaperProposalStoreError({ operation: "write", cause })),
      Effect.flatMap((text) =>
        Effect.tryPromise({
          try: async () => {
            await NodeFSP.mkdir(NodePath.dirname(storePath), { recursive: true });
            const tmp = `${storePath}.tmp.${NodeCrypto.randomUUID()}`;
            await NodeFSP.writeFile(tmp, text, "utf8");
            await NodeFSP.rename(tmp, storePath);
          },
          catch: (cause) => new ReaperProposalStoreError({ operation: "write", cause }),
        }),
      ),
    );

  return { read, write };
}
