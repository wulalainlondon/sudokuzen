import { SK, readJson } from '../storage/keys';

/** Replays known to be stored in the cloud (replay ID to content fingerprint) and the last complete sync. */
export interface ReplayLedger {
  playerId: string;
  confirmed: Record<string, string>;
  lastSuccessAt?: number;
}
let _ledger: ReplayLedger | null = null;

function ledgerFor(playerId: string): ReplayLedger {
  if (_ledger?.playerId !== playerId) {
    const stored = readJson<ReplayLedger | null>(SK.REPLAY_SYNC, null);
    _ledger = stored?.playerId === playerId && stored.confirmed ? stored : { playerId, confirmed: {} };
  }
  return _ledger;
}

function saveLedger(): void {
  try {
    localStorage.setItem(SK.REPLAY_SYNC, JSON.stringify(_ledger));
  } catch {
    // The copy in memory still works; after a reload the replays are uploaded once more.
  }
}

export function isReplayConfirmed(playerId: string, id: string, print: string): boolean {
  return ledgerFor(playerId).confirmed[id] === print;
}

export function confirmReplay(playerId: string, id: string, print: string): void {
  if (isReplayConfirmed(playerId, id, print)) return;
  ledgerFor(playerId).confirmed[id] = print;
  saveLedger();
}

export function markSynced(playerId: string): void {
  ledgerFor(playerId).lastSuccessAt = Date.now();
  saveLedger();
}

export function clearReplayLedger(): void {
  _ledger = null;
  localStorage.removeItem(SK.REPLAY_SYNC);
}
