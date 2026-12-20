import { neon } from '@neondatabase/serverless';
import { Hono } from 'hono';
import { initialRows } from './data/initial-rows.js';

const app = new Hono();
const STATE_ID = 'main';

type StoreState = {
  products: unknown[];
  customers: unknown[];
  debts: unknown[];
  sales: unknown[];
  receipts: unknown[];
  stockReceipts?: unknown[];
};

type StateRow = { state: StoreState; revision: number | string };

let sqlClient: ReturnType<typeof neon> | undefined;
let tableReady: Promise<unknown> | undefined;
const env = (globalThis as any).process?.env || {};

function database() {
  const connectionString =
    env.DATABASE_URL || env.POSTGRES_URL || env.NEON_DATABASE_URL;

  if (!connectionString) {
    throw new Error('Missing DATABASE_URL for the shared store database.');
  }

  if (!sqlClient) sqlClient = neon(connectionString);
  return sqlClient;
}

async function ensureTable(sql: ReturnType<typeof neon>) {
  if (!tableReady) {
    tableReady = sql`CREATE TABLE IF NOT EXISTS store_app_state (
      id TEXT PRIMARY KEY,
      state JSONB NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
  }

  try {
    await tableReady;
  } catch (error) {
    tableReady = undefined;
    throw error;
  }
}

function initialState(): StoreState {
  const now = Date.now();
  return {
    products: [],
    customers: initialRows.map((row, index) => ({
      id: `c${index}`,
      name: row[0],
      ref: row[2] || '',
      cpf: '',
      phone: '',
      notes: '',
      signature: null,
    })),
    debts: initialRows.map((row, index) => ({
      id: `d${index}`,
      customerId: `c${index}`,
      description: 'Saldo inicial',
      total: Number(row[1]) * 100,
      paid: 0,
      date: now,
      due: '',
      payments: [],
      opening: true,
    })),
    sales: [],
    receipts: [],
    stockReceipts: [],
  };
}

function validState(value: unknown): value is StoreState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  return ['products', 'customers', 'debts', 'sales', 'receipts'].every(
    (key) => Array.isArray(state[key]),
  );
}

async function readCurrent(sql: ReturnType<typeof neon>) {
  const rows = (await sql`
    SELECT state, revision FROM store_app_state WHERE id = ${STATE_ID} LIMIT 1
  `) as StateRow[];
  return rows[0];
}

app.get('/', (context) => context.redirect('/index.html'));

app.get('/api/hello', async (context) => {
  try {
    const upstream = await fetch('https://api.vercel.app/products');

    if (!upstream.ok) {
      console.error('Products API returned', upstream.status);
      return context.json({ error: 'Could not fetch products.' }, 502);
    }

    return context.json(await upstream.json());
  } catch (error) {
    console.error('GET /api/hello failed:', error);
    return context.json({ error: 'Could not fetch products.' }, 502);
  }
});

app.get('/api/state', async (context) => {
  try {
    const sql = database();
    await ensureTable(sql);
    const current = await readCurrent(sql);

    if (!current) {
      return context.json({
        initialized: false,
        revision: 0,
        seed: initialState(),
      });
    }

    return context.json({
      initialized: true,
      revision: Number(current.revision),
      state: current.state,
    });
  } catch (error) {
    console.error('GET /api/state failed:', error);
    return context.json({ error: 'The shared database is unavailable.' }, 503);
  }
});

app.put('/api/state', async (context) => {
  try {
    const body = await context.req.json();
    const revision = Number(body?.revision);
    const state = body?.state;

    if (!Number.isSafeInteger(revision) || revision < 0 || !validState(state)) {
      return context.json({ error: 'Invalid store state.' }, 400);
    }

    const serialized = JSON.stringify(state);
    if (new TextEncoder().encode(serialized).byteLength > 3_800_000) {
      return context.json({ error: 'Store backup is too large to sync.' }, 413);
    }

    const sql = database();
    await ensureTable(sql);

    if (revision === 0) {
      const inserted = (await sql`
        INSERT INTO store_app_state (id, state, revision)
        VALUES (${STATE_ID}, ${serialized}::jsonb, 1)
        ON CONFLICT (id) DO NOTHING
        RETURNING state, revision
      `) as unknown as StateRow[];

      if (inserted.length) {
        return context.json({
          initialized: true,
          revision: Number(inserted[0].revision),
          state: inserted[0].state,
        });
      }
    } else {
      const updated = (await sql`
        UPDATE store_app_state
        SET state = ${serialized}::jsonb, revision = revision + 1, updated_at = now()
        WHERE id = ${STATE_ID} AND revision = ${revision}
        RETURNING state, revision
      `) as unknown as StateRow[];

      if (updated.length) {
        return context.json({
          initialized: true,
          revision: Number(updated[0].revision),
          state: updated[0].state,
        });
      }
    }

    const latest = await readCurrent(sql);
    if (!latest) {
      return context.json({ error: 'The store changed on another device.' }, 409);
    }

    return context.json(
      {
        error: 'The store changed on another device.',
        initialized: true,
        revision: Number(latest.revision),
        state: latest.state,
      },
      409,
    );
  } catch (error) {
    console.error('PUT /api/state failed:', error);
    return context.json({ error: 'Could not save the shared store.' }, 503);
  }
});


app.post('/api/stock/receive', async (context) => {
  try {
    const body = await context.req.json();
    const revision = Number(body?.revision);
    const batchId = String(body?.batchId || '').trim();
    const items = body?.items;

    if (!Number.isSafeInteger(revision) || revision < 1 ||
        batchId.length < 8 || batchId.length > 120 ||
        !Array.isArray(items) || items.length < 1 || items.length > 100) {
      return context.json({ error: 'Invalid stock entry.' }, 400);
    }

    const normalized = new Map<string, { productId: string; size: string; qty: number }>();
    for (const item of items) {
      const productId = String(item?.productId || '').trim();
      const size = String(item?.size || '').trim();
      const qty = Number(item?.qty);
      if (!productId || !size || !Number.isSafeInteger(qty) || qty < 1 || qty > 999) {
        return context.json({ error: 'Invalid product, size, or quantity.' }, 400);
      }
      const key = productId + '\\u0000' + size;
      const existing = normalized.get(key);
      normalized.set(key, { productId, size, qty: (existing?.qty || 0) + qty });
    }

    const sql = database();
    await ensureTable(sql);
    const current = await readCurrent(sql);
    if (!current || !validState(current.state)) {
      return context.json({ error: 'The shared store is not initialized.' }, 409);
    }

    const state = JSON.parse(JSON.stringify(current.state)) as StoreState & {
      stockReceipts?: Array<{ batchId?: string }>;
    };
    const history = Array.isArray(state.stockReceipts) ? state.stockReceipts : [];
    if (history.some((entry) => entry?.batchId === batchId)) {
      return context.json({
        ok: true,
        alreadyApplied: true,
        revision: Number(current.revision),
      });
    }

    if (Number(current.revision) !== revision) {
      return context.json({
        error: 'The store changed on another device. Refresh and review the entry.',
        conflict: true,
        revision: Number(current.revision),
      }, 409);
    }

    const resolved: Array<{ product: any; size: string; qty: number }> = [];
    for (const item of normalized.values()) {
      const matches = state.products.filter((product: any) => product?.id === item.productId);
      if (matches.length !== 1 || !Array.isArray(matches[0].sizes)) {
        return context.json({ error: 'A selected product could not be uniquely identified.' }, 409);
      }
      resolved.push({ product: matches[0], size: item.size, qty: item.qty });
    }

    for (const item of resolved) {
      const sizeRow = item.product.sizes.find((size: any) => size?.name === item.size);
      if (sizeRow) sizeRow.qty = Math.max(0, Number(sizeRow.qty) || 0) + item.qty;
      else item.product.sizes.push({ name: item.size, qty: item.qty });
    }

    const totalPieces = [...normalized.values()].reduce((sum, item) => sum + item.qty, 0);
    state.stockReceipts = [...history, {
      batchId,
      createdAt: Date.now(),
      totalPieces,
      items: [...normalized.values()],
    }];

    const serialized = JSON.stringify(state);
    const updated = await sql`
      UPDATE store_app_state
      SET state = ${serialized}::jsonb, revision = revision + 1, updated_at = now()
      WHERE id = ${STATE_ID} AND revision = ${revision}
      RETURNING revision
    `;
    if (!updated.length) {
      const latest = await readCurrent(sql);
      return context.json({
        error: 'The store changed on another device. No stock was added.',
        conflict: true,
        revision: latest ? Number(latest.revision) : 0,
      }, 409);
    }

    return context.json({
      ok: true,
      alreadyApplied: false,
      revision: Number((updated as any)[0].revision),
      totalPieces,
    });
  } catch (error) {
    console.error('POST /api/stock/receive failed:', error);
    return context.json({ error: 'Could not register the stock entry.' }, 503);
  }
});

app.delete('/api/state', async (context) => {
  try {
    const sql = database();
    await ensureTable(sql);
    await sql`DELETE FROM store_app_state WHERE id = ${STATE_ID}`;
    return context.json({ ok: true });
  } catch (error) {
    console.error('DELETE /api/state failed:', error);
    return context.json({ error: 'Could not reset the shared store.' }, 503);
  }
});

export default app;

