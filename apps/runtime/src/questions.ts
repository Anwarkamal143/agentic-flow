/**
 * Questions during execution (ARCHITECTURE §8, ADR-0023): the Inbox Question
 * an Attempt opens when its developer returns `needs_decision`, and the
 * answered questions a later Attempt's Task Packet carries. Everything here
 * runs inside the caller's transaction.
 */
import { appendEvent, schema, type Tx } from '@factory/db';
import {
  answeredQuestions,
  InboxDecisionSchema,
  InboxQuestionSchema,
  questionItemTitle,
  QUESTION_OPTIONS,
  REPLAN_OPTION,
  TaskPacketSchema,
  type AnsweredQuestion,
  type ApprovalKind,
  type ExpiresPolicy,
  type InboxQuestion,
  type QuestionAnswer,
} from '@factory/domain';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { newId } from './ids.js';
import { latestStageRunOfTask } from './task-stage.js';

/**
 * Opens the one `question` Inbox Item of an Attempt that asked: its subject is
 * the asking Attempt, it holds its Task's Stage Run (`execution`, or
 * `integration` for the Integration Task), and its questions
 * are the agent's (redacted on write, shown as agent-proposed). Returns its id.
 */
export function openQuestionItem(
  tx: Tx,
  input: {
    jobId: string;
    taskId: string;
    taskKey: string;
    attemptId: string;
    questions: readonly InboxQuestion[];
    /** Artifact ids backing it (the Task Result). */
    evidence: readonly string[];
    requestedBy: string;
    actor: string;
  },
): string {
  const execution = latestStageRunOfTask(tx, input.jobId, input.taskId);
  const id = newId('apr');
  const kind: ApprovalKind = 'question';
  const expiresPolicy: ExpiresPolicy = 'remain_pending';
  tx.insert(schema.approvals)
    .values({
      id,
      jobId: input.jobId,
      taskId: input.taskId,
      stageRunId: execution?.id ?? null,
      kind,
      subjectRef: input.attemptId,
      question: questionItemTitle(input.taskKey, input.questions),
      questionsJson: JSON.stringify(input.questions),
      why:
        `The developer of Task ${input.taskKey} ended its Attempt with needs_decision. ` +
        'The Task waits with no process alive; your answers start a fresh Attempt on the same Task Branch. ' +
        'The questions and their options are proposed by an agent, and an answer never widens the scope or grants a permission.',
      // A scope request is its own Approval (ADR-0081). One kept from before that stays a
      // question, with its Replan option, and its answer still grants nothing.
      optionsJson: JSON.stringify(
        input.questions.some((q) => q.source === 'scope_change_request')
          ? [...QUESTION_OPTIONS, REPLAN_OPTION]
          : QUESTION_OPTIONS,
      ),
      recommended: null,
      evidenceJson: JSON.stringify(input.evidence),
      state: 'open',
      deferred: false,
      requestedBy: input.requestedBy,
      expiresPolicy,
      createdAt: new Date().toISOString(),
      version: 0,
    })
    .run();
  appendEvent(tx, {
    entityKind: 'approval',
    entityId: id,
    jobId: input.jobId,
    type: 'approval.opened',
    actor: input.actor,
    payload: {
      kind,
      subjectRef: input.attemptId,
      taskId: input.taskId,
      stageRunId: execution?.id ?? null,
      questions: input.questions.length,
      blocking: input.questions.filter((q) => q.blocking).length,
    },
  });
  return id;
}

/**
 * The answered questions the next Attempt after `previous` carries: those the
 * Attempts before it carried, plus `previous`'s own when its Question was
 * answered, or (all optional) closed without an answer.
 */
export function answersAfter(
  tx: Tx,
  previous: { id: string; n: number; packetJson: string },
): AnsweredQuestion[] {
  const carried = TaskPacketSchema.parse(JSON.parse(previous.packetJson)).context.answers;
  const item = tx
    .select()
    .from(schema.approvals)
    .where(
      and(
        eq(schema.approvals.kind, 'question'),
        eq(schema.approvals.subjectRef, previous.id),
        inArray(schema.approvals.state, ['decided', 'superseded']),
      ),
    )
    .get();
  if (item?.questionsJson == null) return carried;
  const questions = z.array(InboxQuestionSchema).parse(JSON.parse(item.questionsJson));
  return [...carried, ...answeredQuestions(previous.n, questions, answersOf(item))];
}

/** The answers an item was decided with; none while it isn't decided. */
function answersOf(item: { decisionJson: string | null }): QuestionAnswer[] {
  if (item.decisionJson === null) return [];
  return InboxDecisionSchema.parse(JSON.parse(item.decisionJson)).answers ?? [];
}

/**
 * What a Replan is told about the answers a human already gave to an Attempt
 * that still waits (ADR-0081): guidance for the planner, never a permission.
 */
export function answeredSoFar(tx: Tx, attemptId: string): string[] {
  const items = tx
    .select()
    .from(schema.approvals)
    .where(
      and(
        eq(schema.approvals.kind, 'question'),
        eq(schema.approvals.subjectRef, attemptId),
        eq(schema.approvals.state, 'decided'),
      ),
    )
    .all();
  return items.flatMap((item) => {
    const questions = z.array(InboxQuestionSchema).parse(JSON.parse(item.questionsJson ?? '[]'));
    return answersOf(item).map((a) => {
      const question = questions.find((q) => q.id === a.questionId);
      return `The developer asked (agent output): ${question?.text ?? a.questionId}\nThe human answered: ${a.option ?? a.text ?? ''}`;
    });
  });
}

/** What clears an `awaiting_human` Blocker: the items to decide. */
export function decideAction(items: readonly { id: string; kind: string }[]): string {
  return items
    .map((i) =>
      i.kind === 'question'
        ? `answer Inbox Item ${i.id} (factory inbox answer ${i.id})`
        : `decide Inbox Item ${i.id} (factory inbox show ${i.id})`,
    )
    .join(', and ');
}
