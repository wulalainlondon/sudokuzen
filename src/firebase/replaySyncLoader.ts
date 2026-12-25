import { downloadFirst } from './downloadFirst';

/** replaySync.ts and what it needs beyond the startup files; vite.config.ts fills it in. */
declare const __REPLAY_SYNC_FILES__: string[];

/** replaySync.ts is downloaded on first use. After a failed download the next call tries again. */
export async function loadReplaySync(): Promise<typeof import('./replaySync')> {
  await downloadFirst(__REPLAY_SYNC_FILES__);
  return import('./replaySync');
}
