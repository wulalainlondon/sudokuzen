const DOWNLOAD_TIMEOUT_MS = 60_000;

/** Files that are downloading or already downloaded, by address; null after a failure. */
const downloads = new Map<string, Promise<void> | null>();

async function download(url: string, cache: RequestCache): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, cache });
    if (!response.ok || !/javascript/.test(response.headers.get('content-type') || ''))
      throw new Error(`HTTP ${response.status}`);
    await response.arrayBuffer();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Download files before import() asks for them. A browser never requests a module again after its import failed on
 * this page, but a failed fetch can be repeated. Retries only download what is still missing. vite.config.ts fills in
 * the lists of files; they are empty in development, in tests and in the iOS app.
 */
export async function downloadFirst(files: string[]): Promise<void> {
  await Promise.all(
    files.map((file) => {
      const url = new URL(import.meta.env.BASE_URL + file, window.location.href).href;
      let pending = downloads.get(url);
      if (!pending) {
        // The HTTP cache may have kept the bad answer that made the last attempt fail.
        pending = download(url, downloads.has(url) ? 'reload' : 'default').catch((error) => {
          downloads.set(url, null);
          throw new Error(`Download failed: ${url}`, { cause: error });
        });
        downloads.set(url, pending);
      }
      return pending;
    }),
  );
}
