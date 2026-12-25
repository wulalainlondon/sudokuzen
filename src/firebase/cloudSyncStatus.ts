import { SK, readJson } from '../storage/keys';
import { getCloudSyncState, type CloudSyncState } from './cloudSync';
import type { ReplayLedger } from './replayLedger';

/** For the settings screen. Reads the stored ledger: replayLedger.ts belongs to the replaySync.ts download. */
export function getCloudSyncStatus(): { state: CloudSyncState; lastSuccessAt: number | null } {
  const ledger = readJson<ReplayLedger | null>(SK.REPLAY_SYNC, null);
  const known = !!ledger && ledger.playerId === localStorage.getItem(SK.PLAYER_ID);
  return { state: getCloudSyncState(), lastSuccessAt: (known && ledger.lastSuccessAt) || null };
}
