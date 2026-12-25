// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const { firebase } = vi.hoisted(() => ({
  firebase: { apps: [], firestore: vi.fn(), auth: vi.fn(), functions: vi.fn() },
}));
vi.mock('firebase/compat/app', () => ({ default: firebase }));
vi.mock('firebase/compat/auth', () => ({}));
vi.mock('firebase/compat/firestore', () => ({}));
vi.mock('firebase/compat/functions', () => ({}));
const configWindow = window as unknown as { SUDOKU_FIREBASE_CONFIG?: Record<string, string> };
beforeEach(() => {
  vi.resetModules();
  delete configWindow.SUDOKU_FIREBASE_CONFIG;
  document.head.innerHTML = '';
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('shares a failed config load, then really requests it again without reloading the page', async () => {
  const { ensureFirebaseRuntime } = await import('../src/firebase/runtime');
  const first = ensureFirebaseRuntime();
  const second = ensureFirebaseRuntime();
  const failed = Promise.allSettled([first, second]);
  expect(document.head.querySelectorAll('script')).toHaveLength(1);
  document.head.querySelector('script')!.dispatchEvent(new Event('error'));
  expect((await failed).every((result) => result.status === 'rejected')).toBe(true);
  expect(document.head.querySelectorAll('script')).toHaveLength(0);
  const retried = ensureFirebaseRuntime();
  configWindow.SUDOKU_FIREBASE_CONFIG = { projectId: 'fixture' };
  document.head.querySelector('script')!.dispatchEvent(new Event('load'));
  await Promise.resolve();
  document.head.querySelector('script')!.dispatchEvent(new Event('load'));
  expect(await retried).toBe(firebase);
  expect(await ensureFirebaseRuntime()).toBe(firebase);
});

it('releases a config request that never responds so a subsequent attempt can succeed', async () => {
  vi.useFakeTimers();
  const { ensureFirebaseRuntime } = await import('../src/firebase/runtime');
  const stalled = expect(ensureFirebaseRuntime()).rejects.toThrow('script load timed out');
  await vi.advanceTimersByTimeAsync(8000);
  await stalled;
  expect(document.head.querySelectorAll('script')).toHaveLength(0);
  configWindow.SUDOKU_FIREBASE_CONFIG = { projectId: 'fixture' };
  expect(await ensureFirebaseRuntime()).toBe(firebase);
});

it('does not retain a successful script request that provided no configuration', async () => {
  const { ensureFirebaseRuntime } = await import('../src/firebase/runtime');
  const empty = ensureFirebaseRuntime();
  document.head.querySelector('script')!.dispatchEvent(new Event('load'));
  await Promise.resolve();
  document.head.querySelector('script')!.dispatchEvent(new Event('load'));
  expect(await empty).toBeNull();
  configWindow.SUDOKU_FIREBASE_CONFIG = { projectId: 'fixture' };
  expect(await ensureFirebaseRuntime()).toBe(firebase);
});

it('downloads the SDK before importing it, reports the file that failed and recovers on the same page', async () => {
  const url = `${window.location.origin}/assets/index.esm-x.js`;
  const downloadFirst = vi.fn<(files: string[]) => Promise<void>>();
  downloadFirst.mockRejectedValueOnce(new Error(`Download failed: ${url}`)).mockResolvedValue(undefined);
  vi.doMock('../src/firebase/downloadFirst', () => ({ downloadFirst }));
  try {
    configWindow.SUDOKU_FIREBASE_CONFIG = { projectId: 'fixture' };
    const runtime = await import('../src/firebase/runtime');
    await expect(runtime.ensureFirebaseRuntime()).rejects.toThrow('Download failed');
    expect(runtime.hasFirebaseSdkLoadFailure()).toBe(true);
    expect(runtime.getFirebaseSdkFailureUrl()).toBe(url);
    expect(await runtime.ensureFirebaseRuntime()).toBe(firebase);
    expect(downloadFirst).toHaveBeenCalledTimes(2);
    expect(runtime.hasFirebaseSdkLoadFailure()).toBe(false);
    expect(runtime.getFirebaseSdkFailureUrl()).toBeNull();
  } finally {
    vi.doUnmock('../src/firebase/downloadFirst');
  }
});

it('keeps the 8 second limit on loading the SDK and reuses the download that is still running', async () => {
  vi.useFakeTimers();
  let finish = () => {};
  const download = new Promise<void>((resolve) => (finish = resolve));
  vi.doMock('../src/firebase/downloadFirst', () => ({ downloadFirst: () => download }));
  try {
    configWindow.SUDOKU_FIREBASE_CONFIG = { projectId: 'fixture' };
    const { ensureFirebaseRuntime, hasFirebaseSdkLoadFailure } = await import('../src/firebase/runtime');
    const slow = expect(ensureFirebaseRuntime()).rejects.toThrow('Firebase SDK load timed out');
    await vi.advanceTimersByTimeAsync(8000);
    await slow;
    expect(hasFirebaseSdkLoadFailure()).toBe(true);
    finish();
    expect(await ensureFirebaseRuntime()).toBe(firebase);
  } finally {
    vi.doUnmock('../src/firebase/downloadFirst');
  }
});
