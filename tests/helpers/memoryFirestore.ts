import type { FirestoreDbLike } from '../../src/game/state';
import type {
  FirestoreCollectionRef,
  FirestoreDoc,
  FirestoreDocRef,
  FirestoreTransaction,
} from '../../src/firebase/types';

export type DocData = Record<string, unknown>;
export type DbOperation = 'get' | 'list' | 'set' | 'delete' | 'commit';
/** 'never' leaves the request pending, a promise delays it, 'reject' refuses it. */
export type DbReply = 'reject' | 'never' | Promise<void> | undefined;

const MAX_DOCUMENT_BYTES = 1_048_576;

function isMap(value: unknown): value is DocData {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertStorable(value: unknown, path: string): void {
  if (value === undefined) throw new Error(`Unsupported field value: undefined (${path})`);
  if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value)) assertStorable(item, `${path}.${key}`);
}

/** Firestore merges maps field by field, except that an empty map replaces the whole field. */
function deepMerge(target: DocData, source: DocData): DocData {
  const out = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const existing = out[key];
    out[key] = isMap(value) && Object.keys(value).length ? deepMerge(isMap(existing) ? existing : {}, value) : value;
  }
  return out;
}

function replaceField(target: DocData, source: DocData, path: string[]): DocData {
  const [key, ...rest] = path;
  if (!(key in source)) throw new Error(`Field '${path.join('.')}' is missing from the data`);
  if (!rest.length) return { ...target, [key]: source[key] };
  const existing = target[key];
  return { ...target, [key]: replaceField(isMap(existing) ? existing : {}, source[key] as DocData, rest) };
}

type SetOptions = { merge?: boolean; mergeFields?: string[] };

function applySet(existing: DocData | undefined, value: DocData, options?: SetOptions): DocData {
  assertStorable(value, 'data');
  const incoming = structuredClone(value);
  const next = options?.mergeFields
    ? options.mergeFields.reduce((doc, field) => replaceField(doc, incoming, field.split('.')), existing ?? {})
    : options?.merge
      ? deepMerge(existing ?? {}, incoming)
      : incoming;
  if (JSON.stringify(next).length > MAX_DOCUMENT_BYTES) throw new Error('Document exceeds the maximum size');
  return next;
}

export function memoryDb(initial: Record<string, DocData> = {}) {
  const data = new Map<string, DocData>(Object.entries(structuredClone(initial)));
  const versions = new Map<string, number>();
  const deleted: string[] = [];
  const operations: { type: DbOperation; path: string; source?: string }[] = [];
  const pendingWrites = new Set<Promise<unknown>>();
  let failingPath: string | null = null;
  const control = {
    reply: (_type: DbOperation, _path: string): DbReply => undefined,
    /** Runs after every stored change. */
    onChange: () => {},
    /** Reads from the server fail; reads that accept the local cache find it empty. */
    offline: false,
  };

  async function gate(type: DbOperation, path: string, source?: string): Promise<void> {
    operations.push({ type, path, ...(source ? { source } : {}) });
    if (control.offline && source === 'server') throw new Error('offline');
    const reply = control.reply(type, path);
    if (reply === 'reject' || (path === failingPath && type !== 'get')) throw new Error('offline');
    if (reply === 'never') await new Promise<never>(() => {});
    await reply;
  }
  function store(path: string, value: DocData): void {
    data.set(path, value);
    versions.set(path, (versions.get(path) ?? 0) + 1);
    control.onChange();
  }
  function track(write: Promise<void>): Promise<void> {
    pendingWrites.add(write);
    const done = () => pendingWrites.delete(write);
    write.then(done, done);
    return write;
  }

  function snapshot(path: string, ref: FirestoreDocRef): FirestoreDoc {
    const value = data.get(path);
    return {
      exists: value !== undefined,
      data: () => (value === undefined ? undefined : structuredClone(value)),
      id: path.split('/').at(-1)!,
      ref,
    };
  }
  const paths = new WeakMap<FirestoreDocRef, string>();
  function doc(path: string): FirestoreDocRef {
    const ref: FirestoreDocRef = {
      async get(options) {
        await gate('get', path, options?.source);
        return control.offline ? { exists: false, data: () => undefined, id: '', ref } : snapshot(path, ref);
      },
      set: (value, options) =>
        track(
          (async () => {
            const written = structuredClone(value);
            await gate('set', path);
            store(path, applySet(data.get(path), written, options));
          })(),
        ),
      async update(value) {
        store(path, { ...data.get(path), ...value });
      },
      delete: () =>
        track(
          (async () => {
            await gate('delete', path);
            data.delete(path);
            deleted.push(path);
            versions.set(path, (versions.get(path) ?? 0) + 1);
          })(),
        ),
      collection: (name) => collection(`${path}/${name}`),
      onSnapshot: () => () => {},
    };
    paths.set(ref, path);
    return ref;
  }
  function collection(path: string, filter?: (value: DocData) => boolean): FirestoreCollectionRef {
    const query: FirestoreCollectionRef = {
      doc: (id) => doc(`${path}/${id}`),
      async get(options) {
        await gate('list', path, options?.source);
        const docs = [...data.keys()]
          .filter(
            (key) =>
              !control.offline &&
              key.startsWith(`${path}/`) &&
              !key.slice(path.length + 1).includes('/') &&
              (!filter || filter(data.get(key)!)),
          )
          .map((key) => snapshot(key, doc(key)));
        return {
          docs,
          size: docs.length,
          exists: !!docs.length,
          data: () => undefined,
          forEach: docs.forEach.bind(docs),
        };
      },
      where: (field, _op, value) => collection(path, (item) => item[field] === value),
      orderBy: () => query,
      limit: () => query,
      onSnapshot: () => () => {},
    };
    return query;
  }

  /** Buffers writes and runs the callback again when a document it read has changed. */
  async function runTransaction<T>(callback: (tx: FirestoreTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const reads = new Map<string, number>();
      const writes: { path: string; apply: () => DocData }[] = [];
      const tx: FirestoreTransaction = {
        async get(ref) {
          const path = paths.get(ref)!;
          await gate('get', path);
          reads.set(path, versions.get(path) ?? 0);
          return snapshot(path, ref);
        },
        set(ref, value, options) {
          const path = paths.get(ref)!;
          const written = structuredClone(value);
          writes.push({ path, apply: () => applySet(data.get(path), written, options) });
          return tx;
        },
        update(ref, value) {
          const path = paths.get(ref)!;
          writes.push({ path, apply: () => ({ ...data.get(path), ...value }) });
          return tx;
        },
      };
      const result = await callback(tx);
      for (const { path } of writes) await gate('commit', path);
      if ([...reads].some(([path, version]) => (versions.get(path) ?? 0) !== version)) continue;
      for (const { path, apply } of writes) store(path, apply());
      return result;
    }
    throw new Error('Transaction conflict');
  }

  return {
    db: {
      collection: (path: string) => collection(path),
      runTransaction,
      waitForPendingWrites: async () => {
        await Promise.allSettled([...pendingWrites]);
      },
    } satisfies FirestoreDbLike,
    data,
    deleted,
    operations,
    control,
    /** Write as another device would, without going through the operation log. */
    write: (path: string, value: DocData, options?: SetOptions) =>
      store(path, applySet(data.get(path), value, options)),
    fail: (path: string | null) => {
      failingPath = path;
    },
  };
}
export type MemoryDb = ReturnType<typeof memoryDb>;
