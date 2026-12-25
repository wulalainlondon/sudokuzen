// PWA cloud sync: replays live in their own documents, the profile only keeps scores.
// Invariant: a profile record that has a replay always names an existing replay document,
// except for inline replays (from the original import or an older app version) that have not been moved yet.
// Downloaded on first use by replaySyncLoader.ts, and so is replayLedger.ts, which nothing else may import: that keeps
// both out of the startup files. Never import client.ts.
// Scheduling, timeouts and status are in cloudSync.ts; storage keys and merge rules are in client.ts.

import type { FirestoreDbLike } from '../game/state';
import type { FirestoreDocRef } from './types';
import { firebaseServerTimestamp } from './runtime';
import { sanitizeReplayHistory } from '../shared/records/levelRecords';
import { CloudTimeoutError, READ_TIMEOUT_MS, withTimeout, type CloudSyncOutcome } from './cloudSync';
import { confirmReplay, isReplayConfirmed } from './replayLedger';

export { clearReplayLedger, markSynced } from './replayLedger';

const REPLAY_COLLECTION = 'replays';
const UPLOAD_TIMEOUT_MS = 15_000;
const PROFILE_TIMEOUT_MS = 20_000;
const CONCURRENCY = 5;
const MAX_CONSECUTIVE_TIMEOUTS = 5;
const MAX_UPLOAD_PASSES = 4;

export type ReplayKind = 'classic' | 'speed' | 'practice' | 'duo';
interface ReplayRecord {
  time: number;
  stars?: number;
  submissions?: number;
  techKey?: string;
  replayHistory: unknown[];
  replayId?: string;
}
export type ReplayTable = Record<string, ReplayRecord>;
type ReplayTables = Record<ReplayKind, ReplayTable>;

const KINDS: ReplayKind[] = ['classic', 'speed', 'practice', 'duo'];
const PROFILE_FIELD: Record<ReplayKind, string> = {
  classic: 'records',
  speed: 'speedRecords',
  practice: 'practiceRecords',
  duo: 'journey.duoPuzzleRecords',
};

function asMap(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Raw record tables as stored in a cloud profile document. */
function cloudRecordTable(profile: Record<string, unknown>, kind: ReplayKind): Record<string, unknown> {
  return asMap(kind === 'duo' ? asMap(profile.journey).duoPuzzleRecords : profile[PROFILE_FIELD[kind]]);
}

function scoreOf(kind: ReplayKind, record: ReplayRecord): number | undefined {
  return kind === 'speed' ? record.submissions : record.stars;
}

function replayIdFor(kind: ReplayKind, levelId: string, record: ReplayRecord): string {
  return `${kind}_${levelId}_${record.time}_${scoreOf(kind, record)}`;
}

function fingerprint(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  return `${text.length.toString(36)}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}

class SyncStoppedError extends Error {}

interface ReplaySyncHost {
  db: FirestoreDbLike;
  profile: FirestoreDocRef;
  playerId: string;
  ownerUid: string;
  /** Best local/cloud record per level, reading this device's records at call time. */
  mergeTable(kind: ReplayKind, cloud: unknown): ReplayTable;
  /** The rest of the profile, merged with the cloud copy and keyed by Firestore field path. */
  mergeFields(cloud: Record<string, unknown>): Record<string, unknown>;
  isStopped(): boolean;
  /** A replay that had already been reported as timed out is stored after all. */
  onLateReplay(): void;
  /** The same for the profile. `check` compares what was written with the records of the moment it is called. */
  onLateProfile(check: () => CloudSyncOutcome): void;
}

interface ReplayUpload {
  id: string;
  print: string;
  kind: ReplayKind;
  levelId: string;
  record: ReplayRecord;
  payload: string;
}

const _pendingUploads = new Map<string, Promise<void>>();
let _pendingProfile: Promise<void> | null = null;
/** Replays already tried since the last retry round; ordinary rounds leave them alone. New content is a new entry. */
const _awaitingRetry = new Set<string>();
const attemptKey = (item: ReplayUpload): string => `${item.id} ${item.print}`;

/** Settles once no replay or profile write is still queued, however old it is. */
export async function waitForReplayWrites(): Promise<void> {
  await Promise.all([..._pendingUploads.values(), _pendingProfile]);
}

interface SyncRound {
  consecutiveTimeouts: number;
  /** Each replay is serialized once per round; if it changes meanwhile, the round after that change uploads it. */
  replays: Map<string, ReplayUpload>;
}

function describeReplay(
  replays: SyncRound['replays'],
  kind: ReplayKind,
  levelId: string,
  record: ReplayRecord,
): ReplayUpload {
  const id = replayIdFor(kind, levelId, record);
  let item = replays.get(id);
  if (!item) {
    const payload = JSON.stringify(record.replayHistory);
    item = { id, print: fingerprint(payload), kind, levelId, record, payload };
    replays.set(id, item);
  }
  return item;
}

function isConfirmed(playerId: string, item: ReplayUpload): boolean {
  return isReplayConfirmed(playerId, item.id, item.print);
}

function replaysToUpload(playerId: string, tables: ReplayTables, replays: SyncRound['replays']): ReplayUpload[] {
  return KINDS.flatMap((kind) =>
    Object.entries(tables[kind])
      .filter(([, record]) => record.replayHistory.length > 0)
      .map(([levelId, record]) => describeReplay(replays, kind, levelId, record))
      .filter((item) => !isConfirmed(playerId, item) && !_awaitingRetry.has(attemptKey(item))),
  );
}

async function uploadReplay(host: ReplaySyncHost, item: ReplayUpload): Promise<void> {
  let timedOut = false;
  const write = (async () =>
    host.profile
      .collection(REPLAY_COLLECTION)
      .doc(item.id)
      .set({
        ownerUid: host.ownerUid,
        playerId: host.playerId,
        kind: item.kind,
        levelId: item.levelId,
        time: item.record.time,
        score: scoreOf(item.kind, item.record),
        payload: item.payload,
        updatedAt: firebaseServerTimestamp(),
      }))().then(() => {
    confirmReplay(host.playerId, item.id, item.print);
    _awaitingRetry.delete(attemptKey(item));
  });
  const settled = write.then(
    () => {
      _pendingUploads.delete(item.id);
      if (timedOut) host.onLateReplay();
    },
    () => {
      _pendingUploads.delete(item.id);
    },
  );
  _pendingUploads.set(item.id, settled);
  try {
    await withTimeout(write, UPLOAD_TIMEOUT_MS);
  } catch (error) {
    timedOut = error instanceof CloudTimeoutError;
    throw error;
  }
}

async function uploadReplays(host: ReplaySyncHost, items: ReplayUpload[], round: SyncRound): Promise<void> {
  for (const item of items) _awaitingRetry.add(attemptKey(item));
  const ready = items.filter((item) => !_pendingUploads.has(item.id));
  for (let start = 0; start < ready.length; start += CONCURRENCY) {
    if (host.isStopped()) throw new SyncStoppedError();
    if (round.consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) return;
    const results = await Promise.allSettled(
      ready.slice(start, start + CONCURRENCY).map((item) => uploadReplay(host, item)),
    );
    for (const result of results) {
      const timedOut = result.status === 'rejected' && result.reason instanceof CloudTimeoutError;
      round.consecutiveTimeouts = timedOut ? round.consecutiveTimeouts + 1 : 0;
      if (result.status === 'rejected') console.warn('replay upload failed:', result.reason);
    }
  }
}

function cloudTable(
  host: ReplaySyncHost,
  replays: SyncRound['replays'],
  kind: ReplayKind,
  table: ReplayTable,
  existing: Record<string, unknown>,
): { table: Record<string, unknown>; held: number } {
  // Starting from the cloud copy means a skipped record can never clear the table.
  const out: Record<string, unknown> = { ...existing };
  let held = 0;
  for (const [levelId, record] of Object.entries(table)) {
    const id = replayIdFor(kind, levelId, record);
    const hasReplay = record.replayHistory.length > 0;
    if (hasReplay && !isConfirmed(host.playerId, describeReplay(replays, kind, levelId, record))) {
      held++; // Keep the cloud's older score and replay together until the upload succeeds.
      continue;
    }
    out[levelId] = {
      time: record.time,
      ...(kind === 'speed' ? { submissions: record.submissions } : { stars: record.stars }),
      ...(record.techKey === undefined ? {} : { techKey: record.techKey }),
      replayHistory: [],
      ...(hasReplay || record.replayId === id ? { replayId: id } : {}),
    };
  }
  return { table: out, held };
}

function nestFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(fields)) {
    const [parent, child] = path.split('.');
    if (child === undefined) out[parent] = value;
    else out[parent] = { ...asMap(out[parent]), [child]: value };
  }
  return out;
}

interface ProfilePlan {
  /** What to write, keyed by Firestore field path. */
  fields: Record<string, unknown>;
  /** Records that keep the cloud's older score because their replay was not stored. */
  held: number;
  /** Replays that have to be uploaded before the profile is written. */
  missing: ReplayUpload[];
}

/** The cloud copy merged with this device's records. The same input always gives the same plan. */
function planProfile(host: ReplaySyncHost, replays: SyncRound['replays'], cloud: Record<string, unknown>): ProfilePlan {
  const tables = Object.fromEntries(
    KINDS.map((kind) => [kind, host.mergeTable(kind, cloudRecordTable(cloud, kind))]),
  ) as ReplayTables;
  const fields = host.mergeFields(cloud);
  let heldRecords = 0;
  for (const kind of KINDS) {
    const { table, held } = cloudTable(host, replays, kind, tables[kind], cloudRecordTable(cloud, kind));
    fields[PROFILE_FIELD[kind]] = table;
    heldRecords += held;
  }
  return { fields, held: heldRecords, missing: replaysToUpload(host.playerId, tables, replays) };
}

/** Everything a plan writes except the server's time. */
function contentOf(plan: ProfilePlan): string {
  return JSON.stringify({ ...plan.fields, progressUpdatedAt: null });
}

/** Merges and writes the profile, unless it holds replays that must be uploaded first; those are returned instead. */
async function commitProfile(host: ReplaySyncHost, round: SyncRound): Promise<ProfilePlan> {
  let plan: ProfilePlan = { fields: {}, held: 0, missing: [] };
  let cloud: Record<string, unknown> = {};
  let written = '';
  let timedOut = false;
  const transaction = host.db.runTransaction(async (tx) => {
    if (host.isStopped()) throw new SyncStoppedError();
    const snap = await tx.get(host.profile);
    if (host.isStopped()) throw new SyncStoppedError();
    cloud = (snap.exists && snap.data()) || {};
    plan = planProfile(host, round.replays, cloud);
    if (plan.missing.length) throw new Error('Profile has replays that are not uploaded yet');
    written = contentOf(plan);
    tx.set(host.profile, nestFields(plan.fields), { mergeFields: Object.keys(plan.fields) });
  });
  const checkLate = (): CloudSyncOutcome => {
    // Not the round's replays: they may have changed since.
    const now = planProfile(host, new Map(), cloud);
    if (now.missing.length || contentOf(now) !== written) return 'failed';
    return now.held ? 'partial' : 'synced';
  };
  const settled: Promise<void> = transaction.then(
    () => {
      if (_pendingProfile === settled) _pendingProfile = null;
      if (timedOut) host.onLateProfile(checkLate);
    },
    () => {
      if (_pendingProfile === settled) _pendingProfile = null;
    },
  );
  _pendingProfile = settled;
  try {
    await withTimeout(transaction, PROFILE_TIMEOUT_MS);
  } catch (error) {
    timedOut = error instanceof CloudTimeoutError;
    if (plan.missing.length && !timedOut) return plan;
    throw error;
  }
  return plan;
}

export async function syncReplayProfile(host: ReplaySyncHost, retry: boolean): Promise<CloudSyncOutcome> {
  if (_pendingProfile) return 'failed'; // A timed-out transaction may still commit.
  if (retry) _awaitingRetry.clear();
  const round: SyncRound = { consecutiveTimeouts: 0, replays: new Map() };
  for (let pass = 0; ; pass++) {
    const { missing, held } = await commitProfile(host, round);
    if (!missing.length) return held ? 'partial' : 'synced';
    if (pass === MAX_UPLOAD_PASSES) return 'failed';
    await uploadReplays(host, missing, round);
  }
}

interface ReplayRestoreHost {
  profile: FirestoreDocRef;
  playerId: string;
  readTable(kind: ReplayKind): ReplayTable;
  /** Stores a table without starting another sync. Throws when the device has no storage left. */
  writeTable(kind: ReplayKind, table: ReplayTable): void;
  isStopped(): boolean;
}

/** Fill in replays the cloud profile names for scores this device already shows. */
export async function restoreReplays(host: ReplayRestoreHost, cloud: Record<string, unknown>): Promise<void> {
  const wanted = KINDS.flatMap((kind) => {
    const remote = cloudRecordTable(cloud, kind);
    return Object.entries(host.readTable(kind)).flatMap(([levelId, record]) => {
      const id = replayIdFor(kind, levelId, record);
      return !record.replayHistory.length && asMap(remote[levelId]).replayId === id ? [{ kind, levelId, id }] : [];
    });
  });
  for (let start = 0; start < wanted.length; start += CONCURRENCY) {
    if (host.isStopped()) return;
    const batch = wanted.slice(start, start + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(({ id }) =>
        withTimeout(host.profile.collection(REPLAY_COLLECTION).doc(id).get({ source: 'server' }), READ_TIMEOUT_MS),
      ),
    );
    if (host.isStopped() || results.every((result) => result.status === 'rejected')) return;
    for (const kind of KINDS) {
      const table = host.readTable(kind); // The player may have set a new best meanwhile.
      let changed = false;
      batch.forEach((item, index) => {
        const result = results[index];
        const record = table[item.levelId];
        if (item.kind !== kind || result.status !== 'fulfilled' || !record || record.replayHistory.length) return;
        if (replayIdFor(kind, item.levelId, record) !== item.id) return;
        const replayHistory = readReplayDocument(result.value.data(), item, record);
        if (!replayHistory) return;
        confirmReplay(host.playerId, item.id, fingerprint(JSON.stringify(replayHistory)));
        const restored = { ...record, replayHistory };
        delete restored.replayId;
        table[item.levelId] = restored;
        changed = true;
      });
      if (!changed) continue;
      try {
        host.writeTable(kind, table);
      } catch (error) {
        console.warn('replay restore stopped, device storage is full:', error);
        return;
      }
    }
  }
}

function readReplayDocument(
  data: Record<string, unknown> | undefined,
  item: { kind: ReplayKind; levelId: string },
  record: ReplayRecord,
): unknown[] | null {
  if (
    !data ||
    data.kind !== item.kind ||
    data.levelId !== item.levelId ||
    data.time !== record.time ||
    data.score !== scoreOf(item.kind, record) ||
    typeof data.payload !== 'string'
  )
    return null;
  try {
    const raw: unknown = JSON.parse(data.payload);
    const history = sanitizeReplayHistory(raw);
    return Array.isArray(raw) && history.length > 0 && history.length === raw.length ? history : null;
  } catch {
    return null;
  }
}
