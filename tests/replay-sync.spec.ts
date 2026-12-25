// @vitest-environment jsdom
// The A numbers in test names are the acceptance criteria of the replay split:
//   A1 a 1 MB history syncs and the profile stays small      A2 a refused replay never costs or mismatches a score
//   A3 lost local replays are restored for the same player   A4 nothing is uploaded again without a change
//   A5 inline cloud replays move, even when interrupted      A6 deleting an account leaves no replay behind
//   A7 security rules (rules-tests/replays.rules.test.mjs)   A8 iOS and legacy writes stay exactly the same
//   A9 failures are shown, retried on schedule and recover   A10 a weaker device keeps the better score and replay
//   A11 replays from older app versions are moved as well    A12 records without a replay are never looked up
// The B numbers are about profile writes that succeed after they had been reported as timed out:
//   B1 and B4g one slow write is enough    B2 to B4f nothing that changed meanwhile is lost or reported as synced
import { createHash } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb, type DbOperation, type DocData, type MemoryDb } from './helpers/memoryFirestore';

const fixture = vi.hoisted(() => ({
  legacyDb: null as unknown,
  legacyAuthAnswers: true,
  runtime: vi.fn(),
  deleteAuth: vi.fn(),
}));
vi.mock('../src/firebase/runtime', () => ({
  getAuthUid: () => 'owner',
  initAnonymousAuth: async () => 'owner',
  ensureFirebaseRuntime: fixture.runtime,
  firebaseServerTimestamp: () => 123,
  getLegacyProfileDb: async () => {
    if (!fixture.legacyAuthAnswers) throw new Error('Original sign-in check timed out');
    return fixture.legacyDb;
  },
  getLegacyLeaderboardDb: async () => null,
  callDuoFunction: vi.fn(),
  deleteCurrentAuthUser: fixture.deleteAuth,
  signOutLegacySession: async () => {},
}));

const PLAYER = 'p_owner';
const PROFILE = `editions/pwa/player_profiles/${PLAYER}`;
const REPLAYS = `${PROFILE}/replays/`;
const FAILED_MESSAGE = '雲端同步失敗，會自動重試。同步完成前請不要清除瀏覽器資料';

interface TestRecord {
  time: number;
  stars?: number;
  submissions?: number;
  techKey?: string;
  replayHistory: DocData[];
  replayId?: string;
}
type Table = Record<string, TestRecord>;

function replay(seed: string, actions = 2): DocData[] {
  return Array.from({ length: actions }, (_, t) => ({
    t,
    type: 'fill',
    detail: `${seed}:${t}`,
    idx: t % 81,
    val: 1,
    notes: null,
  }));
}
const classic = (time: number, seed: string, stars = 3): TestRecord => ({ time, stars, replayHistory: replay(seed) });
const scoreOnly = (time: number, stars = 3): TestRecord => ({ time, stars, replayHistory: [] });

const save = (key: string, value: unknown) => localStorage.setItem(key, JSON.stringify(value));
const load = (key: string): Table => JSON.parse(localStorage.getItem(key) || '{}') as Table;
const profile = (db: MemoryDb) => db.data.get(PROFILE) as DocData & { records: Table; journey: DocData };
const replayDocs = (db: MemoryDb) => [...db.data.keys()].filter((key) => key.startsWith(REPLAYS));
const count = (db: MemoryDb, type: DbOperation, prefix = REPLAYS) =>
  db.operations.filter((op) => op.type === type && op.path.startsWith(prefix)).length;
const cloudTables = (doc: DocData): [string, Table][] => [
  ['classic', (doc.records ?? {}) as Table],
  ['speed', (doc.speedRecords ?? {}) as Table],
  ['practice', (doc.practiceRecords ?? {}) as Table],
  ['duo', ((doc.journey as DocData | undefined)?.duoPuzzleRecords ?? {}) as Table],
];

/** Every record that names a replay must name the stored replay of exactly that score. */
function expectReplaysMatchScores(db: MemoryDb): void {
  for (const [kind, table] of cloudTables(profile(db) ?? {})) {
    for (const [levelId, record] of Object.entries(table)) {
      const score = kind === 'speed' ? record.submissions : record.stars;
      const id = `${kind}_${levelId}_${record.time}_${score}`;
      if (record.replayId === undefined || record.replayHistory.length) continue;
      expect(record.replayId).toBe(id);
      expect(db.data.get(REPLAYS + id)).toMatchObject({ kind, levelId, time: record.time, score });
    }
  }
}

/** Load the app as a fresh page would: new modules, same localStorage. */
async function openApp(db: MemoryDb | null, downloadSync = true) {
  vi.resetModules();
  document.body.innerHTML = '';
  const { gs } = await import('../src/game/state');
  const client = await import('../src/firebase/client');
  const sync = await import('../src/firebase/cloudSyncStatus');
  // A real download takes real time, which the fake clock would skip over and count as a timeout.
  if (downloadSync) await (await import('../src/firebase/replaySyncLoader')).loadReplaySync();
  Object.assign(gs, { firebaseReady: !!db, db: db?.db ?? null, aliasInputEl: null });
  localStorage.setItem('sudoku_player_id', PLAYER);
  localStorage.setItem('sudoku_player_alias', 'Tester');
  return { gs, client, sync };
}
/** Load the profile and wait for the background round. */
async function openAndSync(db: MemoryDb) {
  const app = await openApp(db);
  await app.client.hydratePlayerProfileFromCloud();
  await app.client.syncPlayerProgressToCloud();
  await settle();
  return app;
}
async function settle(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.advanceTimersByTimeAsync(0);
}
/** Start in the same order as bootstrap.ts, with the bridge that syncs every local change. */
async function openWithBridge(db: MemoryDb) {
  const app = await openApp(db);
  app.client.startCloudSyncRecovery();
  await app.client.hydratePlayerProfileFromCloud();
  app.client.installPlayerCloudSyncBridge();
  await settle();
  return app;
}
/** Give this install an original profile that the first start imports. */
async function withOriginalProfile(source: MemoryDb | null): Promise<void> {
  vi.resetModules();
  fixture.legacyDb = source?.db ?? null;
  localStorage.setItem('sudoku_player_id', 'p_old');
  const { prepareEditionMigration } = await import('../src/platform/editionMigration');
  prepareEditionMigration();
}
/** From now on, storing `key` (or, without a key, anything that takes more room) fails. */
function fillStorage(key?: string): void {
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
    if (key ? name === key : value.length > (this.getItem(name)?.length ?? 0)) throw new Error('QuotaExceededError');
    setItem.call(this, name, value);
  });
}
const MINUTE = 60_000;
const toast = () => document.getElementById('feedback-toast')?.textContent ?? null;

const nativeSetItem = Storage.prototype.setItem;
const nativeRemoveItem = Storage.prototype.removeItem;
const removeListeners: (() => void)[] = [];

beforeEach(() => {
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((type: string, listener: unknown, options?: unknown) => {
      add(type, listener as EventListener, options as AddEventListenerOptions);
      removeListeners.push(() => target.removeEventListener(type, listener as EventListener));
    });
  }
  vi.useFakeTimers();
  vi.stubEnv('VITE_APP_EDITION', 'pwa');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {}); // jsdom reports location.reload().
  localStorage.clear();
  fixture.legacyDb = null;
  fixture.legacyAuthAnswers = true;
  // The native digest finishes on another thread, outside the fake clock.
  vi.spyOn(crypto.subtle, 'digest').mockImplementation(
    async (_algorithm, data) =>
      Uint8Array.from(
        createHash('sha256')
          .update(data as Uint8Array)
          .digest(),
      ).buffer,
  );
  fixture.runtime.mockReset().mockResolvedValue(null);
  fixture.deleteAuth.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock('../src/firebase/downloadFirst');
  // Undo the sync bridge and the listeners of this test's app, as closing the page would.
  Storage.prototype.setItem = nativeSetItem;
  Storage.prototype.removeItem = nativeRemoveItem;
  for (const remove of removeListeners.splice(0)) remove();
});

describe('PWA replay documents', () => {
  it('A1 moves a 1 MB imported history into replay documents and keeps the profile small', async () => {
    const records: Table = {};
    for (let level = 1; level <= 85; level++)
      records[level] = { time: 100 + level, stars: 3, replayHistory: replay(`level-${level}`, 180) };
    const source = {
      records,
      speedRecords: { 9: { time: 50, submissions: 1, replayHistory: replay('speed') } },
      practiceRecords: { 701: { ...classic(40, 'practice'), techKey: 'naked_single' } },
      journey: { duoProfile: { wins: 40, losses: 63 } },
    };
    expect(JSON.stringify(source).length).toBeGreaterThan(1_040_000);
    fixture.legacyDb = {
      collection: () => ({
        doc: () => ({
          get: async () => ({ exists: true, data: () => structuredClone(source) }),
          collection: () => ({ get: async () => ({ docs: [] }) }),
        }),
      }),
    };
    localStorage.setItem('sudoku_player_id', 'p_old');
    const { prepareEditionMigration } = await import('../src/platform/editionMigration');
    prepareEditionMigration();
    const db = memoryDb();
    await openAndSync(db);

    expect(JSON.stringify(profile(db)).length).toBeLessThan(100_000);
    expect(replayDocs(db)).toHaveLength(87);
    for (const [level, record] of Object.entries(records)) {
      expect(profile(db).records[level]).toEqual({
        time: record.time,
        stars: 3,
        replayHistory: [],
        replayId: `classic_${level}_${record.time}_3`,
      });
      const stored = db.data.get(`${REPLAYS}classic_${level}_${record.time}_3`)!;
      expect(JSON.parse(String(stored.payload))).toEqual(record.replayHistory);
    }
    expect(profile(db).practiceRecords).toMatchObject({ 701: { techKey: 'naked_single' } });
    expect(profile(db).journey).toMatchObject({ pwaBaselineProfile: { wins: 40, losses: 63 } });
    expectReplaysMatchScores(db);
  });

  it('A2 keeps the old cloud score with its old replay until the new replay is stored', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(90, 'old'), 8: classic(50, 'other') });
    const { client, sync } = await openAndSync(db);
    save('sudoku_records', { 7: classic(60, 'new'), 8: classic(50, 'other'), 9: classic(30, 'third') });
    save('sudoku_duo_profile_v2_pwa', { wins: 4, losses: 1 });
    db.control.reply = (type, path) => (type === 'set' && path.includes('classic_7_') ? 'reject' : undefined);
    expect(await client.syncPlayerProgressToCloud()).toBe(true);
    expect(profile(db).records[7]).toMatchObject({ time: 90, replayId: 'classic_7_90_3' });
    expect(profile(db).records[9]).toMatchObject({ time: 30, replayId: 'classic_9_30_3' });
    expect(profile(db).journey).toMatchObject({ duoProfile: { wins: 4, losses: 1 } });
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    expectReplaysMatchScores(db);

    db.control.reply = () => undefined;
    await settle(5_000);
    expect(profile(db).records[7]).toMatchObject({ time: 60, replayId: 'classic_7_60_3' });
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    expectReplaysMatchScores(db);
  });

  it('A2 never clears a cloud table when its only replay, or every replay, is refused', async () => {
    const inline = { 7: classic(90, 'inline') };
    const db = memoryDb({
      [PROFILE]: { records: inline, speedRecords: { 5: { time: 9, submissions: 2, replayHistory: replay('s') } } },
    });
    save('sudoku_records', { 7: classic(60, 'better') });
    save('sudoku_practice_records', { 701: classic(20, 'practice') });
    save('sudoku_duo_profile_v2_pwa', { wins: 2 });
    db.control.reply = (type, path) => (type === 'set' && path.startsWith(REPLAYS) ? 'reject' : undefined);
    await openAndSync(db);
    expect(profile(db).records).toEqual(inline);
    expect(profile(db).speedRecords).toEqual({ 5: { time: 9, submissions: 2, replayHistory: replay('s') } });
    expect(profile(db).practiceRecords).toEqual({});
    expect(profile(db).journey).toMatchObject({ duoProfile: { wins: 2 } });
  });

  it('A3 restores every replay for the same player and rejects ones that do not match', async () => {
    const db = memoryDb();
    save('sudoku_records', Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, classic(40 + i, `c${i}`)])));
    save('sudoku_speed_records', { 3: { time: 30, submissions: 2, replayHistory: replay('speed') } });
    save('sudoku_practice_records', { 701: { ...classic(20, 'practice'), techKey: 'hidden_single' } });
    save('sudoku_duo_puzzle_records_v1_pwa', { '-123': classic(70, 'duo', 2) });
    await openAndSync(db);
    const keys = ['sudoku_records', 'sudoku_speed_records', 'sudoku_practice_records'];
    const original = keys.map(load);
    const uploads = count(db, 'set');

    localStorage.clear();
    await openAndSync(db);
    expect(keys.map(load)).toEqual(original);
    expect(load('sudoku_duo_puzzle_records_v1_pwa')).toEqual({ '-123': classic(70, 'duo', 2) });
    expect(count(db, 'set')).toBe(uploads); // Restored replays count as confirmed.

    db.data.get(`${REPLAYS}classic_1_40_3`)!.score = 2;
    db.data.get(`${REPLAYS}classic_2_41_3`)!.payload = '{broken';
    localStorage.clear();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    db.control.reply = (type, path) => (type === 'get' && path.startsWith(REPLAYS) ? gate : undefined);
    const app = await openApp(db);
    await app.client.hydratePlayerProfileFromCloud();
    save('sudoku_records', { ...load('sudoku_records'), 3: scoreOnly(5) }); // A new best while the replay loads.
    release();
    await settle();
    const restored = load('sudoku_records');
    expect([restored[1], restored[2], restored[3]].map((record) => record.replayHistory)).toEqual([[], [], []]);
    expect(restored[4]).toEqual(original[0][4]);
  });

  it('A3 stops restoring when the device has no storage left', async () => {
    const db = memoryDb();
    save('sudoku_records', Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, classic(40, `c${i}`)])));
    await openAndSync(db);
    localStorage.clear();
    const app = await openApp(db);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'sudoku_records' && value.includes('"detail"')) throw new Error('QuotaExceededError');
      setItem.call(this, key, value);
    });
    db.operations.length = 0;
    await app.client.hydratePlayerProfileFromCloud();
    await settle();
    expect(count(db, 'get')).toBe(5);
    expect(load('sudoku_records')[1]).toMatchObject({ time: 40, stars: 3, replayHistory: [] });
  });

  it('A4 uploads nothing again when no record changed, including after a reload', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(90, 'a'), 8: classic(50, 'b') });
    const { client } = await openAndSync(db);
    expect(count(db, 'set')).toBe(2);
    const before = cloudTables(structuredClone(profile(db)));
    db.operations.length = 0;
    await client.syncPlayerProgressToCloud();
    expect(db.operations.filter((op) => op.type !== 'commit')).toEqual([{ type: 'get', path: PROFILE }]);
    await openAndSync(db);
    expect(count(db, 'set')).toBe(0);
    expect(cloudTables(profile(db))).toEqual(before);
  });

  it('serializes each replay once per round', async () => {
    const db = memoryDb({ [PROFILE]: { records: { 9: classic(30, 'cloud') } } });
    save('sudoku_records', { 7: classic(90, 'a'), 8: classic(50, 'b') });
    const { client } = await openApp(db);
    const stringify = vi.spyOn(JSON, 'stringify');
    await client.hydratePlayerProfileFromCloud();
    await settle();
    expect(replayDocs(db)).toHaveLength(3);
    const replays = stringify.mock.calls.filter(([value]) => Array.isArray(value) && value[0]?.detail);
    expect(replays).toHaveLength(3);
  });

  it('A5 resumes the move of inline replays after an interruption at any step', async () => {
    const inline = { 1: classic(10, 'a'), 2: classic(20, 'b'), 3: classic(30, 'c', 2) };
    const start = { [PROFILE]: { records: inline, journey: { duoPuzzleRecords: { '-5': classic(40, 'd') } } } };
    const expected = [
      ['classic_1_10_3', inline[1]],
      ['classic_2_20_3', inline[2]],
      ['classic_3_30_2', inline[3]],
      ['duo_-5_40_3', classic(40, 'd')],
    ] as const;
    const everyReplayIsInTheCloud = (db: MemoryDb) => {
      const text = JSON.stringify([...db.data.entries()]).replaceAll('\\"', '"');
      for (const [, record] of expected) expect(text).toContain(`"detail":"${record.replayHistory[0].detail}"`);
    };
    let completed = false;
    for (let stopAt = 0; !completed; stopAt++) {
      localStorage.clear();
      const db = memoryDb(start);
      let steps = 0;
      db.control.reply = () => (steps++ >= stopAt ? 'reject' : undefined);
      db.control.onChange = () => {
        expectReplaysMatchScores(db);
        everyReplayIsInTheCloud(db);
      };
      const app = await openApp(db);
      await app.client.hydratePlayerProfileFromCloud();
      await settle();
      completed = app.sync.getCloudSyncStatus().state === 'synced';
      everyReplayIsInTheCloud(db);

      db.control.reply = () => undefined;
      await openAndSync(db);
      expect(replayDocs(db)).toHaveLength(4);
      for (const [id, record] of expected)
        expect(JSON.parse(String(db.data.get(REPLAYS + id)!.payload))).toEqual(record.replayHistory);
      for (const [, table] of cloudTables(profile(db)))
        for (const record of Object.values(table)) {
          expect(record.replayHistory).toEqual([]);
          expect(record.replayId).toBeTruthy();
        }
      expect(stopAt).toBeLessThan(60);
    }
  });

  it('A5 merges again when another device commits during the transaction', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(90, 'a') });
    let interfered = false;
    db.control.reply = (type) => {
      if (type === 'commit' && !interfered) {
        interfered = true;
        db.write(PROFILE, { records: { 8: scoreOnly(33) }, achievements: { x: { date: '2026-01-01' } } });
      }
      return undefined;
    };
    await openAndSync(db);
    expect(interfered).toBe(true);
    expect(profile(db).records).toMatchObject({ 7: { time: 90 }, 8: { time: 33 } });
    expect(profile(db).achievements).toEqual({ x: { date: '2026-01-01' } });
  });

  it('A10 keeps the better score and replay when a weaker device syncs', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(40, 'best') });
    await openAndSync(db);
    const strongDevice = { ...localStorage };

    localStorage.clear();
    save('sudoku_records', { 7: classic(80, 'weak') });
    await openAndSync(db);
    expect(profile(db).records[7]).toMatchObject({ time: 40, replayId: 'classic_7_40_3' });
    expect(JSON.parse(String(db.data.get(`${REPLAYS}classic_7_40_3`)!.payload))).toEqual(replay('best'));

    // An older app version overwrites the profile; the strong device puts its best back.
    db.write(PROFILE, { records: { 7: classic(80, 'weak') } }, { merge: true });
    localStorage.clear();
    for (const [key, value] of Object.entries(strongDevice)) localStorage.setItem(key, value);
    await openAndSync(db);
    expect(profile(db).records[7]).toEqual({ ...scoreOnly(40), replayId: 'classic_7_40_3' });
    expectReplaysMatchScores(db);
  });

  it('A11 moves inline replays written later by an older app version', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(90, 'first') });
    const { client } = await openAndSync(db);

    // Already loaded here when the older version saves a better score.
    db.write(PROFILE, { records: { 7: classic(50, 'later') } }, { merge: true });
    expect(await client.syncPlayerProgressToCloud()).toBe(true);
    expect(profile(db).records[7]).toEqual({ ...scoreOnly(50), replayId: 'classic_7_50_3' });
    expect(JSON.parse(String(db.data.get(`${REPLAYS}classic_7_50_3`)!.payload))).toEqual(replay('later'));

    // Saved between this round's uploads and its transaction.
    save('sudoku_records', { 7: classic(90, 'first'), 8: classic(20, 'mine') });
    db.control.reply = (type, path) => {
      if (type === 'set' && path.endsWith('classic_8_20_3'))
        db.write(PROFILE, { records: { 9: classic(10, 'race') } }, { merge: true });
      return undefined;
    };
    expect(await client.syncPlayerProgressToCloud()).toBe(true);
    expect(profile(db).records[9]).toEqual({ ...scoreOnly(10), replayId: 'classic_9_10_3' });
    expect(JSON.parse(String(db.data.get(`${REPLAYS}classic_9_10_3`)!.payload))).toEqual(replay('race'));
    expectReplaysMatchScores(db);
  });

  it('A11 moves inline replays even when they do not fit in device storage', async () => {
    const db = memoryDb({ [PROFILE]: { records: { 7: classic(50, 'inline') } } });
    const app = await openApp(db);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'sudoku_records') throw new Error('QuotaExceededError');
      setItem.call(this, key, value);
    });
    await app.client.hydratePlayerProfileFromCloud();
    await app.client.syncPlayerProgressToCloud();
    expect(localStorage.getItem('sudoku_records')).toBeNull();
    expect(profile(db).records[7]).toEqual({ ...scoreOnly(50), replayId: 'classic_7_50_3' });
    expect(JSON.parse(String(db.data.get(`${REPLAYS}classic_7_50_3`)!.payload))).toEqual(replay('inline'));
  });

  it('A11 finishes loading and moves replays when nothing more fits on the device', async () => {
    await withOriginalProfile(null);
    const backup = `${PROFILE}/legacy_history/`;
    const history = JSON.stringify({ duoProfile: { wins: 90 }, duoRecords: { wins: { Mia: 8 } } });
    const db = memoryDb({
      [PROFILE]: {
        records: { 7: classic(50, 'inline') },
        settings: { theme: 'dark' },
        journey: { pwaBaselineProfile: { wins: 90, losses: 4 }, practiceDone: { p: true } },
      },
      [`${backup}summary`]: { chunks: 1, contentHash: 'earlier' },
      [`${backup}part_00000`]: { payload: history },
      [`${PROFILE}/game_saves/sudoku_save_3`]: { key: 'sudoku_save_3', payload: { seconds: 5 } },
    });
    const app = await openApp(db);
    fillStorage();
    await app.client.hydratePlayerProfileFromCloud();
    app.client.installPlayerCloudSyncBridge();
    await settle();
    expect(app.client.isPlayerCloudHydrated()).toBe(true);
    expect(app.sync.getCloudSyncStatus().state).toBe('synced');
    expect(localStorage.getItem('sudoku_records')).toBeNull();
    expect(profile(db).records[7]).toEqual({ ...scoreOnly(50), replayId: 'classic_7_50_3' });
    expect(JSON.parse(String(db.data.get(`${REPLAYS}classic_7_50_3`)!.payload))).toEqual(replay('inline'));
    // What this device could not keep is still complete in the cloud.
    expect(profile(db).settings).toMatchObject({ theme: 'dark' });
    expect(profile(db).journey).toMatchObject({
      pwaBaselineProfile: { wins: 90, losses: 4 },
      practiceDone: { p: true },
    });
    expect(db.data.get(`${backup}part_00000`)).toEqual({ payload: history });
  });

  it('keeps the same completed lessons and techniques on the device and in the cloud', async () => {
    const db = memoryDb({
      [PROFILE]: {
        journey: { teachRead: { a: true, b: 'x' }, practiceDone: { c: true, d: false }, techniquesUsed: ['x', 5] },
      },
    });
    save('sudoku_teach_read', { mine: true });
    save('sudoku_techniques_used', ['y', null]);
    await openAndSync(db);
    const local = {
      teachRead: load('sudoku_teach_read'),
      practiceDone: load('sudoku_practice_done'),
      techniquesUsed: load('sudoku_techniques_used'),
    };
    expect(local).toEqual({
      teachRead: { a: true, mine: true },
      practiceDone: { c: true },
      techniquesUsed: ['y', 'x'],
    });
    expect(profile(db).journey).toMatchObject(local);
  });

  it('A12 does not look up replays for Duo records that never had one', async () => {
    const db = memoryDb();
    save('sudoku_duo_puzzle_records_v1_pwa', { '-1': scoreOnly(60), '-2': scoreOnly(70, 2) });
    for (let i = 0; i < 3; i++) await openAndSync(db);
    localStorage.clear();
    await openAndSync(db);
    expect(load('sudoku_duo_puzzle_records_v1_pwa')).toEqual({ '-1': scoreOnly(60), '-2': scoreOnly(70, 2) });
    expect(db.operations.filter((op) => op.path.includes('/replays'))).toEqual([]);
  });
});

describe('PWA account deletion', () => {
  it('A6 leaves no replay behind, even when deletion starts during an upload', async () => {
    const db = memoryDb();
    save('sudoku_records', Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, classic(40, `c${i}`)])));
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    db.control.reply = (type, path) => (type === 'set' && path.startsWith(REPLAYS) ? gate : undefined);
    const { client } = await openApp(db);
    await client.hydratePlayerProfileFromCloud();
    await settle();
    expect(count(db, 'set')).toBe(5);
    const deletion = client.deletePlayerData();
    await settle();
    release();
    await deletion;
    await settle(600_000);
    expect(count(db, 'set')).toBe(5);
    expect(db.data.size).toBe(0);
    expect(fixture.deleteAuth).toHaveBeenCalledOnce();
  });

  it('A6 reports failure instead of deleting while an earlier write may still land', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(40, 'a') });
    db.control.reply = (type, path) => (type === 'set' && path.startsWith(REPLAYS) ? 'never' : undefined);
    const { client } = await openApp(db);
    await client.hydratePlayerProfileFromCloud();
    await settle(20_000);
    const deletion = client.deletePlayerData().then(
      () => 'deleted',
      () => 'failed',
    );
    await settle(61_000);
    expect(await deletion).toBe('failed');
    expect(db.deleted).toEqual([]);
  });

  it('A6 uploads every replay again when deletion fails halfway', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(40, 'a'), 8: classic(50, 'b'), 9: classic(60, 'c') });
    const { client, sync } = await openAndSync(db);
    db.control.reply = (type, path) => (type === 'delete' && path.includes('classic_8_') ? 'reject' : undefined);
    await expect(client.deletePlayerData()).rejects.toThrow('offline');
    expect(replayDocs(db)).toHaveLength(2);
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    await settle();
    expect(replayDocs(db)).toHaveLength(3);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    expectReplaysMatchScores(db);
  });

  it('A6 leaves a loadable profile when deleting the history backup fails halfway', async () => {
    await withOriginalProfile(null);
    const db = memoryDb();
    const { client } = await openAndSync(db);
    const backup = `${PROFILE}/legacy_history/`;
    expect(db.data.has(`${backup}summary`)).toBe(true);
    let deletes = 0;
    db.control.reply = (type) => (type === 'delete' && ++deletes === 2 ? 'reject' : undefined);
    await expect(client.deletePlayerData()).rejects.toThrow('offline');
    expect(db.deleted).toEqual([`${backup}summary`]); // Never a summary that points at missing parts.
    await settle();
    expect(db.data.has(`${backup}part_00000`) && db.data.has(`${backup}summary`)).toBe(true);
  });

  it('A6 does not take an empty offline cache for an empty account', async () => {
    const db = memoryDb({ [`editions/pwa/score_owners/${PLAYER}/entries/x`]: { ownerUid: 'owner' } });
    save('sudoku_records', { 7: classic(40, 'a') });
    const { client } = await openAndSync(db);
    const stored = [...db.data.keys()];
    db.control.offline = true;
    await expect(client.deletePlayerData()).rejects.toThrow('offline');
    expect(fixture.deleteAuth).not.toHaveBeenCalled();
    db.control.offline = false;
    expect([...db.data.keys()]).toEqual(stored);

    db.operations.length = 0;
    await client.deletePlayerData();
    const reads = db.operations.filter((op) => op.type === 'list');
    expect(reads.map((op) => [op.path.replace(PROFILE, ''), op.source])).toEqual([
      ['/game_saves', 'server'],
      ['/legacy_history', 'server'],
      ['/replays', 'server'],
      [`editions/pwa/score_owners/${PLAYER}/entries`, 'server'],
      ['editions/pwa/duo_ws_rooms', 'server'],
    ]);
  });

  it('A6 never touches replays when an iOS account is deleted', async () => {
    vi.stubEnv('VITE_APP_EDITION', 'ios');
    const db = memoryDb({ [`editions/ios/player_profiles/${PLAYER}`]: { ownerUid: 'owner' } });
    const { client } = await openApp(db);
    await client.deletePlayerData();
    expect(db.data.size).toBe(0);
    expect(db.operations.filter((op) => op.path.includes('/replays') || op.source)).toEqual([]);
  });
});

describe('other realms keep their original writes', () => {
  const practiceRaw = { time: 20, stars: 3, techKey: 'naked_single' }; // Sent exactly as stored.
  const duoProfile = { playCount: {}, wins: 3, losses: 1, draws: 0, currentStreak: 0, bestStreak: 2, rivals: {} };
  function seed(duoSuffix: string, reference: boolean) {
    const id = (value: string) => (reference ? { replayId: value } : {});
    save('sudoku_records', { 7: { ...classic(90, 'a'), ...id('classic_7_90_3') }, 8: 61 });
    save('sudoku_speed_records', { 3: { time: 30, submissions: 2, replayHistory: [], ...id('speed_3_30_2') } });
    save('sudoku_practice_records', { 701: { ...practiceRaw, ...id('practice_701_20_3') } });
    save(`sudoku_duo_puzzle_records_v1${duoSuffix}`, { '-5': { ...scoreOnly(40), ...id('duo_-5_40_3') } });
    save(`sudoku_duo_profile_v2${duoSuffix}`, duoProfile);
    save('sudoku_teach_read', { lesson: true });
  }
  const expected = (musicCollection: unknown) => ({
    playerId: PLAYER,
    ownerUid: 'owner',
    alias: 'Tester',
    records: { 7: classic(90, 'a'), 8: { time: 61, stars: 1, replayHistory: [] } },
    speedRecords: { 3: { time: 30, submissions: 2, replayHistory: [] } },
    practiceRecords: { 701: practiceRaw },
    achievements: {},
    journey: {
      teachRead: { lesson: true },
      practiceDone: {},
      techniquesUsed: [],
      wildProfile: {},
      duoRecords: {},
      duoPuzzleRecords: { '-5': scoreOnly(40) },
      duoProfile,
      musicCollection,
    },
    settings: { speedrun: null, skillMode: null, theme: null, lastLevel: null },
    progressUpdatedAt: 123,
  });
  async function run(path: string) {
    const db = memoryDb();
    const { client } = await openApp(db);
    let writesBeforeReady: string[] = [];
    window.addEventListener(
      'sudoku:profile-hydrated',
      () => (writesBeforeReady = db.operations.filter((op) => op.type === 'set').map((op) => op.path)),
      { once: true },
    );
    await client.hydratePlayerProfileFromCloud();
    await client.syncPlayerProgressToCloud();
    const { getMusicCollection } = await import('../src/music/collection');
    expect(db.data.get(path)).toEqual(expected(getMusicCollection()));
    expect(db.operations.filter((op) => op.type === 'commit' || op.path.includes('/replays'))).toEqual([]);
    return writesBeforeReady;
  }

  it('A8 iOS writes the same profile, before announcing that the profile is ready', async () => {
    vi.stubEnv('VITE_APP_EDITION', 'ios');
    seed('_ios', false);
    save('sudoku_edition_migration_v1', { version: 1, edition: 'ios', sourcePlayerId: null, localPrepared: true });
    const path = `editions/ios/player_profiles/${PLAYER}`;
    expect(await run(path)).toEqual([path, `${path}/legacy_history/part_00000`, `${path}/legacy_history/summary`]);
  });

  it('A8 a PWA finishing an old Duo room writes the same original profile without replay references', async () => {
    localStorage.setItem('sudoku_duo_active_room_id', 'r_old');
    localStorage.setItem('sudoku_duo_active_role', 'host');
    seed('', true);
    await run(`player_profiles/${PLAYER}`);
  });
});

describe('retry schedule with the sync bridge installed', () => {
  // The first attempt, then retries after 5 seconds, 30 seconds, 2 minutes and 10 minutes.
  const ATTEMPTS = 5;
  const allOperations = (...dbs: MemoryDb[]) => dbs.reduce((sum, db) => sum + db.operations.length, 0);
  const originalProfile = () =>
    memoryDb({
      'player_profiles/p_old': {
        records: { 5: classic(15, 'original') },
        journey: { duoPuzzleRecords: { '-9': scoreOnly(80) }, duoProfile: { wins: 3 } },
      },
      'player_profiles/p_old/game_saves/sudoku_save_5': { key: 'sudoku_save_5', payload: { seconds: 9 } },
    });

  it('A9 retries an original profile whose saved games cannot be listed only when a retry is due', async () => {
    const source = originalProfile();
    source.control.reply = (type) => (type === 'list' ? 'reject' : undefined);
    await withOriginalProfile(source);
    const db = memoryDb();
    const { sync } = await openWithBridge(db);
    const imports = () => count(source, 'list', '');
    expect(imports()).toBe(1);
    await settle(4_000);
    expect(imports()).toBe(1);
    await settle(20 * MINUTE);
    expect(imports()).toBe(ATTEMPTS);
    expect(profile(db).records[5]).toMatchObject({ time: 15 });

    const idle = allOperations(source, db);
    await settle(60 * MINUTE);
    expect(allOperations(source, db)).toBe(idle);

    save('sudoku_records', { ...load('sudoku_records'), 7: classic(60, 'a') });
    await settle(1_200);
    expect(imports()).toBe(ATTEMPTS + 1);
    expect(profile(db).records[7]).toMatchObject({ time: 60 });
    save('sudoku_records', { ...load('sudoku_records'), 8: classic(70, 'b') });
    await settle(9 * MINUTE);
    expect(imports()).toBe(ATTEMPTS + 1); // Less than 10 minutes later: synced without another retry.
    expect(profile(db).records[8]).toMatchObject({ time: 70 });
    await settle(MINUTE);
    expect(imports()).toBe(ATTEMPTS + 2); // The retry that was due follows without another change.
    const idleAgain = allOperations(source, db);
    await settle(60 * MINUTE);
    expect(allOperations(source, db)).toBe(idleAgain);

    source.control.reply = () => undefined;
    window.dispatchEvent(new Event('online'));
    await settle(200);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    expect(db.data.has(`${PROFILE}/game_saves/sudoku_save_5`)).toBe(true);
  });

  it('A9 uploads a record made shortly after the last retry, once 10 minutes have passed', async () => {
    const db = memoryDb();
    db.control.reply = (type) => (type === 'commit' ? 'reject' : undefined);
    await openWithBridge(db);
    await settle(13 * MINUTE); // The last scheduled retry ran a few seconds ago.
    db.control.reply = () => undefined;
    save('sudoku_records', { 7: classic(60, 'late') });
    await settle(9 * MINUTE);
    expect(profile(db)).toBeUndefined();
    await settle(MINUTE);
    expect(profile(db).records[7]).toMatchObject({ time: 60, replayId: 'classic_7_60_3' });
  });

  it('A9 retries while the original sign-in is unknown, then announces the imported records', async () => {
    const source = originalProfile();
    await withOriginalProfile(source);
    fixture.legacyAuthAnswers = false;
    const db = memoryDb();
    const { sync } = await openWithBridge(db);
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    const shown: unknown[] = [];
    window.addEventListener('sudoku:profile-hydrated', () => shown.push(load('sudoku_records')[5]?.time));
    fixture.legacyAuthAnswers = true;
    await settle(5_000);
    expect(shown).toEqual([15]);
    await settle(200);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    expect(profile(db).records[5]).toMatchObject({ time: 15 });
    expect(source.operations.find((op) => op.type === 'list')?.source).toBe('server');
  });

  it('A9 does not wait for an original profile when there is no original sign-in', async () => {
    await withOriginalProfile(null);
    const db = memoryDb();
    const { sync } = await openWithBridge(db);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    const idle = allOperations(db);
    await settle(60 * MINUTE);
    expect(allOperations(db)).toBe(idle);
  });

  it.each(['sudoku_duo_puzzle_records_v1', 'sudoku_records', 'sudoku_save_5'])(
    'A9 keeps the import pending, without looping, when %s does not fit on the device',
    async (key) => {
      const source = originalProfile();
      await withOriginalProfile(source);
      const db = memoryDb();
      fillStorage(key);
      const { sync } = await openWithBridge(db);
      await settle(20 * MINUTE);
      expect(count(source, 'get', '')).toBe(ATTEMPTS);
      expect(sync.getCloudSyncStatus().state).toBe('pending');
      const { readEditionMigration } = await import('../src/platform/editionMigration');
      expect(readEditionMigration()?.cloudImported).toBe(false);
      const idle = allOperations(source, db);
      await settle(60 * MINUTE);
      expect(allOperations(source, db)).toBe(idle);
    },
  );

  it('A9 retries an incomplete history backup only when a retry is due', async () => {
    const summary = `${PROFILE}/legacy_history/summary`;
    const db = memoryDb({
      [PROFILE]: { records: { 1: classic(10, 'cloud') }, journey: { pwaBaselineProfile: { wins: 2 } } },
      [summary]: { chunks: 2 },
      [`${PROFILE}/legacy_history/part_00000`]: { payload: '{' },
    });
    const { sync } = await openWithBridge(db);
    const loads = () => count(db, 'get', summary);
    for (let i = 0; i < 10; i++) {
      save('sudoku_save_7', { seconds: i });
      await settle(3_000);
    }
    expect(loads()).toBe(2); // At the start and 5 seconds later.
    await settle(20 * MINUTE);
    expect(loads()).toBe(ATTEMPTS);
    expect(count(db, 'commit', '')).toBe(0);
    const idle = allOperations(db);
    await settle(60 * MINUTE);
    expect(allOperations(db)).toBe(idle);

    db.data.delete(summary);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(sync.getCloudSyncStatus().state).toBe('synced');
  });

  it('A9 repeats a refused history backup at most every 10 minutes while the player keeps playing', async () => {
    await withOriginalProfile(null);
    const db = memoryDb();
    const backup = `${PROFILE}/legacy_history/`;
    db.control.reply = (type, path) => (type === 'set' && path.startsWith(backup) ? 'reject' : undefined);
    await openWithBridge(db);
    const play = async (rounds: number) => {
      for (let i = 0; i < rounds; i++) {
        save('sudoku_save_7', { seconds: i });
        await settle(3_000);
      }
    };
    await play(20);
    expect(count(db, 'set', backup)).toBe(1);
    db.control.reply = () => undefined;
    await play(200);
    expect(db.data.has(`${backup}summary`)).toBe(true);
  });

  it.each([
    ['one replay', 'classic_1_40_3'],
    ['every replay', ''],
  ])('A9 keeps syncing a running game while %s is refused', async (_name, refused) => {
    const db = memoryDb();
    save('sudoku_records', { 1: classic(40, 'a'), 2: classic(41, 'b'), 3: classic(42, 'c') });
    db.control.reply = (type, path) => (type === 'set' && path.startsWith(REPLAYS + refused) ? 'reject' : undefined);
    const { sync } = await openWithBridge(db);
    const attempts = () => count(db, 'set', `${REPLAYS}classic_1_40_3`);
    const play = async (seconds: number) => {
      for (let i = 0; i < seconds / 3; i++) {
        save('sudoku_save_7', { seconds: i });
        await settle(3_000);
      }
    };
    await play(30);
    expect(attempts()).toBe(2);
    expect(toast()).toBeNull(); // Ordinary rounds are not failures.
    save('sudoku_duo_profile_v2_pwa', { wins: 5 });
    await settle(1_200);
    expect(profile(db).journey).toMatchObject({ duoProfile: { wins: 5 } });

    await play(12 * 60);
    expect(attempts()).toBe(ATTEMPTS - 1);
    expect(toast()).toBe(FAILED_MESSAGE);
    await play(20 * 60);
    expect(attempts()).toBeLessThanOrEqual(ATTEMPTS + 2); // Then at most once every 10 minutes.
    expect(sync.getCloudSyncStatus().state).toBe('pending');

    const before = attempts();
    save('sudoku_records', { ...load('sudoku_records'), 1: classic(40, 'other moves') });
    await settle(1_200);
    expect(attempts()).toBe(before + 1); // New content is a new replay.
  });

  it('A3 does not sync again because replays were restored to the device', async () => {
    const db = memoryDb();
    save('sudoku_records', Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, classic(40, `c${i}`)])));
    await openAndSync(db);
    localStorage.clear();
    db.operations.length = 0;
    await openWithBridge(db);
    await settle(MINUTE);
    expect(load('sudoku_records')[12].replayHistory).toHaveLength(2);
    expect(count(db, 'commit', '')).toBe(1);
  });

  it('loads the sync code without the client that asks for it', async () => {
    vi.resetModules();
    vi.doMock('../src/firebase/client', () => {
      throw new Error('Circular import');
    });
    await expect(import('../src/firebase/replaySync')).resolves.toHaveProperty('syncReplayProfile');
    vi.doUnmock('../src/firebase/client');
  });

  describe('when the sync code cannot be downloaded', () => {
    /** The first download fails; what it asked for and how often is left to download-first.spec.ts. */
    async function openWithFailedDownload(db: MemoryDb) {
      const downloads = vi.fn<(files: string[]) => Promise<void>>().mockRejectedValueOnce(new Error('offline'));
      downloads.mockResolvedValue(undefined);
      vi.doMock('../src/firebase/downloadFirst', () => ({ downloadFirst: downloads }));
      const app = await openApp(db, false);
      await app.client.hydratePlayerProfileFromCloud();
      await settle();
      expect(downloads).toHaveBeenCalledTimes(1);
      expect(app.sync.getCloudSyncStatus().state).toBe('pending');
      expect(count(db, 'commit', '')).toBe(0);
      return { ...app, downloads };
    }

    it('A9 downloads it again on the next retry and syncs, with one copy of the sync state', async () => {
      const db = memoryDb({ [PROFILE]: { records: { 1: scoreOnly(10) } } });
      save('sudoku_records', { 7: classic(90, 'a') });
      const { client, sync, downloads } = await openWithFailedDownload(db);
      expect(load('sudoku_records')[1]).toMatchObject({ time: 10 });
      await settle(5_000);
      await vi.dynamicImportSettled();
      await settle();
      expect(downloads).toHaveBeenCalledTimes(2);
      expect(sync.getCloudSyncStatus().state).toBe('synced');
      expect(profile(db).records[7]).toMatchObject({ time: 90 });
      localStorage.removeItem('sudoku_replay_sync_v1');
      expect(await client.syncPlayerProgressToCloud()).toBe(true);
      expect(count(db, 'set')).toBe(1); // The same module still knows what it uploaded.
    });

    it('A6 can still delete the account', async () => {
      const db = memoryDb({ [`${REPLAYS}classic_1_10_3`]: { ownerUid: 'owner' } });
      const { client } = await openWithFailedDownload(db);
      await client.deletePlayerData();
      expect(db.data.size).toBe(0);
    });
  });
});

describe('failed PWA sync', () => {
  it('A9 tells the player once when writes are refused, retries, then recovers', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(90, 'a') });
    db.control.reply = (type) => (type === 'commit' ? 'reject' : undefined);
    const { sync } = await openApp(db).then(async (app) => {
      await app.client.hydratePlayerProfileFromCloud();
      await settle();
      return app;
    });
    expect(sync.getCloudSyncStatus()).toEqual({ state: 'pending', lastSuccessAt: null });
    await settle(5_000);
    expect(toast()).toBeNull();
    await settle(30_000);
    expect(toast()).toBe(FAILED_MESSAGE);
    await settle(7_900);
    expect(document.getElementById('feedback-toast')!.classList).toContain('show');
    await settle(200);
    expect(document.getElementById('feedback-toast')!.classList).not.toContain('show');
    document.getElementById('feedback-toast')!.textContent = 'dismissed';
    await settle(110_000);
    expect(toast()).toBe('dismissed');

    db.control.reply = () => undefined;
    await settle(600_000);
    expect(sync.getCloudSyncStatus()).toEqual({ state: 'synced', lastSuccessAt: expect.any(Number) });
    expect(profile(db).records[7]).toMatchObject({ time: 90 });
  });

  it('A9 stops uploading after five replays never answer, still saves other data and shows the notice', async () => {
    const db = memoryDb();
    save('sudoku_records', Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, classic(40, `c${i}`)])));
    save('sudoku_duo_profile_v2_pwa', { wins: 6 });
    db.control.reply = (type, path) => (type === 'set' && path.startsWith(REPLAYS) ? 'never' : undefined);
    const { client, sync } = await openApp(db);
    await client.hydratePlayerProfileFromCloud();
    await settle(15_000);
    expect(count(db, 'set')).toBe(5);
    expect(profile(db).journey).toMatchObject({ duoProfile: { wins: 6 } });
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    await settle(120_000);
    expect(toast()).toBe(FAILED_MESSAGE);
    const written = db.operations.filter((op) => op.type === 'set' && op.path.startsWith(REPLAYS)).map((op) => op.path);
    expect(new Set(written).size).toBe(written.length); // A pending replay is never queued twice.
  });

  it('A9 accepts writes that finish after their timeout and syncs again by itself', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(90, 'a') });
    let releaseReplay = () => {};
    const replayGate = new Promise<void>((resolve) => (releaseReplay = resolve));
    db.control.reply = (type, path) => (type === 'set' && path.startsWith(REPLAYS) ? replayGate : undefined);
    const { client, sync } = await openApp(db);
    await client.hydratePlayerProfileFromCloud();
    await settle(16_000);
    expect(profile(db).records).toEqual({});
    releaseReplay();
    await settle();
    expect(profile(db).records[7]).toMatchObject({ time: 90, replayId: 'classic_7_90_3' });
    expect(count(db, 'set')).toBe(1);
    expect(sync.getCloudSyncStatus().state).toBe('synced');

    let releaseProfile = () => {};
    const profileGate = new Promise<void>((resolve) => (releaseProfile = resolve));
    db.control.reply = (type) => (type === 'commit' ? profileGate : undefined);
    save('sudoku_duo_profile_v2_pwa', { wins: 1 });
    const round = client.syncPlayerProgressToCloud();
    await settle(20_000);
    expect(await round).toBe(false);
    const commits = count(db, 'commit', PROFILE);
    await settle(40_000);
    expect(count(db, 'commit', PROFILE)).toBe(commits); // The first transaction is still open.
    releaseProfile();
    await settle();
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    expect(profile(db).journey).toMatchObject({ duoProfile: { wins: 1 } });
  });

  it.each(['reject', 'never'] as const)('A9 retries a profile load that fails (%s) before writing', async (reply) => {
    const db = memoryDb({ [PROFILE]: { records: { 1: scoreOnly(10) } } });
    save('sudoku_records', { 7: classic(90, 'a') });
    db.control.reply = (type, path) => (type === 'get' && path === PROFILE ? reply : undefined);
    const { client, sync } = await openApp(db);
    void client.hydratePlayerProfileFromCloud();
    await settle(150_000);
    expect(toast()).toBe(FAILED_MESSAGE);
    expect(count(db, 'commit', PROFILE) + count(db, 'set')).toBe(0);
    db.control.reply = () => undefined;
    await settle(600_000);
    expect(profile(db).records).toMatchObject({ 1: { time: 10 }, 7: { time: 90 } });
    expect(sync.getCloudSyncStatus().state).toBe('synced');
  });

  it('A9 retries a failed Firebase start on reconnect and then loads and syncs', async () => {
    const db = memoryDb();
    save('sudoku_records', { 7: classic(90, 'a') });
    fixture.runtime.mockRejectedValue(new Error('offline'));
    (window as unknown as { SUDOKU_FIREBASE_CONFIG: object }).SUDOKU_FIREBASE_CONFIG = {};
    const { client, sync } = await openApp(null);
    client.startCloudSyncRecovery();
    await settle(35_000);
    expect(toast()).toBe(FAILED_MESSAGE);
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    fixture.runtime.mockResolvedValue({ apps: [{}], firestore: () => db.db });
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    expect(profile(db).records[7]).toMatchObject({ time: 90 });
  });

  it('A9 keeps syncing current records while the original profile cannot be read', async () => {
    let offline = true;
    fixture.legacyDb = {
      collection: () => ({
        doc: () => ({
          get: async () => {
            if (offline) throw new Error('offline');
            return { exists: true, data: () => ({ records: { 5: classic(15, 'original') } }) };
          },
          collection: () => ({ get: async () => ({ docs: [] }) }),
        }),
      }),
    };
    localStorage.setItem('sudoku_player_id', 'p_old');
    save('sudoku_records', { 7: classic(90, 'a') });
    const { prepareEditionMigration } = await import('../src/platform/editionMigration');
    prepareEditionMigration();
    const db = memoryDb();
    const { sync } = await openAndSync(db);
    expect(profile(db).records[7]).toMatchObject({ time: 90 });
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    offline = false;
    await settle(120_000);
    expect(profile(db).records[5]).toMatchObject({ time: 15, replayId: 'classic_5_15_3' });
    expect(sync.getCloudSyncStatus().state).toBe('synced');
  });

  it('A9 does not count the end-to-end test mode as a failure', async () => {
    const db = memoryDb();
    localStorage.setItem('sudoku_e2e_mode', '1');
    db.control.reply = () => 'reject';
    const { client, sync } = await openApp(db);
    client.startCloudSyncRecovery();
    await client.hydratePlayerProfileFromCloud();
    await settle(200_000);
    expect(await client.syncPlayerProgressToCloud()).toBe(false);
    expect(sync.getCloudSyncStatus().state).toBe('idle');
    expect(toast()).toBeNull();
  });

  it('A9 shows the current state and last success in settings', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const db = memoryDb();
    db.control.reply = (type) => (type === 'commit' ? 'reject' : undefined);
    const { client } = await openAndSync(db);
    const { CloudSyncRow } = await import('../src/react/settings/CloudSyncRow');
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(CloudSyncRow)));
    expect(host.textContent).toContain('尚未同步，會自動重試');
    expect(host.textContent).toContain('紀錄還在這台裝置，同步完成前請不要清除瀏覽器資料');
    expect(host.textContent).not.toContain('上次成功');
    db.control.reply = () => undefined;
    await act(async () => void (await client.syncPlayerProgressToCloud()));
    expect(host.textContent).toContain('已同步');
    expect(host.textContent).toContain('上次成功');
    expect(host.textContent).not.toContain('紀錄還在這台裝置');
    await act(async () => root.unmount());
  });

  it('A9 has the sync messages in all four languages', async () => {
    const { zhTW } = await import('../src/i18n/locale/zh-TW');
    const others = await Promise.all([
      import('../src/i18n/locale/en').then((m) => m.en),
      import('../src/i18n/locale/ja').then((m) => m.ja),
      import('../src/i18n/locale/de').then((m) => m.de),
    ]);
    for (const locale of others) {
      expect(Object.keys(locale.cloudSync!)).toEqual(Object.keys(zhTW.cloudSync));
      expect(locale.cloudSync!.failed).not.toBe(zhTW.cloudSync.failed);
    }
  });
});

describe('profile writes that succeed after their timeout', () => {
  const after = (seconds: number) => new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000));
  /** Every read and write of the profile takes this long; everything else answers at once. */
  function slowProfile(db: MemoryDb, commitSeconds: number, readSeconds = 0): void {
    db.control.reply = (type, path) => {
      if (path !== PROFILE) return undefined;
      return type === 'commit' ? after(commitSeconds) : type === 'get' && readSeconds ? after(readSeconds) : undefined;
    };
  }
  const profileWrites = (db: MemoryDb) => count(db, 'commit', PROFILE);
  const LOCAL_TABLES = [
    ['classic', 'sudoku_records'],
    ['speed', 'sudoku_speed_records'],
    ['practice', 'sudoku_practice_records'],
    ['duo', 'sudoku_duo_puzzle_records_v1_pwa'],
  ] as const;
  /** The records on this device whose score or replay the cloud lacks, such as 'classic 7'. */
  function notInCloud(db: MemoryDb): string[] {
    const cloud = Object.fromEntries(cloudTables(profile(db) ?? {}));
    return LOCAL_TABLES.flatMap(([kind, key]) =>
      Object.entries(load(key)).flatMap(([levelId, { replayHistory, ...score }]) => {
        const stored = cloud[kind][levelId];
        const id = `${kind}_${levelId}_${score.time}_${kind === 'speed' ? score.submissions : score.stars}`;
        const complete =
          stored?.time === score.time &&
          stored.stars === score.stars &&
          stored.submissions === score.submissions &&
          (!replayHistory.length ||
            (stored.replayId === id && db.data.get(REPLAYS + id)?.payload === JSON.stringify(replayHistory)));
        return complete ? [] : [`${kind} ${levelId}`];
      }),
    );
  }
  async function expectIdle(...dbs: MemoryDb[]): Promise<void> {
    const operations = () => dbs.reduce((sum, db) => sum + db.operations.length, 0);
    const before = operations();
    await settle(60 * MINUTE);
    expect(operations()).toBe(before);
  }
  /** bootstrap.ts loads the profile again on every reconnect. */
  async function openLikeBootstrap(db: MemoryDb) {
    const app = await openApp(db);
    window.addEventListener('online', () => {
      if (app.gs.firebaseReady) void app.client.hydratePlayerProfileFromCloud();
    });
    app.client.startCloudSyncRecovery();
    const opened = app.client.hydratePlayerProfileFromCloud().then(() => app.client.installPlayerCloudSyncBridge());
    await settle();
    return { ...app, opened };
  }
  const addRecord = (level: number, time = 60) =>
    save('sudoku_records', { ...load('sudoku_records'), [level]: classic(time, `level-${level}-${time}`) });
  /** Without a replay nothing marks the record as waiting, so only comparing the content can find it. */
  const addScore = (level: number, time = 60) =>
    save('sudoku_records', { ...load('sudoku_records'), [level]: scoreOnly(time) });
  const returnToApp = () => document.dispatchEvent(new Event('visibilitychange'));

  function fillEveryField(): void {
    save('sudoku_records', { 1: classic(80, 'c') });
    save('sudoku_speed_records', { 3: { time: 30, submissions: 2, replayHistory: replay('speed') } });
    save('sudoku_practice_records', { 701: { ...classic(20, 'practice'), techKey: 'hidden_single' } });
    save('sudoku_duo_puzzle_records_v1_pwa', { '-5': classic(70, 'duo', 2) });
    save('sudoku_wild_profile', {
      iqLevel: 4,
      totalExp: 300,
      puzzlesCompleted: 6,
      totalEncounters: 9,
      cooldowns: { x: 2 },
      bestiary: {
        x: { discovered: '2026-05-01', encounters: 3, kills: 2, escapes: 1, bestTime: 44, modesCleared: ['knight'] },
      },
      fragments: { b: 2, a: 1 },
      studiedSkills: ['naked_single'],
      currentSession: { seed: 3 },
    });
    save('sudoku_duo_records_pwa', { wins: { Mia: 4 }, streak: 2, streakHolder: 'Mia' });
    const duo = { wins: 4, losses: 2, currentStreak: 1, bestStreak: 3, playCount: { t: 6 }, legacyPlayCount: { u: 2 } };
    save('sudoku_duo_profile_v2_pwa', { ...duo, rivals: { Mia: { wins: 4, losses: 2 } } });
    save('sudoku_duo_profile_v2', { wins: 7, losses: 1, rivals: { Bo: { wins: 7, losses: 1 } } });
    save('sudoku_music_collection_v1_pwa', { favorites: ['nine-lights'], selected: {}, updatedAt: 10 });
    save('sudoku_achievements', { b: { date: '2026-02-01' }, a: { date: '2026-01-01' } });
    save('sudoku_teach_read', { lesson: true });
    save('sudoku_practice_done', { task: true });
    save('sudoku_techniques_used', ['y', 'x']);
    localStorage.setItem('sudoku_theme', 'dark');
    localStorage.setItem('sudoku_last_level', '12');
    localStorage.setItem('sudoku_speedrun', 'false');
    localStorage.setItem('sudoku_skill_mode', 'true');
  }

  it.each([
    ['B1', 'a 25 second write', 25, 0, () => {}],
    ['B1', 'an 11 second read and an 11 second write', 11, 11, () => {}],
    ['B4g', 'a 25 second write of a profile with every field', 25, 0, fillEveryField],
  ])('%s settles %s without writing it again', async (_id, _name, commitSeconds, readSeconds, prepare) => {
    prepare();
    const db = memoryDb();
    const { sync } = await openWithBridge(db);
    slowProfile(db, commitSeconds, readSeconds);
    db.operations.length = 0;
    addRecord(7);
    await settle(60 * MINUTE);
    expect(profileWrites(db)).toBeLessThanOrEqual(2);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    expect(notInCloud(db)).toEqual([]);
    await expectIdle(db);
  });

  it.each([
    [25, 0],
    [11, 11],
  ])('B2 also uploads a record made during a slow write (%d s, read %d s)', async (commitSeconds, readSeconds) => {
    const db = memoryDb();
    const { sync } = await openWithBridge(db);
    slowProfile(db, commitSeconds, readSeconds);
    addRecord(7);
    await settle(18_000);
    addScore(8);
    await settle(5 * MINUTE);
    expect(profile(db).records).toMatchObject({ 7: { time: 60 }, 8: { time: 60 } });
    expect(notInCloud(db)).toEqual([]);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    await expectIdle(db);
  });

  it('B3 stays pending on the same retry schedule while a replay is refused', async () => {
    const db = memoryDb();
    const { sync } = await openWithBridge(db);
    slowProfile(db, 25);
    const slow = db.control.reply;
    const refused = `${REPLAYS}classic_7_60_3`;
    db.control.reply = (type, path) => (type === 'set' && path === refused ? 'reject' : slow(type, path));
    save('sudoku_duo_profile_v2_pwa', { wins: 5 });
    addRecord(7);
    await settle(1_200 + 25_000 - 1);
    expect(count(db, 'set', refused)).toBe(1);
    await settle(1); // The write lands; the 5 second retry is due at the same moment.
    expect(profile(db).journey).toMatchObject({ duoProfile: { wins: 5 } });
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    expect(count(db, 'set', refused)).toBe(2);
    await settle(25_000); // That retry's write lands. The next one is due 30 seconds after its timeout.
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    expect(count(db, 'set', refused)).toBe(2);
    await settle(24_999);
    expect(count(db, 'set', refused)).toBe(2);
    await settle(1);
    expect(count(db, 'set', refused)).toBe(3);
    await settle(20 * MINUTE);
    expect(count(db, 'set', refused)).toBe(5);
    expect(profileWrites(db)).toBeLessThanOrEqual(6);
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    expect(notInCloud(db)).toEqual(['classic 7']);
    await expectIdle(db);
  });

  it('B4 ignores a write that lands while the account is being deleted', async () => {
    const db = memoryDb();
    const { client, sync } = await openWithBridge(db);
    slowProfile(db, 25);
    addRecord(7);
    await settle(22_000);
    const slow = db.control.reply;
    db.control.reply = (type, path) => (type === 'list' ? after(60 * 10) : slow(type, path));
    const deletion = client.deletePlayerData().catch(() => 'failed');
    const writes = profileWrites(db);
    await settle(9_000);
    expect(profile(db).records[7]).toMatchObject({ time: 60 });
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    db.control.reply = () => undefined;
    fixture.deleteAuth.mockRejectedValueOnce(new Error('offline'));
    await settle(29_000);
    expect(await deletion).toBe('failed');
    expect(profileWrites(db)).toBe(writes + 1); // Only the upload after the deletion failed.
    expect(notInCloud(db)).toEqual([]);
    await expectIdle(db);
  });

  const original = () => memoryDb({ 'player_profiles/p_old': { records: { 5: scoreOnly(15) }, journey: {} } });

  it('B4b writes records that an import or a load added during a slow write', async () => {
    const source = original();
    await withOriginalProfile(source);
    let reads = 0;
    source.control.reply = (type) => (type === 'get' ? (reads++ ? after(3) : 'reject') : undefined);
    const db = memoryDb();
    addRecord(7);
    slowProfile(db, 25);
    const { sync } = await openWithBridge(db);
    await settle(60 * MINUTE);
    expect(profile(db).records).toMatchObject({ 5: { time: 15 }, 7: { time: 60 } });
    expect(notInCloud(db)).toEqual([]);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    expect(profileWrites(db)).toBeLessThanOrEqual(4);
    await expectIdle(source, db);
  });

  it('B4b covers the first load that finishes after a retry started a slow write', async () => {
    const db = memoryDb({ [PROFILE]: { records: { 5: scoreOnly(15) } } });
    addRecord(7);
    const { sync } = await openLikeBootstrap(db);
    slowProfile(db, 25);
    addRecord(8);
    await settle(3_000);
    db.write(PROFILE, { records: { 9: scoreOnly(9) } }, { merge: true });
    window.dispatchEvent(new Event('online')); // Loads level 9 while the write is open.
    await settle(60 * MINUTE);
    expect(profile(db).records).toMatchObject({ 5: { time: 15 }, 7: {}, 8: {}, 9: { time: 9 } });
    expect(notInCloud(db)).toEqual([]);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    await expectIdle(db);
  });

  it('B4c saves a new record whose replay was stored late during a slow write', async () => {
    const db = memoryDb();
    addRecord(1);
    slowProfile(db, 0);
    db.control.reply = (type, path) => (type === 'set' && path.includes('classic_1_') ? 'reject' : undefined);
    const { sync } = await openWithBridge(db);
    await settle(30 * MINUTE);
    slowProfile(db, 25);
    const slow = db.control.reply;
    db.control.reply = (type, path) => {
      if (type === 'set' && path.includes('classic_1_')) return 'reject';
      return type === 'set' && path.includes('classic_8_') ? after(20) : slow(type, path);
    };
    db.operations.length = 0;
    addRecord(8);
    await settle(3 * MINUTE);
    expect(profile(db).records[8]).toMatchObject({ time: 60, replayId: 'classic_8_60_3' });
    expect(count(db, 'set', `${REPLAYS}classic_8_`)).toBe(1);
    expect(profileWrites(db)).toBeLessThanOrEqual(3);
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    expect(notInCloud(db)).toEqual(['classic 1']);
    await settle(20 * MINUTE);
    await expectIdle(db);
  });

  it('B4d leaves a failed load pending when an earlier write lands', async () => {
    const db = memoryDb();
    const { sync } = await openLikeBootstrap(db);
    slowProfile(db, 40);
    const slow = db.control.reply;
    addRecord(7);
    await settle(22_000);
    db.control.reply = (type, path) => (type === 'get' && path === PROFILE ? 'reject' : slow(type, path));
    db.operations.length = 0;
    window.dispatchEvent(new Event('online'));
    await settle(100);
    await settle(19_200); // The write lands 41.2 seconds after the record was made.
    expect(profile(db).records[7]).toMatchObject({ time: 60 });
    expect(sync.getCloudSyncStatus().state).toBe('pending');
    const reads = count(db, 'get', PROFILE);
    db.control.reply = slow;
    await settle(10 * MINUTE);
    expect(count(db, 'get', PROFILE)).toBeGreaterThan(reads);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    expect(notInCloud(db)).toEqual([]);
    await expectIdle(db);
  });

  it('B4e writes what a retry imported while a slow write was open', async () => {
    const source = original();
    await withOriginalProfile(source);
    source.control.reply = () => 'reject';
    const db = memoryDb();
    slowProfile(db, 40);
    const slow = db.control.reply;
    addRecord(7);
    const { sync } = await openLikeBootstrap(db);
    await settle(22_000);
    db.control.reply = (type, path) => (type === 'get' && path === PROFILE ? 'reject' : slow(type, path));
    window.dispatchEvent(new Event('online'));
    await settle(1_000);
    db.control.reply = slow;
    source.control.reply = () => undefined;
    await settle(7_000);
    returnToApp();
    await settle(1_000);
    expect(load('sudoku_records')[5]).toMatchObject({ time: 15 });
    await settle(20 * MINUTE);
    expect(profile(db).records).toMatchObject({ 5: { time: 15 }, 7: { time: 60 } });
    expect(notInCloud(db)).toEqual([]);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    await expectIdle(source, db);
  });

  it('B4f writes a record made just before a deletion that timed out', async () => {
    const db = memoryDb();
    const { client, sync } = await openLikeBootstrap(db);
    slowProfile(db, 90);
    addRecord(7);
    await settle(5_000);
    addScore(8);
    await settle(1_000);
    const deletion = client.deletePlayerData().catch(() => 'failed');
    await settle(61_000);
    expect(await deletion).toBe('failed');
    await settle(20 * MINUTE);
    expect(profile(db).records).toMatchObject({ 7: { time: 60 }, 8: { time: 60 } });
    expect(notInCloud(db)).toEqual([]);
    expect(sync.getCloudSyncStatus().state).toBe('synced');
    await expectIdle(db);
  });

  it.each(Array.from({ length: 24 }, (_, index) => index + 1))(
    'never reports a missing record as synced, and always finishes (random order %d)',
    async (seed) => {
      let state = seed * 2654435761;
      const random = (max: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor((state / 2 ** 32) * max);
      };
      const pick = <T>(...items: T[]): T => items[random(items.length)];
      const source = original();
      await withOriginalProfile(source);
      const db = memoryDb();
      let calm = false;
      let open = 0; // Requests that have not been answered.
      const answer = (seconds: number) => {
        open++;
        return after(seconds).finally(() => open--);
      };
      source.control.reply = () => (!calm && !random(3) ? 'reject' : answer(pick(0, 3)));
      db.control.reply = (type, path) => {
        if (!calm && !random(type === 'commit' ? 10 : 6)) return 'reject';
        if (path === PROFILE && type === 'commit') return answer(pick(0, 10, 25, 40, 90));
        if (path === PROFILE && type === 'get') return answer(pick(0, 0, 11));
        return answer(path.startsWith(REPLAYS) && type === 'set' ? pick(0, 5, 20) : 0);
      };
      fixture.deleteAuth.mockRejectedValue(new Error('offline')); // Every deletion fails in the end.
      addRecord(7, 99);
      const { client, gs, sync, opened } = await openLikeBootstrap(db);
      void opened;
      let deleting = false;
      let sinceChange = 0;
      let checks = 0;
      const step = async (ms: number) => {
        await settle(ms);
        sinceChange += ms;
        if (deleting || open || sinceChange <= 1_200 || sync.getCloudSyncStatus().state !== 'synced') return;
        checks++;
        expect(notInCloud(db)).toEqual([]);
        expectReplaysMatchScores(db);
      };
      for (let i = 0; i < 40; i++) {
        const action = random(10);
        if (action < 5) {
          pick(addRecord, addScore)(pick(1, 2, 3, 4, 7, 8, 9), 90 - i); // Always a new best, as the game only stores those.
          sinceChange = 0;
        } else if (action < 7) window.dispatchEvent(new Event('online'));
        else if (action < 9) returnToApp();
        else if (gs.firebaseReady && !deleting) {
          deleting = true;
          void client.deletePlayerData().catch(() => (deleting = false));
        }
        await step(pick(300, 1_500, 5_000, 22_000, 45_000));
      }
      calm = true;
      // With the backoff used up, replays that are too slow wait for the next reconnect.
      for (let i = 0; i < 160; i++) {
        if (i % 40 === 0) window.dispatchEvent(new Event('online'));
        await step(15_000);
      }
      expect(checks).toBeGreaterThan(0);
      expect(deleting).toBe(false);
      expect(sync.getCloudSyncStatus().state).toBe('synced');
      expect(notInCloud(db)).toEqual([]);
      expect(profile(db).records[5]).toBeTruthy();
      await expectIdle(source, db);
    },
  );
});
