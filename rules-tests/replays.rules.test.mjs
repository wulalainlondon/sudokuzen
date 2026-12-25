// Run with `npm run test:rules`. Uses the local Firestore emulator and a demo project only.
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { URL } from 'node:url';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';

const PLAYER = 'p_alice';
const PROFILE = `editions/pwa/player_profiles/${PLAYER}`;
const ID = 'duo_-12_40_3';
const valid = {
  ownerUid: 'alice',
  playerId: PLAYER,
  kind: 'duo',
  levelId: '-12',
  time: 40,
  score: 3,
  payload: '[]',
  updatedAt: serverTimestamp(),
};
const replay = (db, id = ID, edition = 'pwa') => doc(db, `editions/${edition}/player_profiles/${PLAYER}/replays/${id}`);

let env;
let alice;
before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-sudokuzen-rules',
    firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8') },
  });
});
beforeEach(async () => {
  await env.clearFirestore();
  alice = env.authenticatedContext('alice').firestore();
});
after(() => env?.cleanup());

test('A7 the owner can create, rewrite, read, list and delete a replay of every kind', async () => {
  for (const kind of ['classic', 'speed', 'practice', 'duo']) {
    const ref = replay(alice, `${kind}_-12_40_3`);
    await assertSucceeds(setDoc(ref, { ...valid, kind }));
    await assertSucceeds(setDoc(ref, { ...valid, kind, payload: '[1]' }));
    await assertSucceeds(getDoc(ref));
  }
  await assertSucceeds(getDocs(collection(alice, `${PROFILE}/replays`)));
  await assertSucceeds(deleteDoc(replay(alice)));
});

test('A7 other players and signed-out visitors cannot read, list, write or delete', async () => {
  await assertSucceeds(setDoc(replay(alice), valid));
  for (const db of [env.authenticatedContext('bob').firestore(), env.unauthenticatedContext().firestore()]) {
    await assertFails(getDoc(replay(db)));
    await assertFails(getDocs(collection(db, `${PROFILE}/replays`)));
    await assertFails(setDoc(replay(db), valid));
    await assertFails(setDoc(replay(db), { ...valid, ownerUid: 'bob', playerId: 'p_bob' }));
    await assertFails(deleteDoc(replay(db)));
  }
});

test('A7 the document ID must repeat the kind, level, time and score', async () => {
  await assertFails(setDoc(replay(alice, 'duo_-12_41_3'), valid));
  for (const change of [{ kind: 'classic' }, { levelId: '12' }, { time: 41 }, { score: 2 }])
    await assertFails(setDoc(replay(alice), { ...valid, ...change }));
  await assertFails(setDoc(replay(alice, 'wild_-12_40_3'), { ...valid, kind: 'wild' }));
});

test('A7 wrong owners, wrong types and oversized payloads are refused', async () => {
  const changes = [
    { ownerUid: 'bob' },
    { playerId: 'p_bob' },
    { levelId: -12 },
    { time: '40' },
    { score: '3' },
    { payload: ['x'] },
    { payload: 'x'.repeat(900_000) },
    { updatedAt: new Date(0) },
    { updatedAt: 1 },
  ];
  for (const change of changes) await assertFails(setDoc(replay(alice), { ...valid, ...change }));
  for (const field of Object.keys(valid)) {
    const { [field]: _removed, ...rest } = valid;
    await assertFails(setDoc(replay(alice), rest));
  }
  await assertSucceeds(setDoc(replay(alice), { ...valid, payload: 'x'.repeat(899_999) }));
});

test('A7 only the eight known fields and whole-number level IDs of up to 20 digits are accepted', async () => {
  await assertFails(setDoc(replay(alice), { ...valid, extra: 1 }));
  for (const levelId of ['', '-', 'abc', '1.5', '12_1', '1'.repeat(21)])
    await assertFails(setDoc(replay(alice, `duo_${levelId}_40_3`), { ...valid, levelId }));
  // Shapes in the shipped puzzles: stage, practice, world and fingerprinted Duo levels.
  for (const levelId of ['7', '23745', '-1766600000000', '-191346585753244', `-${'9'.repeat(20)}`])
    await assertSucceeds(setDoc(replay(alice, `duo_${levelId}_40_3`), { ...valid, levelId }));
});

test('A7 only the PWA realm accepts replays', async () => {
  await assertFails(setDoc(replay(alice, ID, 'ios'), valid));
  await assertFails(setDoc(doc(alice, `player_profiles/${PLAYER}/replays/${ID}`), valid));
});

test('A7 the profile transaction can replace whole record tables', async () => {
  const ref = doc(alice, PROFILE);
  const base = { ownerUid: 'alice', playerId: PLAYER, alias: 'Alice', achievements: {} };
  await assertSucceeds(
    setDoc(ref, { ...base, records: { 7: { time: 1, stars: 1, replayHistory: [{ t: 1 }] } }, journey: { keep: 1 } }),
  );
  await assertSucceeds(
    runTransaction(alice, async (tx) => {
      await tx.get(ref);
      tx.set(
        ref,
        { ...base, records: { 8: { time: 2 } }, journey: { duoPuzzleRecords: {} } },
        { mergeFields: [...Object.keys(base), 'records', 'journey.duoPuzzleRecords'] },
      );
    }),
  );
  const stored = (await getDoc(ref)).data();
  if (JSON.stringify(stored.records) !== '{"8":{"time":2}}' || stored.journey.keep !== 1)
    throw new Error(`Unexpected profile: ${JSON.stringify(stored)}`);
});
