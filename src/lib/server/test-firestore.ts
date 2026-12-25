// An in-memory Firestore for tests that run the real data layer. It keeps the
// rules of the real one that scheduler bugs hid behind: transactions run one at
// a time and start over when a document they read changed, all their reads come
// before their writes, a write can name the version it expects, select() returns
// only the fields asked for, a batch holds 500 writes at most, and a query whose
// index is missing from firestore.indexes.json is refused.
import indexFile from "../../../firestore.indexes.json";

export type Document = Record<string, unknown>;
type Stored = { data: Document; version: number };
type Operation = "set" | "merge" | "update" | "create" | "delete";
type Write = { ref: Reference; operation: Operation; data: Document; expected?: number };
type Filter = { field: string; operator: string; value: unknown };
type Order = { field: string; direction: string };
type QueryState = { filters: Filter[]; orders: Order[]; limit?: number; after?: string; fields?: string[] };
type Snapshot = {
  id: string;
  ref: Reference;
  exists: boolean;
  updateTime?: number;
  data: () => Document | undefined;
  get: (field: string) => unknown;
};
type Reference = {
  collectionName: string;
  id: string;
  path: string;
  get: () => Promise<Snapshot>;
  set: (data: Document, options?: { merge?: boolean }) => Promise<void>;
  create: (data: Document) => Promise<void>;
  update: (data: Document, precondition?: { lastUpdateTime?: number }) => Promise<void>;
  delete: () => Promise<void>;
  collection: (name: string) => ReturnType<typeof collection>;
};

const tables = new Map<string, Map<string, Stored>>();
let version = 0;
let automaticId = 0;
let lastTransaction: Promise<unknown> = Promise.resolve();

// Lets a test fail one call, or change a row in the middle of one.
export const hooks: {
  // One document read by its id, outside a transaction.
  beforeRead?: (path: string) => void;
  beforeWrite?: (path: string, data: Document) => void;
  afterQuery?: (collection: string) => void;
} = {};

function table(name: string) {
  let rows = tables.get(name);
  if (!rows) tables.set(name, (rows = new Map()));
  return rows;
}

function kindOf(value: unknown) {
  return value && typeof value === "object" ? (value as object).constructor?.name || "Object" : "";
}

function copy<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copy) as T;
  if (kindOf(value) !== "Object") return value;
  return Object.fromEntries(Object.entries(value as Document).map(([key, item]) => [key, copy(item)])) as T;
}

function same(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// FieldValue.increment, arrayUnion and the rest, applied to what is stored.
function transformed(current: unknown, transform: unknown) {
  const { operand, elements } = transform as { operand?: number; elements?: unknown[] };
  const list = Array.isArray(current) ? current : [];
  switch (kindOf(transform)) {
    case "NumericIncrementTransform":
      return Number(current || 0) + Number(operand);
    case "ArrayUnionTransform":
      return [...list, ...elements!.filter((item) => !list.some((known) => same(known, item)))];
    case "ArrayRemoveTransform":
      return list.filter((item) => !elements!.some((removed) => same(removed, item)));
    case "ServerTimestampTransform":
      return new Date().toISOString();
    default:
      throw new Error(`The test database does not know ${kindOf(transform)}.`);
  }
}

function setField(target: Document, path: string[], value: unknown, merge: boolean) {
  const field = path[path.length - 1];
  let parent = target;
  for (const part of path.slice(0, -1)) {
    if (kindOf(parent[part]) !== "Object") parent[part] = {};
    parent = parent[part] as Document;
  }
  if (value === undefined) throw new Error(`Cannot use "undefined" as a Firestore value (${path.join(".")}).`);
  if (kindOf(value) === "DeleteTransform") delete parent[field];
  else if (kindOf(value).endsWith("Transform")) parent[field] = transformed(parent[field], value);
  else if (merge && kindOf(value) === "Object" && kindOf(parent[field]) === "Object") {
    for (const [key, item] of Object.entries(value as Document)) setField(parent[field] as Document, [key], item, true);
  } else parent[field] = copy(value);
}

function failure(code: number, message: string) {
  return Object.assign(new Error(`${code} ${message}`), { code });
}

function check({ ref, operation, expected }: Write) {
  const current = table(ref.collectionName).get(ref.id);
  if (operation === "update" && !current) throw failure(5, `NOT_FOUND: ${ref.path}`);
  if (operation === "create" && current) throw failure(6, `ALREADY_EXISTS: ${ref.path}`);
  if (expected !== undefined && expected !== current?.version) {
    throw failure(9, `FAILED_PRECONDITION: ${ref.path} changed after it was read`);
  }
}

function announce(writes: Write[]) {
  for (const { ref, data } of writes) hooks.beforeWrite?.(ref.path, data);
}

// All or nothing, like a commit.
function commit(writes: Write[]) {
  writes.forEach(check);
  for (const { ref, operation, data } of writes) {
    const rows = table(ref.collectionName);
    if (operation === "delete") {
      rows.delete(ref.id);
      continue;
    }
    const next = operation === "merge" || operation === "update" ? copy(rows.get(ref.id)?.data ?? {}) : {};
    for (const [key, value] of Object.entries(data)) {
      setField(next, operation === "update" ? key.split(".") : [key], value, operation === "merge");
    }
    rows.set(ref.id, { data: next, version: ++version });
  }
}

function apply(writes: Write[]) {
  announce(writes);
  commit(writes);
}

function fieldOf(data: Document, field: string) {
  return field.split(".").reduce<unknown>((value, part) => (value as Document | undefined)?.[part], data);
}

function snapshot(ref: Reference, fields?: string[]): Snapshot {
  const row = table(ref.collectionName).get(ref.id);
  const data = copy(row?.data);
  const picked = data && fields
    ? Object.fromEntries(fields.filter((field) => field in data).map((field) => [field, data[field]]))
    : data;
  return {
    id: ref.id,
    ref,
    exists: Boolean(row),
    updateTime: row?.version,
    data: () => picked,
    get: (field: string) => (picked ? fieldOf(picked, field) : undefined),
  };
}

function reference(collectionName: string, id: string) {
  const path = `${collectionName}/${id}`;
  const ref: Reference = {
    collectionName,
    id,
    path,
    get: async () => {
      hooks.beforeRead?.(path);
      return snapshot(ref);
    },
    set: async (data, options) => apply([{ ref, operation: options?.merge ? "merge" : "set", data }]),
    create: async (data) => apply([{ ref, operation: "create", data }]),
    update: async (data, precondition) =>
      apply([{ ref, operation: "update", data, expected: precondition?.lastUpdateTime }]),
    delete: async () => apply([{ ref, operation: "delete", data: {} }]),
    collection: (name) => collection(`${path}/${name}`),
  };
  return ref;
}

const RANGES: Record<string, (order: number) => boolean> = {
  "<": (order) => order < 0,
  "<=": (order) => order <= 0,
  ">": (order) => order > 0,
  ">=": (order) => order >= 0,
};

function compare(a: unknown, b: unknown) {
  return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0;
}

function matches(id: string, data: Document, { field, operator, value }: Filter) {
  const stored = field === "__name__" ? id : fieldOf(data, field);
  if (stored === undefined) return false;
  if (operator === "==") return same(stored, value);
  if (operator === "!=") return !same(stored, value);
  if (operator === "in") return (value as unknown[]).includes(stored);
  if (operator === "array-contains") return Array.isArray(stored) && stored.includes(value);
  if (operator === "array-contains-any") {
    return Array.isArray(stored) && (value as unknown[]).some((item) => stored.includes(item));
  }
  return typeof stored === typeof value && RANGES[operator](compare(stored, value));
}

// Equality on several fields merges the automatic indexes. Equality plus a
// range or an order needs one of its own.
function lacksIndex(collectionName: string, { filters, orders }: QueryState) {
  const ranged = [...new Set(filters.filter(({ operator }) => operator in RANGES).map(({ field }) => field))];
  const equal = new Set(filters.filter(({ operator }) => !(operator in RANGES)).map(({ field }) => field));
  const sorted = (orders.length ? orders : ranged.map((field) => ({ field, direction: "asc" })))
    .filter(({ field }) => field !== "__name__" && !equal.has(field));
  if (!sorted.length || equal.size + sorted.length < 2) return false;
  return !indexFile.indexes.some(
    ({ collectionGroup, fields }) =>
      collectionGroup === collectionName &&
      fields.length === equal.size + sorted.length &&
      fields.slice(0, equal.size).every(({ fieldPath }) => equal.has(fieldPath)) &&
      sorted.every(({ field, direction }, index) => {
        const indexed = fields[equal.size + index];
        return indexed.fieldPath === field && indexed.order === (direction === "desc" ? "DESCENDING" : "ASCENDING");
      }),
  );
}

function query(collectionName: string, state: QueryState) {
  const more = (patch: Partial<QueryState>) => query(collectionName, { ...state, ...patch });
  const run = () => {
    if (lacksIndex(collectionName, state)) throw failure(9, "FAILED_PRECONDITION: The query requires an index.");
    let found = [...table(collectionName)].filter(([id, { data }]) =>
      state.filters.every((filter) => matches(id, data, filter)));
    for (const { field } of state.orders) {
      if (field !== "__name__") found = found.filter(([, { data }]) => fieldOf(data, field) !== undefined);
    }
    found.sort(([idA, a], [idB, b]) => {
      for (const { field, direction } of state.orders) {
        const order = field === "__name__" ? compare(idA, idB) : compare(fieldOf(a.data, field), fieldOf(b.data, field));
        if (order) return direction === "desc" ? -order : order;
      }
      return compare(idA, idB);
    });
    if (state.after) found = found.slice(found.findIndex(([id]) => id === state.after) + 1);
    const docs = found.slice(0, state.limit).map(([id]) => snapshot(reference(collectionName, id), state.fields));
    hooks.afterQuery?.(collectionName);
    return { docs, size: docs.length, empty: !docs.length, forEach: (each: (doc: Snapshot) => void) => docs.forEach(each) };
  };
  return {
    where: (field: unknown, operator: string, value: unknown) =>
      more({ filters: [...state.filters, { field: String(field), operator, value }] }),
    orderBy: (field: unknown, direction = "asc") =>
      more({ orders: [...state.orders, { field: String(field), direction }] }),
    limit: (limit: number) => more({ limit }),
    startAfter: (after: string | { id: string }) => more({ after: typeof after === "string" ? after : after.id }),
    select: (...fields: string[]) => more({ fields }),
    count: () => ({ get: async () => ({ data: () => ({ count: run().size }) }) }),
    get: async () => run(),
  };
}

function collection(name: string) {
  const doc = (id = `automatic-${++automaticId}`) => reference(name, id);
  return {
    ...query(name, { filters: [], orders: [] }),
    doc,
    add: async (data: Document) => {
      const ref = doc();
      await ref.set(data);
      return ref;
    },
  };
}

function writeList(limit = Infinity) {
  const writes: Write[] = [];
  const push = (write: Write) => {
    if (writes.length >= limit) throw failure(3, `INVALID_ARGUMENT: at most ${limit} writes in one batch`);
    writes.push(write);
  };
  return {
    writes,
    set: (ref: Reference, data: Document, options?: { merge?: boolean }) =>
      push({ ref, operation: options?.merge ? "merge" : "set", data }),
    create: (ref: Reference, data: Document) => push({ ref, operation: "create", data }),
    update: (ref: Reference, data: Document, precondition?: { lastUpdateTime?: number }) =>
      push({ ref, operation: "update", data, expected: precondition?.lastUpdateTime }),
    delete: (ref: Reference) => push({ ref, operation: "delete", data: {} }),
  };
}

async function runTransaction<T>(work: (transaction: unknown) => Promise<T>) {
  const previous = lastTransaction;
  const { promise, resolve: done } = Promise.withResolvers<void>();
  lastTransaction = promise;
  await previous;
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { writes, ...write } = writeList();
      const read = new Map<Reference, number | undefined>();
      const seen = (snap: Snapshot) => {
        if (writes.length) throw new Error("Firestore transactions require all reads to be executed before all writes.");
        read.set(snap.ref, snap.updateTime);
        return snap;
      };
      const result = await work({
        ...write,
        get: async (target: Reference | ReturnType<typeof query>) => {
          if ("path" in target) return seen(snapshot(target));
          const found = await target.get();
          found.docs.forEach(seen);
          return found;
        },
        getAll: async (...refs: Reference[]) => refs.map((ref) => seen(snapshot(ref))),
      });
      // Before the check: a hook that changes a document this transaction read
      // makes it start over, as in the real one.
      announce(writes);
      const unchanged = [...read].every(([ref, at]) => table(ref.collectionName).get(ref.id)?.version === at);
      if (!unchanged) continue;
      commit(writes);
      return result;
    }
    throw failure(10, "ABORTED: Too much contention on these documents.");
  } finally {
    done();
  }
}

export const firestore = {
  collection,
  doc: (path: string) => {
    const cut = path.lastIndexOf("/");
    return reference(path.slice(0, cut), path.slice(cut + 1));
  },
  batch: () => {
    const { writes, ...write } = writeList(500);
    return { ...write, commit: async () => apply(writes) };
  },
  getAll: async (...refs: (Reference | { fieldMask?: string[] })[]) => {
    const fields = refs.flatMap((item) => ("path" in item ? [] : (item.fieldMask ?? [])));
    return refs.flatMap((item) => ("path" in item ? [snapshot(item, fields.length ? fields : undefined)] : []));
  },
  runTransaction,
};

export function resetFirestore() {
  tables.clear();
  lastTransaction = Promise.resolve();
  hooks.beforeRead = undefined;
  hooks.beforeWrite = undefined;
  hooks.afterQuery = undefined;
}

// Puts a document in place without the hooks.
export function seed(collectionName: string, id: string, data: Document) {
  table(collectionName).set(id, { data: copy(data), version: ++version });
}

export function change(collectionName: string, id: string, patch: Document) {
  const row = table(collectionName).get(id);
  if (!row) throw new Error(`No document ${collectionName}/${id}.`);
  seed(collectionName, id, { ...row.data, ...patch });
}

export function remove(collectionName: string, id: string) {
  table(collectionName).delete(id);
}

export function stored<T = Document>(collectionName: string, id: string) {
  return copy(table(collectionName).get(id)?.data) as T | undefined;
}

export function rows<T = Document>(collectionName: string) {
  return [...table(collectionName).values()].map(({ data }) => copy(data) as T);
}
