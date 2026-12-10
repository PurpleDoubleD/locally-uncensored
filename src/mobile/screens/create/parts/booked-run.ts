/**
 * Is the run that just ended with an error still booked on LU Cloud?
 *
 * Used by the New character page (a training). The preset page keeps the
 * booked job of its step in its own state (parts/guided-run.ts, `booked`),
 * the main Create page asks the ledger itself.
 *
 * G47 (09.12.2026): a phone that froze the app while a training rendered came
 * back with a failed poll ("the cloud did not answer in time", "Could not reach
 * the LU Cloud server"). The page read every such sentence as a stopped upload
 * and said "The upload stopped. You were not charged." with "Try again". The
 * training was booked and paid long before that and finished on its own, so
 * "Try again" booked and charged a second one.
 *
 * Which of the two it is, is known on the phone itself: a booked job is in the
 * ledger (lib/pending-cloud-jobs.ts) from the moment the submit returned, and
 * a poll that gives up for a reason other than the server's own refusal leaves
 * it there for the resume pass. A training of this run that is still in the
 * ledger is booked and still running, whatever the error sentence says.
 */
import type { PendingCloudJob } from '../../../../lib/pending-cloud-jobs'

export type TrainErrorView =
  /** Booked and still running on LU Cloud: no "not charged", no "Try again". */
  | 'still-training'
  /** The upload or the submit did not get through: nothing was booked. */
  | 'upload-failed'
  /** Any other sentence, shown by the shared error notice. */
  | 'other'

/** The trainings this run booked that are not settled yet. `runStartedAt` is
 *  the wall clock of the tap on Train, 0 before the first one. */
export function bookedTrainings(pending: readonly PendingCloudJob[], runStartedAt: number): PendingCloudJob[] {
  if (runStartedAt <= 0) return []
  return pending.filter((p) => p.landing === 'character' && p.startedAt >= runStartedAt)
}

export function trainErrorView(
  errorKind: string,
  pending: readonly PendingCloudJob[],
  runStartedAt: number,
): TrainErrorView {
  if (bookedTrainings(pending, runStartedAt).length > 0) return 'still-training'
  return errorKind === 'network' ? 'upload-failed' : 'other'
}

