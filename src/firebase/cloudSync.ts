import { showFeedback } from '../ui/feedback';
import { t } from '../i18n/t';

// Scheduling and status for the PWA cloud sync. The sync itself is in replaySync.ts, which is downloaded on first use.

export const CLOUD_SYNC_STATUS_EVENT = 'sudoku:cloud-sync-status';
export const READ_TIMEOUT_MS = 30_000;
/** The last backoff step, and the shortest time between retries after it. */
export const LONG_RETRY_MS = 600_000;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, LONG_RETRY_MS];
const NOTICE_AFTER_FAILURES = 3;
const NOTICE_AFTER_MS = 120_000;

export class CloudTimeoutError extends Error {}

/** Offline Firestore writes stay pending forever instead of rejecting. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CloudTimeoutError(`Cloud request timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export type CloudSyncState = 'idle' | 'synced' | 'pending';
let _state: CloudSyncState = 'idle';

export function getCloudSyncState(): CloudSyncState {
  return _state;
}

function setState(state: CloudSyncState): void {
  _state = state;
  window.dispatchEvent(new Event(CLOUD_SYNC_STATUS_EVENT));
}

/** 'partial': the profile was written, but some parts (replays, the original realm) still have to be retried. */
export type CloudSyncOutcome = 'synced' | 'partial' | 'failed' | 'skipped';

/**
 * One round runs at a time, and there are two kinds:
 * - A retry round repeats everything that failed. It is started by the backoff timer, reconnecting, returning to the
 *   app, a deletion that failed halfway, or a direct syncPlayerProgressToCloud() call. Once the backoff is used up,
 *   a record change plans the next one, at least 10 minutes after the last.
 * - An ordinary round syncs current records and leaves failed parts alone. A finished profile load or import, a replay
 *   that is stored late, a late profile write that is out of date and record changes start one; while nothing works at
 *   all, changes wait for the retry round.
 * Counted as failures: every failed retry round, a failed start or profile load, and the first failure of an
 * ordinary round. Later ordinary rounds do not add to the count.
 */
export function createCloudSync(attempt: (retry: boolean) => Promise<CloudSyncOutcome>) {
  let running: Promise<boolean> | null = null;
  let queued: Promise<boolean> | null = null;
  let queuedRetry = false;
  let changeQueued = false;
  let retrying = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let failingSince = 0;
  let lastRetryAt = 0;
  let allFailed = false;
  let noticed = false;
  let stopped = false;

  const clearRetry = () => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const clearTimers = () => {
    clearRetry();
    clearTimeout(noticeTimer);
    noticeTimer = undefined;
  };
  const scheduleRetry = (delay: number) => {
    clearRetry();
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void request(true);
    }, delay);
  };
  const notice = () => {
    if (noticed) return;
    noticed = true;
    showFeedback(t('cloudSync.failed'), 'error', 8_000);
  };
  const settle = (outcome: CloudSyncOutcome, retry: boolean, startedAt: number) => {
    if (stopped || outcome === 'skipped') return;
    if (outcome === 'synced') {
      failures = failingSince = 0;
      allFailed = false;
      clearTimers();
      setState('synced');
      return;
    }
    allFailed = outcome === 'failed';
    if (retry || !failures) {
      failingSince ||= startedAt;
      lastRetryAt = Date.now();
      const delay = RETRY_DELAYS_MS[failures++];
      if (delay) scheduleRetry(delay);
      if (failures >= NOTICE_AFTER_FAILURES) notice();
      else noticeTimer ??= setTimeout(notice, Math.max(0, failingSince + NOTICE_AFTER_MS - Date.now()));
    }
    setState('pending');
  };
  const run = async (retry: boolean): Promise<boolean> => {
    if (retry) clearRetry();
    retrying = retry;
    const startedAt = Date.now();
    let outcome: CloudSyncOutcome;
    try {
      outcome = await attempt(retry);
    } catch (error) {
      if (!stopped) console.warn('cloud sync failed:', error);
      outcome = 'failed';
    }
    settle(outcome, retry, startedAt);
    return !stopped && (outcome === 'synced' || outcome === 'partial');
  };

  /** Run a round now, or one more after the current one. True once the profile was written. */
  function request(retry: boolean): Promise<boolean> {
    if (stopped) return Promise.resolve(false);
    if (!running) {
      running = run(retry).finally(() => {
        running = null;
        retrying = false;
      });
      return running;
    }
    queuedRetry ||= retry;
    queued ??= running.then(() => {
      const next = queuedRetry;
      queued = null;
      queuedRetry = false;
      return request(next);
    });
    return queued;
  }

  function recordsChanged(): void {
    if (stopped || queued || changeQueued) return; // The waiting round reads the latest records.
    if (running) {
      changeQueued = true;
      void running.then(() => {
        changeQueued = false;
        recordsChanged();
      });
      return;
    }
    if (failures && !retryTimer) {
      const wait = lastRetryAt + LONG_RETRY_MS - Date.now();
      if (wait <= 0) return void request(true);
      scheduleRetry(wait);
    }
    if (!allFailed) void request(false);
  }

  return {
    request,
    recordsChanged,
    /** The device may be able to reach the cloud again: retry now if something is waiting. */
    nudge() {
      if (failures && !retrying) void request(true);
    },
    /** Record a failure that happened outside a round (sign-in or profile load). */
    noteFailure() {
      if (!running) settle('failed', true, Date.now());
    },
    /**
     * A profile write succeeded after it had been reported as timed out. A round that wrote the profile meanwhile has
     * the last word; otherwise `check` tells what that write left to do, 'failed' meaning that it is out of date.
     */
    async settleLate(check: () => CloudSyncOutcome) {
      while (running || queued) if (await (running ?? queued)) return;
      const outcome = stopped ? 'skipped' : check();
      if (outcome === 'failed') void request(false);
      else if (outcome === 'partial') {
        allFailed = false;
        setState('pending'); // The backoff that is already running retries the rest.
      } else settle(outcome, false, 0);
    },
    isStopped: () => stopped,
    stop() {
      stopped = true;
      clearTimers();
    },
    /** Deletion failed halfway: the cloud copy may be incomplete, so upload everything again. */
    resume() {
      stopped = false;
      setState('pending');
      void request(true);
    },
    /** Settles when no round is running. */
    async idle() {
      while (running) await running;
    },
  };
}
