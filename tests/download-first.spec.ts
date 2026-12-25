// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const script = () => new Response('export {};', { headers: { 'content-type': 'text/javascript' } });
const A = 'assets/a.js';
const B = 'assets/b.js';
const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const requests = () => request.mock.calls.map(([url, init]) => [new URL(url).pathname.slice(1), init.cache]);

async function load() {
  return (await import('../src/firebase/downloadFirst')).downloadFirst;
}
beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal(
    'fetch',
    request.mockReset().mockImplementation(async () => script()),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('B5 downloads nothing for an empty list', async () => {
  await (
    await load()
  )([]);
  expect(request).not.toHaveBeenCalled();
});

it('B5 shares a download in progress and never repeats a finished one', async () => {
  const downloadFirst = await load();
  await Promise.all([downloadFirst([A, B]), downloadFirst([A, B])]);
  await downloadFirst([A]);
  expect(requests()).toEqual([
    [A, 'default'],
    [B, 'default'],
  ]);
});

it('B5 retries only the file that failed, past the HTTP cache, and names it in the error', async () => {
  const downloadFirst = await load();
  request.mockImplementation(async (url) => {
    if (url.endsWith(B)) throw new TypeError('Failed to fetch');
    return script();
  });
  await expect(downloadFirst([A, B])).rejects.toThrow(`${window.location.origin}/${B}`);
  await expect(downloadFirst([A, B])).rejects.toThrow(`${window.location.origin}/${B}`);
  request.mockImplementation(async () => script());
  await downloadFirst([A, B]);
  expect(requests()).toEqual([
    [A, 'default'],
    [B, 'default'],
    [B, 'reload'],
    [B, 'reload'],
  ]);
});

it.each([
  ['a 404', () => new Response('', { status: 404, headers: { 'content-type': 'text/javascript' } })],
  ['an HTML page', () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })],
  [
    'a body that breaks off',
    () => {
      const body = new ReadableStream({ start: (stream) => stream.error(new Error('connection lost')) });
      return new Response(body, { headers: { 'content-type': 'text/javascript' } });
    },
  ],
])('B5 treats %s as a failure', async (_name, answer) => {
  const downloadFirst = await load();
  request.mockImplementationOnce(async () => answer());
  await expect(downloadFirst([A])).rejects.toThrow(A);
  await downloadFirst([A]);
  expect(requests()[1]).toEqual([A, 'reload']);
});

it('B5 aborts a request that never answers after 60 seconds, so that a retry can succeed', async () => {
  vi.useFakeTimers();
  const downloadFirst = await load();
  request.mockImplementationOnce(
    (_url, { signal }) =>
      new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason as Error))),
  );
  const stalled = expect(downloadFirst([A])).rejects.toThrow(A);
  const signal = request.mock.calls[0][1].signal!;
  await vi.advanceTimersByTimeAsync(59_999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  await stalled;
  await downloadFirst([A]);
  expect(request).toHaveBeenCalledTimes(2);
});
