import * as Dialog from "../components/ui/Dialog";
import { useMessages, msg } from "gt-react-native";

import { useEnvironmentServerConfig } from "./entities";
import {
  questionAttachmentDraftKey,
  questionAttachmentDraftPrefix,
  questionAttachmentPreparationAtom,
} from "./question-attachments";
import { moveQuestionAttachmentsToThread } from "./question-attachment-preparation";
import { scopedThreadKey } from "../lib/scopedEntities";
import {
  composerDraftsAtom,
  getComposerDraftSnapshot,
  questionAttachmentDraftsAtom,
  setComposerDraftText,
} from "./use-composer-drafts";
import {
  composerAttachmentUploadsAtom,
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
} from "./composer-attachment-uploads";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import {
  type PendingThreadRequests,
  type ThreadUserInputQuestion,
  appendUnsentAnswers,
  questionAnswerModel,
  seedUserInputDraftAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { composerQuestions } from "@t3tools/client-runtime/state/captain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { threadEnvironment } from "./threads";
import { buildPendingUserInputAnswers } from "@t3tools/client-runtime/state/pending-user-input";
import { appAtomRegistry } from "./atom-registry";
import {
  collectAnsweredRequestDrafts,
  setUserInputDraftCustomAnswer,
  setUserInputDraftOption,
  userInputDraftsByRequestKeyAtom,
} from "./user-input-drafts";
import { useSelectedThreadPendingRequests } from "./use-thread-detail";
import { useThreadSelection } from "./use-thread-selection";
import { useAtomCommand } from "./use-atom-command";
import { canRespondToApprovalRequest } from "../features/threads/approvalPermissions";
import { readEnvironmentScope } from "./session";

const EMPTY_PENDING_REQUESTS: PendingThreadRequests = { approvals: [], userInputs: [] };

export function useSelectedThreadRequests() {
  const { selectedThread } = useThreadSelection();
  const requests = useSelectedThreadPendingRequests();
  return useThreadRequests(
    selectedThread,
    requests && selectedThread?.captain
      ? { ...requests, userInputs: composerQuestions(requests.userInputs) }
      : requests,
  );
}

/** What `thread` asks, the answers being written, and how to send them. */
export function useThreadRequests(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "modelSelection"> | null,
  pendingRequests: PendingThreadRequests | null,
) {
  const m = useMessages();
  const respondToApproval = useAtomCommand(
    threadEnvironment.respondToApproval,
    "thread approval response",
  );
  const respondToUserInput = useAtomCommand(
    threadEnvironment.respondToUserInput,
    "thread user input response",
  );
  const dismissUserInput = useAtomCommand(
    threadEnvironment.dismissUserInput,
    "thread user input dismissal",
  );
  const userInputDraftsByRequestKey = useAtomValue(userInputDraftsByRequestKeyAtom);
  const userInputResponsesInFlight = useRef(new Set<string>());
  const approvalResponseInFlight = useRef<RuntimeRequestId | null>(null);
  const [respondingApprovalId, setRespondingApprovalId] = useState<RuntimeRequestId | null>(null);
  const [respondingUserInputId, setRespondingUserInputId] = useState<RuntimeRequestId | null>(null);

  const activePendingApprovals = pendingRequests?.approvals ?? EMPTY_PENDING_REQUESTS.approvals;
  const activePendingApproval = activePendingApprovals[0] ?? null;
  const activePendingUserInputs = pendingRequests?.userInputs ?? EMPTY_PENDING_REQUESTS.userInputs;
  const activePendingUserInput = activePendingUserInputs[0] ?? null;
  const questionServerConfig = useEnvironmentServerConfig(
    activePendingUserInput ? (thread?.environmentId ?? null) : null,
  );
  const attachmentDrafts = useAtomValue(
    questionAttachmentDraftsAtom(
      thread ? questionAttachmentDraftPrefix(thread.environmentId, thread.id) : "",
    ),
  );
  const preparationCounts = useAtomValue(questionAttachmentPreparationAtom);
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  // Suggested answers are shown until the user edits them; only edits are stored.
  const activePendingUserInputAnswerDrafts =
    activePendingUserInput && thread
      ? seedUserInputDraftAnswers(
          activePendingUserInput.questions,
          userInputDraftsByRequestKey[
            userInputDraftKey(thread.environmentId, thread.id, activePendingUserInput.requestId)
          ] ?? {},
        )
      : {};
  const activePendingUserInputDrafts =
    activePendingUserInput && thread
      ? Object.fromEntries(
          activePendingUserInput.questions.map((question) => {
            const key = questionAttachmentDraftKey(
              thread.environmentId,
              thread.id,
              activePendingUserInput.requestId,
              question.id,
            );
            const attachments = attachmentDrafts[key]?.attachments ?? [];
            const uploadInput = {
              environmentId: thread.environmentId,
              attachments,
              serverConfig: questionServerConfig,
              states: uploadStates,
            };
            return [
              question.id,
              {
                ...activePendingUserInputAnswerDrafts[question.id],
                attachmentCount: attachments.length,
                attachmentsBlocked:
                  (attachments.length > 0 && questionServerConfig === null) ||
                  (preparationCounts[key] ?? 0) > 0 ||
                  composerAttachmentsStillUploading(uploadInput) ||
                  composerAttachmentUploadBlockReason(
                    {
                      ...uploadInput,
                      connected: true,
                    },
                    m,
                  ) !== null,
              },
            ];
          }),
        )
      : {};
  const activePendingUserInputAnswers = activePendingUserInput
    ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingUserInputDrafts)
    : null;

  const onSelectUserInputOption = (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => {
    if (!thread) {
      return;
    }

    const requestKey = userInputDraftKey(thread.environmentId, thread.id, requestId);
    // The option replaces the custom answer, which can be attachments alone. Left on the
    // question they would be sent with the option, so they move to the thread's own draft,
    // and the option is not taken while they cannot: still being prepared, or no room.
    if (question.allowCustomAnswer !== false) {
      const key = questionAttachmentDraftKey(
        thread.environmentId,
        thread.id,
        requestId,
        question.id,
      );
      if ((appAtomRegistry.get(questionAttachmentPreparationAtom)[key] ?? 0) > 0) {
        Dialog.alert(m(msg("Attachments are not ready")));
        return;
      }
      if (!moveQuestionAttachmentsToThread(key, scopedThreadKey(thread.environmentId, thread.id))) {
        Dialog.alert(m(msg("Too many attachments")));
        return;
      }
    }
    // The typed text is the user's own words: keep it in the thread's draft, not nowhere.
    const displaced = setUserInputDraftOption(requestKey, question, value);
    if (displaced) {
      const threadKey = scopedThreadKey(thread.environmentId, thread.id);
      setComposerDraftText(
        threadKey,
        appendUnsentAnswers(getComposerDraftSnapshot(threadKey).text, [displaced]),
      );
    }
  };

  const onChangeUserInputCustomAnswer = (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => {
    const question = activePendingUserInputs
      .find((request) => request.requestId === requestId)
      ?.questions.find((entry) => entry.id === questionId);
    if (!thread || !question) {
      return;
    }

    const requestKey = userInputDraftKey(thread.environmentId, thread.id, requestId);
    setUserInputDraftCustomAnswer(requestKey, question, customAnswer);
  };

  const onRespondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => {
    if (!thread || !canRespondToApprovalRequest(thread.environmentId, requestId)) {
      return;
    }
    if (
      activePendingApprovals.find((approval) => approval.requestId === requestId)
        ?.responseCapability !== "live"
    ) {
      return;
    }

    if (approvalResponseInFlight.current !== null) {
      return;
    }
    approvalResponseInFlight.current = requestId;
    setRespondingApprovalId(requestId);
    return await respondToApproval({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    }).finally(() => {
      if (approvalResponseInFlight.current === requestId) {
        approvalResponseInFlight.current = null;
      }
      setRespondingApprovalId((current) => (current === requestId ? null : current));
    });
  };

  const onSubmitUserInput = async () => {
    if (
      !thread ||
      !activePendingUserInput ||
      activePendingUserInput.responseCapability === "not_resumable" ||
      !activePendingUserInputAnswers ||
      !readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    const responseKey = questionAttachmentDraftKey(
      thread.environmentId,
      thread.id,
      activePendingUserInput.requestId,
      "",
    );
    if (userInputResponsesInFlight.current.has(responseKey)) return;
    const attachmentsByQuestionId = new Map<
      string,
      import("@t3tools/contracts/providerPolicy").UserInputAttachments[string]
    >();
    for (const question of activePendingUserInput.questions) {
      const key = questionAttachmentDraftKey(
        thread.environmentId,
        thread.id,
        activePendingUserInput.requestId,
        question.id,
      );
      if ((appAtomRegistry.get(questionAttachmentPreparationAtom)[key] ?? 0) > 0) return;
      const attachments = appAtomRegistry.get(composerDraftsAtom)[key]?.attachments ?? [];
      if (attachments.length === 0) continue;
      if (
        attachments.some(
          (attachment) =>
            !attachment.uploadedAttachmentId ||
            attachment.uploadEnvironmentId !== thread.environmentId,
        )
      ) {
        Dialog.alert(
          m(msg("Attachments are not ready")),
          m(msg("Wait for uploads to finish, or retry failed uploads.")),
        );
        return;
      }
      attachmentsByQuestionId.set(
        question.id,
        attachments.map((attachment) => ({
          type: attachment.type,
          id: attachment.uploadedAttachmentId!,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        })),
      );
    }
    const threadKey = scopedThreadKey(thread.environmentId, thread.id);
    const pick = appAtomRegistry.get(composerDraftsAtom)[threadKey]?.modelSelection;
    userInputResponsesInFlight.current.add(responseKey);
    setRespondingUserInputId(activePendingUserInput.requestId);
    const result = await respondToUserInput({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        requestId: activePendingUserInput.requestId,
        answers: activePendingUserInputAnswers,
        ...questionAnswerModel(activePendingUserInput, thread.modelSelection, pick),
        ...(attachmentsByQuestionId.size > 0
          ? { attachmentsByQuestionId: Object.fromEntries(attachmentsByQuestionId) }
          : {}),
      },
    });
    userInputResponsesInFlight.current.delete(responseKey);
    setRespondingUserInputId((current) =>
      current === activePendingUserInput.requestId ? null : current,
    );
    if (result._tag === "Success") {
      collectAnsweredRequestDrafts(
        thread.environmentId,
        thread.id,
        activePendingUserInput.requestId,
      );
    }
    return result;
  };

  const onDismissUserInput = async () => {
    if (
      !thread ||
      !activePendingUserInput ||
      !readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    setRespondingUserInputId(activePendingUserInput.requestId);
    const result = await dismissUserInput({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        requestId: activePendingUserInput.requestId,
      },
    });
    setRespondingUserInputId((current) =>
      current === activePendingUserInput.requestId ? null : current,
    );
    return result;
  };

  return {
    activePendingApproval,
    activePendingApprovals,
    activePendingUserInput,
    activePendingUserInputDrafts,
    activePendingUserInputAnswers,
    respondingApprovalId,
    respondingUserInputId,
    onRespondToApproval,
    onSelectUserInputOption,
    onChangeUserInputCustomAnswer,
    onSubmitUserInput,
    onDismissUserInput,
  };
}
