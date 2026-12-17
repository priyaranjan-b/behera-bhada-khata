// Runs every migration in supabase/migrations against a real Postgres
// (PGlite, in-process) with stand-ins for the bits of Supabase they rely on
// (auth.uid(), the anon/authenticated/service_role roles and their default
// grants, storage.buckets), then exercises the ledger functions the way the
// app calls them: create_* as the signed-in owner under RLS, confirm_* and
// friends as the service role.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addMonthsToKey, currentMonthKey, formatDateKey, formatDateTime, formatMonth } from "@/lib/dates";
import { monthsIn, paidDirectMonths } from "@/lib/domain/billing";
import { summarizeBalance } from "@/lib/domain/allocation";
import { auditActionLabel } from "@/lib/domain/audit";
import { splitEqually } from "@/lib/domain/houses";
import { MAINTENANCE_CATEGORY_LABELS } from "@/lib/domain/maintenance";
import { PAYMENT_MODE_LABELS } from "@/lib/domain/payments";
import {
  PREFERRED_CHANNEL_LABELS,
  TENANT_KIND_LABELS,
  TENANT_STATUS_DISPLAY,
  UNIT_TYPE_LABELS,
  formatFloor,
} from "@/lib/domain/tenant";
import { formatMoney } from "@/lib/money";
import { AUDIT_ACTIONS } from "@/lib/types";
import { MIGRATIONS, ORACLES, createMigratedDb, loadOracles } from "./db/pglite";

const SEED = path.resolve(__dirname, "../supabase/seed/arnapal_master_data.sql");
const TENANT_SEED = path.resolve(__dirname, "../supabase/seed/arnapal_tenants.sql");

/** The app owner (registered in app_owner). */
const OWNER_A = "00000000-0000-4000-8000-00000000000a";
/** Another signed-in account: must see and change nothing. */
const OWNER_B = "00000000-0000-4000-8000-00000000000b";

let db: PGlite;

type Role = { role: "authenticated"; sub: string } | { role: "service_role" } | { role: "anon" };

/** Runs `sql` as an app-facing role (RLS and grants apply), returning rows. */
async function as<T = Record<string, unknown>>(who: Role, sql: string, params: unknown[] = []): Promise<T[]> {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [who.role === "authenticated" ? who.sub : ""]);
  await db.exec(`set role ${who.role}`);
  try {
    return (await db.query<T>(sql, params)).rows;
  } finally {
    await db.exec("reset role");
  }
}

const owner = (sub: string): Role => ({ role: "authenticated", sub });
const service: Role = { role: "service_role" };
const anonRole: Role = { role: "anon" };

/** The SQLSTATE a statement fails with (or "ok"). */
async function errorCode(run: Promise<unknown>): Promise<string> {
  try {
    await run;
    return "ok";
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
}

interface Fixture {
  tenantA: string;
  tenantA2: string;
  periods: { id: string; period_month: string }[];
  otherTenantPeriod: string;
}

let fx: Fixture;

/** Onboards a tenant through create_tenant, as the owner. */
async function createTenant(
  sub: string,
  t: { name: string; rent: number; leaseStart: string; units: string[]; phone?: string }
): Promise<string> {
  const [row] = await as<{ id: string }>(
    owner(sub),
    `select create_tenant($1, null, $2, 'both', $3, $4, $5::text[]) as id`,
    [t.name, t.phone ?? "+919876543210", t.rent, t.leaseStart, t.units]
  );
  return row.id;
}

async function periodsOf(tenantId: string): Promise<{ period_month: string; amount_due: number }[]> {
  const { rows } = await db.query<{ period_month: string; amount_due: string }>(
    `select to_char(period_month, 'YYYY-MM-DD') as period_month, amount_due from rent_periods
     where tenant_id = $1 order by period_month`,
    [tenantId]
  );
  return rows.map((r) => ({ period_month: r.period_month, amount_due: Number(r.amount_due) }));
}

async function tenancies(unitCode: string): Promise<{ tenant_id: string; start_date: string; end_date: string | null }[]> {
  const { rows } = await db.query<{ tenant_id: string; start_date: string; end_date: string | null }>(
    `select tenant_id, to_char(start_date, 'YYYY-MM-DD') as start_date, to_char(end_date, 'YYYY-MM-DD') as end_date
     from unit_occupancy where unit_code = $1 order by start_date`,
    [unitCode]
  );
  return rows;
}

function createPayment(as_: Role, args: { tenant?: string; amount: number; allocations: unknown[] }) {
  return as(
    as_,
    `select create_payment(gen_random_uuid(), $1, $2, '2026-03-05', 'cash', null, 'sig.png',
       md5(random()::text), now() + interval '14 days', $3::jsonb)`,
    [args.tenant ?? fx.tenantA, args.amount, JSON.stringify(args.allocations)]
  );
}

/** The corrections PIN every test starts with (0039). */
const TEST_PIN = "246810";

/**
 * Confirms the next correction with the PIN (0039): leaves the one-time
 * ticket for `action` on `target` that the gated function then uses up.
 */
async function confirmPin(action: string, target: string, who: Role = owner(OWNER_A), pin = TEST_PIN) {
  const [row] = await as<{ ok: boolean; tries_left: number | null; locked_until: string | null }>(
    who,
    `select * from verify_correction_pin($1, $2, $3::uuid)`,
    [pin, action, target]
  );
  return row;
}

/**
 * As the owner but past the 0039 gate: the original update_tenant, for tests
 * of a rent changed from a past month (the public one refuses that now).
 */
async function asOwnerUnchecked<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [OWNER_A]);
  return (await db.query<T>(sql, params)).rows;
}

/** Confirms with the PIN only for the owner (others are refused before the ticket). */
async function confirmPinAs(who: Role, action: string, target: string) {
  if (who.role === "authenticated" && who.sub === OWNER_A) await confirmPin(action, target);
}

async function latestPaymentId(): Promise<string> {
  const { rows } = await db.query<{ id: string }>(`select id from payments order by created_at desc, id limit 1`);
  return rows[0].id;
}

/** The tenant's optional signature + OTP (0010): never moves money. */
function acknowledge(kind: "payment" | "adjustment", id: string) {
  return as<{ ok: boolean }>(
    service,
    `select acknowledge_${kind}($1, 'tenant.png', 'receipt.pdf', now()) as ok`,
    [id]
  );
}

async function allocated(periodId: string): Promise<number> {
  const { rows } = await db.query<{ amount_allocated: string }>(
    `select amount_allocated from rent_periods where id = $1`,
    [periodId]
  );
  return Number(rows[0].amount_allocated);
}

beforeAll(async () => {
  db = await createMigratedDb();
  // The functions 0029 dropped, frozen in its rollback script: the fixed-value
  // cases below for the paged tables, the account figures and the rate limit
  // pin what they answer, and the Drizzle parity tests pin the TS queries to
  // them. The 0029 case checks a database without them.
  await loadOracles(db);
});

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await db.exec(`
    truncate adjustment_allocations, adjustments, payment_allocations, payments, receipt_counters, rent_periods,
      tenant_units, tenant_rent_rates, tenants, units, properties, locations, rate_limits, app_owner, auth.users,
      audit_log, maintenance_files, maintenance_expense_tags, maintenance_expense_units, maintenance_expenses,
      correction_guard, correction_tickets, app_settings cascade;
    insert into correction_guard (pin_hash, pin_salt) values (correction_pin_hash('test-salt', '${TEST_PIN}'), 'test-salt');
    insert into auth.users (id, email) values ('${OWNER_A}', 'a@example.com'), ('${OWNER_B}', 'b@example.com');
    insert into app_owner (user_id) values ('${OWNER_A}');

    insert into locations (location_code, name) values ('AC', 'Arnapal Chakk Complex');
    insert into properties (property_code, location_code, name) values ('AC-T1', 'AC', 'Tower 1');
    insert into units (unit_code, property_code, floor, unit_type)
      select 'AC-T1-G0' || n, 'AC-T1', 'G', 'commercial' from generate_series(1, 6) as n;
  `);
  const tenants = [
    { id: await createTenant(OWNER_A, { name: "Asha", rent: 5000, leaseStart: "2026-01-15", units: ["AC-T1-G01"] }) },
    {
      id: await createTenant(OWNER_A, {
        name: "Bimal",
        rent: 4000,
        leaseStart: "2026-01-01",
        units: ["AC-T1-G02"],
        phone: "+919876543211",
      }),
    },
  ];
  await as(service, `select ensure_rent_periods($1::uuid[], '2026-03-01')`, [[tenants[0].id, tenants[1].id]]);
  const periods = (
    await db.query<{ id: string; period_month: string }>(
      `select id, to_char(period_month, 'YYYY-MM-DD') as period_month from rent_periods where tenant_id = $1 order by period_month`,
      [tenants[0].id]
    )
  ).rows;
  const [other] = (
    await db.query<{ id: string }>(`select id from rent_periods where tenant_id = $1 limit 1`, [tenants[1].id])
  ).rows;
  fx = { tenantA: tenants[0].id, tenantA2: tenants[1].id, periods, otherTenantPeriod: other.id };
});

describe("ensure_rent_periods", () => {
  it("creates one period per month from the lease start's month, idempotently", async () => {
    expect(fx.periods.map((p) => p.period_month)).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
    const [{ n }] = await as<{ n: number }>(service, `select ensure_rent_periods(null, '2026-04-01') as n`);
    expect(n).toBe(2); // April for both active tenants; Jan-Mar already exist
  });

  it("is not callable by the owner", async () => {
    expect(await errorCode(as(owner(OWNER_A), `select ensure_rent_periods(null, '2026-04-01')`))).toBe("42501");
  });
});

describe("create_payment", () => {
  it("records a confirmed payment and applies it to the months at once (0010)", async () => {
    await createPayment(owner(OWNER_A), {
      amount: 7500,
      allocations: [
        { rent_period_id: fx.periods[0].id, amount: 5000 },
        { rent_period_id: fx.periods[1].id, amount: 2500 },
      ],
    });
    const { rows } = await db.query<{ status: string; n: number; confirmed: boolean; acknowledged: boolean }>(
      `select p.status, (select count(*)::int from payment_allocations a where a.payment_id = p.id) as n,
              p.confirmed_at is not null as confirmed, p.acknowledged_at is not null as acknowledged
       from payments p`
    );
    expect(rows).toEqual([{ status: "confirmed", n: 2, confirmed: true, acknowledged: false }]);
    expect(await allocated(fx.periods[0].id)).toBe(5000);
    expect(await allocated(fx.periods[1].id)).toBe(2500);
  });

  it("can't fill a month twice: a second payment only fits what's left", async () => {
    const full = [{ rent_period_id: fx.periods[0].id, amount: 5000 }];
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: full });
    expect(await errorCode(createPayment(owner(OWNER_A), { amount: 5000, allocations: full }))).toBe("BBK00");
    expect(await allocated(fx.periods[0].id)).toBe(5000);
    expect((await db.query(`select 1 from payments`)).rows).toHaveLength(1);
  });

  it.each([
    ["allocations that don't add up to the amount", 6000, () => [{ rent_period_id: fx.periods[0].id, amount: 5000 }]],
    ["a month of another tenant", 4000, () => [{ rent_period_id: fx.otherTenantPeriod, amount: 4000 }]],
    ["more than is owed for a month", 6000, () => [{ rent_period_id: fx.periods[0].id, amount: 6000 }]],
    ["no allocations", 100, () => []],
    [
      "the same month twice",
      2000,
      () => [
        { rent_period_id: fx.periods[0].id, amount: 1000 },
        { rent_period_id: fx.periods[0].id, amount: 1000 },
      ],
    ],
  ])("rejects %s with BBK00 and writes nothing", async (_label, amount, allocations) => {
    expect(await errorCode(createPayment(owner(OWNER_A), { amount, allocations: allocations() }))).toBe("BBK00");
    const { rows } = await db.query(`select 1 from payments`);
    expect(rows).toHaveLength(0);
  });

  it("refuses anyone who isn't the app owner", async () => {
    const allocations = [{ rent_period_id: fx.periods[0].id, amount: 5000 }];
    expect(await errorCode(createPayment(owner(OWNER_B), { amount: 5000, allocations }))).toBe("BBK04");
  });

  it("leaves no way for the owner to write the ledger except through the functions", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    const id = await latestPaymentId();
    expect(await errorCode(as(owner(OWNER_A), `update payments set amount = 1 where id = $1`, [id]))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `select acknowledge_payment($1, 'x', 'y', now())`, [id]))).toBe("42501");
    // Direct inserts would skip every check and the balance update (0010).
    expect(
      await errorCode(
        as(
          owner(OWNER_A),
          `insert into payments (tenant_id, amount, payment_date, mode, token_hash, token_expires_at)
           values ($1, 1, '2026-03-05', 'cash', 'h', now())`,
          [fx.tenantA]
        )
      )
    ).toBe("42501");
    expect(
      await errorCode(
        as(
          owner(OWNER_A),
          `insert into payment_allocations (payment_id, rent_period_id, amount_allocated) values ($1, $2, 1)`,
          [id, fx.periods[1].id]
        )
      )
    ).toBe("42501");
  });
});

describe("payment proofs", () => {
  const PAYMENT_ID = "11111111-1111-4111-8111-111111111111";
  const folder = () => `payments/${fx.tenantA}/${PAYMENT_ID}/proofs/`;
  const proof = (overrides: Record<string, unknown> = {}) => ({
    storage_path: `${folder()}1-upi.jpg`,
    file_name: "UPI.jpg",
    content_type: "image/jpeg",
    size_bytes: 1234,
    ...overrides,
  });

  function createWithProofs(as_: Role, proofs: unknown[]) {
    return as(
      as_,
      `select create_payment($1, $2, 5000, '2026-03-05', 'upi', null, 'sig.png',
         md5(random()::text), now() + interval '14 days', $3::jsonb, $4::jsonb)`,
      [PAYMENT_ID, fx.tenantA, JSON.stringify([{ rent_period_id: fx.periods[0].id, amount: 5000 }]), JSON.stringify(proofs)]
    );
  }

  it("stores the proofs with the payment, in the same call", async () => {
    await createWithProofs(owner(OWNER_A), [proof(), proof({ storage_path: `${folder()}2-slip.pdf`, file_name: "slip.pdf", content_type: "application/pdf" })]);
    const rows = await as<{ file_name: string; content_type: string }>(
      owner(OWNER_A),
      `select file_name, content_type from payment_proofs where payment_id = $1 order by storage_path`,
      [PAYMENT_ID]
    );
    expect(rows).toEqual([
      { file_name: "UPI.jpg", content_type: "image/jpeg" },
      { file_name: "slip.pdf", content_type: "application/pdf" },
    ]);
  });

  it("still records a payment without proofs (the 10-argument call)", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    const { rows } = await db.query(`select 1 from payment_proofs`);
    expect(rows).toHaveLength(0);
    expect((await db.query(`select 1 from payments`)).rows).toHaveLength(1);
  });

  it.each([
    ["a file outside the payment's folder", () => [proof({ storage_path: `payments/${fx.tenantA}/other/proofs/x.jpg` })]],
    ["the bare folder as a path", () => [proof({ storage_path: folder() })]],
    ["more than 10 files", () => Array.from({ length: 11 }, (_, i) => proof({ storage_path: `${folder()}${i}.jpg` }))],
  ])("rejects %s with BBK00 and writes nothing", async (_label, proofs) => {
    expect(await errorCode(createWithProofs(owner(OWNER_A), proofs()))).toBe("BBK00");
    expect((await db.query(`select 1 from payments`)).rows).toHaveLength(0);
  });

  it("rolls the payment back on a file type the table doesn't accept", async () => {
    expect(await errorCode(createWithProofs(owner(OWNER_A), [proof({ content_type: "text/html" })]))).toBe("23514");
    expect((await db.query(`select 1 from payments`)).rows).toHaveLength(0);
  });

  it("is append-only and hidden from other accounts", async () => {
    await createWithProofs(owner(OWNER_A), [proof()]);
    expect(await errorCode(as(owner(OWNER_A), `update payment_proofs set file_name = 'x'`))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `delete from payment_proofs`))).toBe("42501");
    expect(await as(owner(OWNER_B), `select * from payment_proofs`)).toEqual([]);
  });
});

describe("tenant acknowledgement (0010)", () => {
  it("records the signature once and never touches the balance", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    const id = await latestPaymentId();

    expect(await acknowledge("payment", id)).toEqual([{ ok: true }]);
    expect(await allocated(fx.periods[0].id)).toBe(5000);
    const { rows } = await db.query<{ tenant_signature_path: string; pdf_path: string; acknowledged: boolean }>(
      `select tenant_signature_path, pdf_path, acknowledged_at is not null as acknowledged from payments where id = $1`,
      [id]
    );
    expect(rows).toEqual([{ tenant_signature_path: "tenant.png", pdf_path: "receipt.pdf", acknowledged: true }]);

    // A second (racing or replayed) acknowledgement changes nothing.
    expect(await acknowledge("payment", id)).toEqual([{ ok: false }]);
  });

  it("stops the owner rotating the link once acknowledged", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    const id = await latestPaymentId();
    const rotate = () =>
      as(owner(OWNER_A), `update payments set token_hash = md5(random()::text) where id = $1 returning id`, [id]);
    expect(await rotate()).toHaveLength(1);
    await acknowledge("payment", id);
    expect(await rotate()).toHaveLength(0);
  });

  it("no longer has the old confirm functions (they would apply money twice)", async () => {
    const { rows } = await db.query(`select 1 from pg_proc where proname in ('confirm_payment', 'confirm_adjustment')`);
    expect(rows).toHaveLength(0);
  });
});

describe("adjustments", () => {
  async function confirmedPayment(): Promise<string> {
    await createPayment(owner(OWNER_A), {
      amount: 5000,
      allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }],
    });
    return latestPaymentId();
  }

  async function createAdjustment(paymentId: string, delta: number, allocations: unknown[]) {
    await confirmPin("adjustment", paymentId);
    return as(
      owner(OWNER_A),
      `select create_adjustment(gen_random_uuid(), $1, $2, 'Recorded too much', 'sig.png',
         md5(random()::text), now() + interval '14 days', $3::jsonb)`,
      [paymentId, delta, JSON.stringify(allocations)]
    );
  }

  it("corrects a payment through its own months, applied at once (0010)", async () => {
    const paymentId = await confirmedPayment();
    await createAdjustment(paymentId, -1000, [{ rent_period_id: fx.periods[0].id, amount: -1000 }]);
    expect(await allocated(fx.periods[0].id)).toBe(4000);
    const [{ id, status }] = (await db.query<{ id: string; status: string }>(`select id, status from adjustments`)).rows;
    expect(status).toBe("confirmed");

    // Acknowledging it is optional and moves nothing.
    expect(await acknowledge("adjustment", id)).toEqual([{ ok: true }]);
    expect(await allocated(fx.periods[0].id)).toBe(4000);
  });

  it("counts earlier corrections when checking what can be taken back", async () => {
    const paymentId = await confirmedPayment();
    await createAdjustment(paymentId, -3000, [{ rent_period_id: fx.periods[0].id, amount: -3000 }]);
    expect(
      await errorCode(createAdjustment(paymentId, -2500, [{ rent_period_id: fx.periods[0].id, amount: -2500 }]))
    ).toBe("BBK00");
    expect(await allocated(fx.periods[0].id)).toBe(2000);
  });

  it("rejects months the payment didn't cover, and taking back more than it paid", async () => {
    const paymentId = await confirmedPayment();
    expect(
      await errorCode(createAdjustment(paymentId, 500, [{ rent_period_id: fx.periods[1].id, amount: 500 }]))
    ).toBe("BBK00");
    expect(
      await errorCode(createAdjustment(paymentId, -6000, [{ rent_period_id: fx.periods[0].id, amount: -6000 }]))
    ).toBe("BBK00");
    expect(
      await errorCode(createAdjustment(paymentId, -500, [{ rent_period_id: fx.periods[0].id, amount: -400 }]))
    ).toBe("BBK00");
  });

  it("refuses a payment that doesn't exist, and anyone but the owner", async () => {
    const paymentId = await confirmedPayment();
    expect(
      await errorCode(
        createAdjustment("00000000-0000-4000-8000-000000000099", -100, [{ rent_period_id: fx.periods[0].id, amount: -100 }])
      )
    ).toBe("BBK04");
    expect(
      await errorCode(
        as(
          owner(OWNER_B),
          `select create_adjustment(gen_random_uuid(), $1, -100, 'x', 'sig.png', 'h', now(), $2::jsonb)`,
          [paymentId, JSON.stringify([{ rent_period_id: fx.periods[0].id, amount: -100 }])]
        )
      )
    ).toBe("BBK04");
  });
});

describe("hit_rate_limit", () => {
  it("allows up to the limit per window, then refuses", async () => {
    const hit = async () =>
      (await as<{ ok: boolean }>(service, `select hit_rate_limit('otp:x', 2, 3600) as ok`))[0].ok;
    expect([await hit(), await hit(), await hit()]).toEqual([true, true, false]);
  });

  it("is invisible to the browser roles", async () => {
    expect(await errorCode(as(owner(OWNER_A), `select hit_rate_limit('k', 1, 60)`))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `select * from rate_limits`))).toBe("42501");
  });
});

describe("storage bucket", () => {
  it("is private and limited to photos and PDFs of at most 4 MB (0009)", async () => {
    const { rows } = await db.query<{ public: boolean; file_size_limit: string; allowed_mime_types: string[] }>(
      `select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'rent-register'`
    );
    expect(rows.map((r) => ({ ...r, file_size_limit: Number(r.file_size_limit) }))).toEqual([
      {
        public: false,
        file_size_limit: 4 * 1024 * 1024,
        allowed_mime_types: ["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif", "application/pdf"],
      },
    ]);
  });
});

describe("master data: locations, towers, houses", () => {
  it("loads the Excel register seed (2 sites, 7 towers, 40 houses) idempotently", async () => {
    const seed = readFileSync(SEED, "utf8").replace("OWNER@EXAMPLE.COM", "a@example.com");
    await db.exec(`truncate tenant_units, units, properties, locations, app_owner cascade`);
    await db.exec(seed);
    await db.exec(seed);
    const { rows } = await db.query<{ l: number; p: number; u: number; ac_t1: number }>(
      `select (select count(*)::int from locations) as l, (select count(*)::int from properties) as p,
              (select count(*)::int from units) as u,
              (select count(*)::int from units where property_code = 'AC-T1') as ac_t1`
    );
    expect(rows[0]).toEqual({ l: 2, p: 7, u: 40, ac_t1: 19 });
    expect((await db.query(`select user_id from app_owner`)).rows).toEqual([{ user_id: OWNER_A }]);
    // A seed run for a different email must not take over ownership.
    const other = readFileSync(SEED, "utf8").replace("OWNER@EXAMPLE.COM", "b@example.com");
    await expect(db.exec(other)).rejects.toThrow(/different account already owns/);
    const { rows: derived } = await db.query(
      `select tower_code, (select house_number from units where unit_code = 'RM-TS-02') as house
       from properties where property_code = 'RM-TW'`
    );
    expect(derived).toEqual([{ tower_code: "TW", house: "02" }]);
  });

  it.each([
    ["a lowercase code", `insert into properties (property_code, location_code, name) values ('ac-t9', 'AC', 'x')`],
    ["a tower outside its site", `insert into properties (property_code, location_code, name) values ('RM-T9', 'AC', 'x')`],
    ["a house outside its tower", `insert into units (unit_code, property_code, unit_type) values ('AC-T2-G01', 'AC-T1', 'commercial')`],
    ["a house in a tower that doesn't exist", `insert into units (unit_code, property_code, unit_type) values ('AC-T9-G01', 'AC-T9', 'commercial')`],
  ])("rejects %s", async (_label, sql) => {
    expect(await errorCode(db.query(sql))).not.toBe("ok");
  });

  it("never lets a code change, but allows renaming", async () => {
    expect(
      await errorCode(as(owner(OWNER_A), `update properties set property_code = 'AC-T9' where property_code = 'AC-T1'`))
    ).not.toBe("ok");
    expect(await errorCode(as(owner(OWNER_A), `update units set unit_code = 'AC-T1-X1' where unit_code = 'AC-T1-G06'`))).toBe(
      "BBK00"
    );
    await as(owner(OWNER_A), `update properties set name = 'Main Tower' where property_code = 'AC-T1'`);
    expect((await db.query(`select name from properties where property_code = 'AC-T1'`)).rows).toEqual([{ name: "Main Tower" }]);
  });

  it("forbids deleting houses, even for the owner", async () => {
    expect(await errorCode(as(owner(OWNER_A), `delete from units where unit_code = 'AC-T1-G06'`))).toBe("42501");
  });
});

describe("create_tenant", () => {
  it("links several houses under one combined rent", async () => {
    const id = await createTenant(OWNER_A, {
      name: "Mohan Das",
      rent: 12000,
      leaseStart: "2026-02-01",
      units: ["AC-T1-G03", "AC-T1-G04"],
    });
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-03-01')`, [[id]]);
    expect(await periodsOf(id)).toEqual([
      { period_month: "2026-02-01", amount_due: 12000 },
      { period_month: "2026-03-01", amount_due: 12000 },
    ]);
    expect((await tenancies("AC-T1-G04")).map((t) => t.tenant_id)).toEqual([id]);
  });

  it.each([
    ["an occupied house", ["AC-T1-G01"], "BBK09"],
    ["a house that doesn't exist", ["AC-T1-G09"], "BBK00"],
    ["no house", [], "BBK00"],
    ["the same house twice", ["AC-T1-G05", "AC-T1-G05"], "BBK00"],
  ])("rejects %s and writes nothing", async (_label, units, code) => {
    const before = (await db.query(`select 1 from tenants`)).rows.length;
    expect(await errorCode(createTenant(OWNER_A, { name: "X", rent: 1000, leaseStart: "2026-03-01", units }))).toBe(code);
    expect((await db.query(`select 1 from tenants`)).rows.length).toBe(before);
  });

  it("rejects a retired house", async () => {
    await db.query(`update units set is_active = false where unit_code = 'AC-T1-G06'`);
    expect(
      await errorCode(createTenant(OWNER_A, { name: "X", rent: 1000, leaseStart: "2026-03-01", units: ["AC-T1-G06"] }))
    ).toBe("BBK00");
  });

  it("keeps history append-only for the owner", async () => {
    expect(await errorCode(as(owner(OWNER_A), `update tenant_units set end_date = '2026-01-31'`))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `delete from tenant_rent_rates`))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `update tenants set name = 'x'`))).toBe("42501");
  });
});

describe("update_tenant", () => {
  async function update(args: { units?: string[] | null; unitsFrom?: string | null; rent?: number | null; rentFrom?: string | null }) {
    // A rent from a past month: the original, past the 0039 gate (its own test is below).
    const params = [fx.tenantA, args.units ?? null, args.unitsFrom ?? null, args.rent ?? null, args.rentFrom ?? null];
    if (args.rent != null) {
      return asOwnerUnchecked(
        `select private.update_tenant_unchecked($1, 'Asha', null, '+919876543210', 'both', $2::text[], $3, $4, $5, null)`,
        params
      );
    }
    return as(
      owner(OWNER_A),
      `select update_tenant($1, 'Asha', null, '+919876543210', 'both', $2::text[], $3, $4, $5, null)`,
      params
    );
  }

  it("swaps houses from a date: the dropped one ends the day before and is free from then", async () => {
    await update({ units: ["AC-T1-G05"], unitsFrom: "2026-03-01" });
    expect(await tenancies("AC-T1-G01")).toEqual([
      { tenant_id: fx.tenantA, start_date: "2026-01-15", end_date: "2026-02-28" },
    ]);
    expect(await tenancies("AC-T1-G05")).toEqual([{ tenant_id: fx.tenantA, start_date: "2026-03-01", end_date: null }]);
    // Someone else can take G01 from 1 March, not a day earlier.
    expect(
      await errorCode(createTenant(OWNER_A, { name: "Early", rent: 1, leaseStart: "2026-02-28", units: ["AC-T1-G01"] }))
    ).toBe("BBK09");
    await createTenant(OWNER_A, { name: "Next", rent: 1, leaseStart: "2026-03-01", units: ["AC-T1-G01"] });
  });

  it("refuses an occupied house, an empty house list, or a missing date", async () => {
    expect(await errorCode(update({ units: ["AC-T1-G01", "AC-T1-G02"], unitsFrom: "2026-03-01" }))).toBe("BBK09");
    expect(await errorCode(update({ units: [], unitsFrom: "2026-03-01" }))).toBe("BBK00");
    expect(await errorCode(update({ units: ["AC-T1-G05"] }))).toBe("BBK00");
  });

  it("changes rent from a month, re-pricing only untouched months", async () => {
    await update({ rent: 5500, rentFrom: "2026-03-01" });
    expect((await periodsOf(fx.tenantA)).map((p) => p.amount_due)).toEqual([5000, 5000, 5500]);
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-05-01')`, [[fx.tenantA]]);
    expect((await periodsOf(fx.tenantA)).map((p) => p.amount_due)).toEqual([5000, 5000, 5500, 5500, 5500]);
  });

  it("refuses a rent change for a month that already has a payment", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[2].id, amount: 5000 }] });
    expect(await errorCode(update({ rent: 5500, rentFrom: "2026-03-01" }))).toBe("BBK09");
    expect((await periodsOf(fx.tenantA)).map((p) => p.amount_due)).toEqual([5000, 5000, 5000]);
  });
});

describe("move_out_tenant and re-letting", () => {
  const moveOut = async (tenantId: string, date: string) => {
    await confirmPin("move_out", tenantId);
    return as(owner(OWNER_A), `select move_out_tenant($1, $2)`, [tenantId, date]);
  };

  it("ends the houses, keeps the move-out month and dues, drops untouched later months", async () => {
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-05-01')`, [[fx.tenantA]]);
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    const paymentId = await latestPaymentId();

    await moveOut(fx.tenantA, "2026-03-20");

    expect((await periodsOf(fx.tenantA)).map((p) => p.period_month)).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
    expect(await allocated(fx.periods[0].id)).toBe(5000);
    expect(
      (await db.query(`select status, to_char(moved_out_on, 'YYYY-MM-DD') as d from tenants where id = $1`, [fx.tenantA])).rows
    ).toEqual([{ status: "inactive", d: "2026-03-20" }]);

    // Upkeep no longer bills them, even when asked for that tenant explicitly.
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-06-01')`, [[fx.tenantA]]);
    expect(await periodsOf(fx.tenantA)).toHaveLength(3);

    // The house is re-let the next day; its history shows both tenancies in order.
    const next = await createTenant(OWNER_A, { name: "Ramesh Store", rent: 6000, leaseStart: "2026-03-21", units: ["AC-T1-G01"] });
    expect(await tenancies("AC-T1-G01")).toEqual([
      { tenant_id: fx.tenantA, start_date: "2026-01-15", end_date: "2026-03-20" },
      { tenant_id: next, start_date: "2026-03-21", end_date: null },
    ]);
    // The first tenant's payment is untouched.
    expect((await db.query(`select tenant_id, status from payments where id = $1`, [paymentId])).rows).toEqual([
      { tenant_id: fx.tenantA, status: "confirmed" },
    ]);
  });

  it("refuses while a later month has a payment, or twice", async () => {
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-04-01')`, [[fx.tenantA]]);
    const { rows } = await db.query<{ id: string }>(
      `select id from rent_periods where tenant_id = $1 and period_month = '2026-04-01'`,
      [fx.tenantA]
    );
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: rows[0].id, amount: 5000 }] });
    expect(await errorCode(moveOut(fx.tenantA, "2026-03-20"))).toBe("BBK09");

    await moveOut(fx.tenantA2, "2026-03-31");
    expect(await errorCode(moveOut(fx.tenantA2, "2026-03-31"))).toBe("BBK09");
  });
});

describe("correct_move_out (0037, D40)", () => {
  const moveOut = async (tenantId: string, date: string) => {
    await confirmPin("move_out", tenantId);
    return as(owner(OWNER_A), `select move_out_tenant($1, $2)`, [tenantId, date]);
  };
  const correct = async (who: Role, date: string | null, tenant = fx.tenantA) => {
    await confirmPinAs(who, "move_out_date", tenant);
    return as(who, `select correct_move_out($1, $2::date)`, [tenant, date]);
  };
  const months = async () => (await periodsOf(fx.tenantA)).map((p) => p.period_month);
  const movedOutOn = async () =>
    (await db.query<{ d: string }>(`select to_char(moved_out_on, 'YYYY-MM-DD') as d from tenants where id = $1`, [fx.tenantA]))
      .rows[0].d;

  it("moves it earlier: the houses end then and the months after it go", async () => {
    // Asha: lease 2026-01-15, house G01, 5,000; billed to April, moved out 10 Apr.
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-05-01')`, [[fx.tenantA]]);
    await moveOut(fx.tenantA, "2026-04-10");
    expect(await months()).toEqual(["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01"]);

    await correct(owner(OWNER_A), "2026-03-31");
    expect(await movedOutOn()).toBe("2026-03-31");
    expect(await months()).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
    expect(await tenancies("AC-T1-G01")).toEqual([{ tenant_id: fx.tenantA, start_date: "2026-01-15", end_date: "2026-03-31" }]);
    // Upkeep doesn't bring April back.
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-06-01')`, [[fx.tenantA]]);
    expect(await months()).toHaveLength(3);
    // Within the same month only the date moves.
    await correct(owner(OWNER_A), "2026-03-15");
    expect(await months()).toHaveLength(3);
    expect(await tenancies("AC-T1-G01")).toEqual([{ tenant_id: fx.tenantA, start_date: "2026-01-15", end_date: "2026-03-15" }]);
  });

  it("moves it later: the houses are held longer and the months up to it are owed", async () => {
    await moveOut(fx.tenantA, "2026-02-20");
    expect(await months()).toEqual(["2026-01-01", "2026-02-01"]);
    await correct(owner(OWNER_A), "2026-04-05");
    expect(await periodsOf(fx.tenantA)).toEqual([
      { period_month: "2026-01-01", amount_due: 5000 },
      { period_month: "2026-02-01", amount_due: 5000 },
      { period_month: "2026-03-01", amount_due: 5000 },
      { period_month: "2026-04-01", amount_due: 5000 },
    ]);
    expect(await tenancies("AC-T1-G01")).toEqual([{ tenant_id: fx.tenantA, start_date: "2026-01-15", end_date: "2026-04-05" }]);
  });

  it("won't drop a month that has a payment", async () => {
    await moveOut(fx.tenantA, "2026-03-20");
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[2].id, amount: 5000 }] });
    expect(await errorCode(correct(owner(OWNER_A), "2026-02-28"))).toBe("BBK09");
    expect(await movedOutOn()).toBe("2026-03-20");
    expect(await months()).toHaveLength(3);
  });

  it("won't keep a house past the day it was let to someone else", async () => {
    await moveOut(fx.tenantA, "2026-03-20");
    const next = await createTenant(OWNER_A, { name: "Ramesh Store", rent: 6000, leaseStart: "2026-03-25", units: ["AC-T1-G01"] });
    expect(await errorCode(correct(owner(OWNER_A), "2026-03-31"))).toBe("BBK09");
    await correct(owner(OWNER_A), "2026-03-24");
    expect(await tenancies("AC-T1-G01")).toEqual([
      { tenant_id: fx.tenantA, start_date: "2026-01-15", end_date: "2026-03-24" },
      { tenant_id: next, start_date: "2026-03-25", end_date: null },
    ]);
  });

  it("refuses non-owners, current tenants, a missing or future date, and a date before moving in", async () => {
    expect(await errorCode(correct(owner(OWNER_A), "2026-03-31"))).toBe("BBK09");
    await moveOut(fx.tenantA, "2026-03-20");
    expect(await errorCode(correct(owner(OWNER_B), "2026-03-31"))).toBe("BBK04");
    expect(await errorCode(correct(owner(OWNER_A), null))).toBe("BBK00");
    expect(await errorCode(correct(owner(OWNER_A), "2026-01-10"))).toBe("BBK00");
    expect(await errorCode(correct(service, "2026-03-31"))).not.toBe("ok");
    expect(await movedOutOn()).toBe("2026-03-20");
  });

  it("allows a future date, as moving out does, and the same date changes nothing (0038)", async () => {
    await moveOut(fx.tenantA, "2099-01-31");
    expect(await errorCode(correct(owner(OWNER_A), "2099-01-31"))).toBe("ok");
    await correct(owner(OWNER_A), "2099-02-28");
    expect(await movedOutOn()).toBe("2099-02-28");
  });

  it("won't go before the month billing started (0038)", async () => {
    // Paid up to January before the app: billed from February.
    await confirmPin("paid_through", fx.tenantA);
    await as(owner(OWNER_A), `select correct_paid_through($1, '2026-01-01')`, [fx.tenantA]);
    await moveOut(fx.tenantA, "2026-03-20");
    expect(await errorCode(correct(owner(OWNER_A), "2026-01-31"))).toBe("BBK00");
    await correct(owner(OWNER_A), "2026-02-10");
    expect(await months()).toEqual(["2026-02-01"]);
  });

  it("changes only the date and houses of a tenant with no rent months (0038)", async () => {
    const govt = (
      await as<{ id: string }>(
        owner(OWNER_A),
        `select create_tenant('Block Office', null, null, 'both', 20000, '2026-01-01', array['AC-T1-G03'], null, null,
           'government', false) as id`
      )
    )[0].id;
    await moveOut(govt, "2026-02-15");
    await correct(owner(OWNER_A), "2026-04-30", govt);
    expect(await periodsOf(govt)).toEqual([]);
    expect(await tenancies("AC-T1-G03")).toEqual([{ tenant_id: govt, start_date: "2026-01-01", end_date: "2026-04-30" }]);

    // A draft from the paper register, moved out: never billed either.
    const [{ id: draft }] = (
      await db.query<{ id: string }>(`insert into tenants (name, status, preferred_channel) values ('Old Draft', 'draft', 'both') returning id`)
    ).rows;
    await db.query(`insert into tenant_units (tenant_id, unit_code, start_date) values ($1, 'AC-T1-G04', '2025-06-01')`, [draft]);
    await moveOut(draft, "2026-01-31");
    await correct(owner(OWNER_A), "2025-12-31", draft);
    expect(await periodsOf(draft)).toEqual([]);
    expect(await tenancies("AC-T1-G04")).toEqual([{ tenant_id: draft, start_date: "2025-06-01", end_date: "2025-12-31" }]);
  });

  it("is written in the tenant's history", async () => {
    await moveOut(fx.tenantA, "2026-03-20");
    await db.exec(`truncate audit_log`);
    await correct(owner(OWNER_A), "2026-02-28");
    const { rows } = await db.query<{ details: string }>(
      `select details from audit_log where entity_type = 'tenant' and details like '%Moved out on%'`
    );
    expect(rows).toHaveLength(1);
  });
});

describe("corrections PIN (0039, D41)", () => {
  const correctRent = () => as(owner(OWNER_A), `select correct_rent($1, '2026-02-01', 4500)`, [fx.tenantA]);
  const guard = async () =>
    (
      await db.query<{ failed_attempts: number; failures_today: number; locked: boolean; day: boolean }>(
        `select failed_attempts, failures_today, locked_until > now() as locked,
                locked_until > now() + interval '23 hours' as day
         from correction_guard`
      )
    ).rows[0];
  const pinEvents = async () =>
    (await db.query<{ action: string }>(`select action from audit_log where action like 'correction%' order by id`)).rows.map(
      (r) => r.action
    );

  it("refuses every gated function without a ticket, and runs it once with one", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    const paymentId = await latestPaymentId();
    const gated: [string, string, string, unknown[]][] = [
      ["paid_through", fx.tenantA, `select correct_paid_through($1, '2025-12-01')`, [fx.tenantA]],
      ["rent", fx.tenantA, `select correct_rent($1, '2026-02-01', 4500)`, [fx.tenantA]],
      [
        "adjustment",
        paymentId,
        `select create_adjustment(gen_random_uuid(), $1, -100, 'x', 'sig.png', md5(random()::text), now(), $2::jsonb)`,
        [paymentId, JSON.stringify([{ rent_period_id: fx.periods[0].id, amount: -100 }])],
      ],
      ["move_out", fx.tenantA2, `select move_out_tenant($1, '2026-03-31')`, [fx.tenantA2]],
    ];
    for (const [action, target, sql, params] of gated) {
      expect(await errorCode(as(owner(OWNER_A), sql, params)), action).toBe("BBK09");
      expect(await confirmPin(action, target)).toEqual({ ok: true, tries_left: null, locked_until: null });
      expect(await errorCode(as(owner(OWNER_A), sql, params)), action).toBe("ok");
    }
    // Once moved out, the date correction is gated the same way.
    expect(await errorCode(as(owner(OWNER_A), `select correct_move_out($1, '2026-03-20')`, [fx.tenantA2]))).toBe("BBK09");
    await confirmPin("move_out_date", fx.tenantA2);
    expect(await errorCode(as(owner(OWNER_A), `select correct_move_out($1, '2026-03-20')`, [fx.tenantA2]))).toBe("ok");
    // Stop tracking checks the ticket before anything else.
    expect(await errorCode(as(owner(OWNER_A), `select stop_rent_tracking($1)`, [fx.tenantA]))).toBe("BBK09");
    expect(await pinEvents()).toEqual(Array(5).fill("correction.confirmed"));
  });

  it("uses a ticket once, only for its action and record, and not after 2 minutes", async () => {
    await confirmPin("rent", fx.tenantA);
    expect(await errorCode(correctRent())).toBe("ok");
    expect(await errorCode(correctRent())).toBe("BBK09");

    await confirmPin("paid_through", fx.tenantA);
    await confirmPin("rent", fx.tenantA2);
    expect(await errorCode(correctRent())).toBe("BBK09");

    await confirmPin("rent", fx.tenantA);
    await db.exec(`update correction_tickets set expires_at = now() - interval '1 second'`);
    expect(await errorCode(correctRent())).toBe("BBK09");
  });

  it("counts wrong PINs (the count survives), locks for 15 minutes on the 5th, and for 24 hours on the 10th in a day", async () => {
    expect(await confirmPin("rent", fx.tenantA, owner(OWNER_A), "000000")).toEqual({ ok: false, tries_left: 4, locked_until: null });
    expect(await guard()).toMatchObject({ failed_attempts: 1, failures_today: 1, locked: null });
    // A right PIN clears both counts.
    await confirmPin("rent", fx.tenantA);
    expect(await guard()).toMatchObject({ failed_attempts: 0, failures_today: 0 });

    for (const left of [4, 3, 2, 1]) {
      expect(await confirmPin("rent", fx.tenantA, owner(OWNER_A), "111111")).toMatchObject({ ok: false, tries_left: left });
    }
    const fifth = await confirmPin("rent", fx.tenantA, owner(OWNER_A), "111111");
    expect(fifth).toMatchObject({ ok: false, tries_left: 0 });
    expect(fifth.locked_until).not.toBeNull();
    expect(await guard()).toMatchObject({ locked: true, day: false });
    // Locked: even the right PIN is refused, and no ticket is left.
    expect(await errorCode(confirmPin("rent", fx.tenantA))).toBe("BBK09");

    await db.exec(`update correction_guard set locked_until = now() - interval '1 second'`);
    // 5 so far today; the 10th locks for a day.
    for (let i = 0; i < 5; i++) await confirmPin("rent", fx.tenantA, owner(OWNER_A), "222222");
    expect(await guard()).toMatchObject({ failures_today: 10, locked: true, day: true });
    expect(await errorCode(confirmPin("rent", fx.tenantA))).toBe("BBK09");
    const events = await pinEvents();
    expect(events.filter((e) => e === "correction_pin.failed")).toHaveLength(11);
    expect(events.filter((e) => e === "correction_pin.locked")).toHaveLength(2);
    // Each wrong PIN is in the tenant's own history, saying what it was for.
    const { rows } = await db.query<{ tenant_id: string; details: string }>(
      `select tenant_id, details from audit_log where action = 'correction_pin.failed' limit 1`
    );
    expect(rows).toEqual([{ tenant_id: fx.tenantA, details: "Correct rent" }]);
  });

  it("sets a first PIN only while setup is open (from the SQL editor), then changes it only with the current one", async () => {
    await db.exec(`truncate correction_guard`);
    expect(await errorCode(confirmPin("rent", fx.tenantA))).toBe("BBK09"); // "No corrections PIN is set yet"
    const status = async () =>
      (
        await as<{ pin_set: boolean; locked_until: string | null; setup_until: string | null }>(
          owner(OWNER_A),
          `select * from correction_pin_status()`
        )
      )[0];
    expect(await status()).toMatchObject({ pin_set: false, locked_until: null, setup_until: null });

    const set = (next: string, old: string | null = null) =>
      as<{ ok: boolean; tries_left: number | null }>(owner(OWNER_A), `select ok, tries_left from set_correction_pin($1, $2)`, [next, old]);
    // Setup closed: the owner's session can't set a first PIN.
    expect(await errorCode(set("135790"))).toBe("BBK09");

    // The SQL editor has no signed-in user.
    await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
    await db.exec(readFileSync(path.resolve(__dirname, "../supabase/scripts/open_correction_pin_setup.sql"), "utf8"));
    expect((await status()).setup_until).not.toBeNull();
    expect(await errorCode(set("12345"))).toBe("BBK00");
    expect(await errorCode(set("abcdef"))).toBe("BBK00");
    expect(await set("135790")).toEqual([{ ok: true, tries_left: null }]);
    expect(await status()).toMatchObject({ pin_set: true, setup_until: null });

    // Changing needs the current PIN; a wrong one counts as a failure.
    expect(await set("246802")).toEqual([{ ok: false, tries_left: 4 }]);
    expect(await set("246802", "000000")).toEqual([{ ok: false, tries_left: 3 }]);
    expect(await set("246802", "135790")).toEqual([{ ok: true, tries_left: null }]);
    expect((await confirmPin("rent", fx.tenantA, owner(OWNER_A), "246802")).ok).toBe(true);
    expect(await pinEvents()).toEqual([
      "correction_pin.setup_opened",
      "correction_pin.set",
      "correction_pin.failed",
      "correction_pin.failed",
      "correction_pin.changed",
    ]);
    // The setup was opened by the system (the SQL editor), the PIN set by the owner; the hash never reaches the log.
    const { rows: who } = await db.query<{ action: string; actor_kind: string }>(
      `select action, actor_kind from audit_log where action in ('correction_pin.setup_opened', 'correction_pin.set') order by id`
    );
    expect(who).toEqual([
      { action: "correction_pin.setup_opened", actor_kind: "system" },
      { action: "correction_pin.set", actor_kind: "owner" },
    ]);
    const { rows } = await db.query(`select 1 from audit_log where changes::text like '%pin_hash%' or context::text like '%hash%'`);
    expect(rows).toEqual([]);
  });

  it("keeps the PIN, the tickets and the originals out of reach of the owner's session", async () => {
    for (const who of [owner(OWNER_A), anonRole]) {
      expect(await errorCode(as(who, `select * from correction_guard`))).toBe("42501");
      expect(await errorCode(as(who, `select * from correction_tickets`))).toBe("42501");
      expect(await errorCode(as(who, `insert into correction_tickets (action, target_id, expires_at) values ('rent', $1, now() + interval '1 hour')`, [fx.tenantA]))).toBe("42501");
      expect(await errorCode(as(who, `select private.correct_rent_unchecked($1, '2026-02-01', 4500)`, [fx.tenantA]))).toBe("42501");
    }
    const { rows } = await db.query<{ fn: string; role: string; can: boolean }>(
      `select p.oid::regprocedure::text as fn, r.role, has_function_privilege(r.role, p.oid, 'execute') as can
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       cross join (values ('anon'), ('authenticated'), ('service_role')) as r(role)
       where n.nspname = 'private'`
    );
    expect(rows.length).toBe(7 * 3);
    expect(rows.filter((r) => r.can)).toEqual([]);
    // Internal helpers aren't callable either.
    expect(await errorCode(as(owner(OWNER_A), `select consume_correction_ticket('rent', $1)`, [fx.tenantA]))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `select correction_pin_failed(null, null)`))).toBe("42501");
    // The PIN events can't be written by the owner's session, through log_event or directly.
    expect(await errorCode(as(owner(OWNER_A), `select log_correction_event('correction.confirmed', null, 'x')`))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `select log_event('correction.confirmed')`))).toBe("BBK00");
  });

  it("refuses another account before anything else", async () => {
    expect(await errorCode(confirmPin("rent", fx.tenantA, owner(OWNER_B)))).toBe("BBK04");
    expect(await errorCode(as(owner(OWNER_B), `select correct_rent($1, '2026-02-01', 4500)`, [fx.tenantA]))).toBe("BBK04");
    expect(await errorCode(as(owner(OWNER_B), `select * from set_correction_pin('123456', null)`))).toBe("BBK04");
    expect(await errorCode(confirmPin("bogus", fx.tenantA))).toBe("BBK00");
  });

  it("runs again cleanly, and its rollback script puts the unguarded functions back", async () => {
    const fresh = await createMigratedDb();
    const privateFns = async () =>
      (await fresh.query<{ n: number }>(`select count(*)::int as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'private'`))
        .rows[0].n;
    try {
      await fresh.exec(readFileSync(path.join(MIGRATIONS, "0039_correction_pin.sql"), "utf8"));
      expect(await privateFns()).toBe(7);
      await fresh.exec(readFileSync(path.resolve(__dirname, "../supabase/rollback/0039_correction_pin.sql"), "utf8"));
      const { rows } = await fresh.query<{ ok: boolean; guard: string | null }>(
        `select has_function_privilege('authenticated', 'public.correct_rent(uuid, date, numeric)', 'execute') as ok,
                to_regclass('public.correction_guard')::text as guard`
      );
      expect(rows).toEqual([{ ok: true, guard: null }]);
      expect(
        (await fresh.query(`select 1 from pg_namespace where nspname = 'private'`)).rows
      ).toEqual([]);
    } finally {
      await fresh.close();
    }
  });

  it("lets everyday move-outs and rent changes from last month or this month through without a PIN", async () => {
    const thisMonth = currentMonthKey();
    const lastMonth = addMonthsToKey(thisMonth, -1);
    await as(service, `select ensure_rent_periods($1::uuid[], $2::date)`, [[fx.tenantA, fx.tenantA2], thisMonth]);
    expect(
      await errorCode(
        as(owner(OWNER_A), `select update_tenant($1, 'Asha', null, '+919876543210', 'both', null, null, 5200, $2, null)`, [
          fx.tenantA,
          thisMonth,
        ])
      )
    ).toBe("ok");
    // From an earlier month it is refused (Correct rent is the tool); the same rent again changes nothing, so it isn't.
    const fromJanuary = (rent: number) =>
      as(owner(OWNER_A), `select update_tenant($1, 'Asha', null, '+919876543210', 'both', null, null, $2, '2026-01-01', null)`, [
        fx.tenantA,
        rent,
      ]);
    expect(await errorCode(fromJanuary(5300))).toBe("BBK00"); // "use Correct rent"

    expect(await errorCode(fromJanuary(5000))).toBe("ok");
    expect(await errorCode(as(owner(OWNER_A), `select move_out_tenant($1, $2)`, [fx.tenantA2, lastMonth]))).toBe("ok");
  });
});

describe("migration 0006 guard", () => {
  it("refuses to run on a database that already has tenants", async () => {
    const sql = readFileSync(path.join(MIGRATIONS, "0006_property_master_data.sql"), "utf8");
    await expect(db.exec(sql)).rejects.toThrow(/reset_owner_data\.sql/);
  });
});

describe("single owner (app_owner + is_app_owner)", () => {
  it("shows a signed-in non-owner nothing, and lets them change nothing", async () => {
    for (const table of ["locations", "properties", "units", "tenants", "tenant_units", "tenant_rent_rates", "rent_periods", "payments", "unit_occupancy"]) {
      expect(await as(owner(OWNER_B), `select * from ${table}`), table).toEqual([]);
    }
    expect(await errorCode(as(owner(OWNER_B), `insert into locations (location_code, name) values ('ZZ', 'x')`))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_B), `update properties set name = 'x'`))).toBe("ok"); // RLS: matches no rows
    expect((await db.query(`select name from properties`)).rows).toEqual([{ name: "Tower 1" }]);
    expect(
      await errorCode(createTenant(OWNER_B, { name: "X", rent: 1, leaseStart: "2026-03-01", units: ["AC-T1-G06"] }))
    ).toBe("BBK04");
    expect(await errorCode(as(owner(OWNER_B), `select move_out_tenant($1, '2026-03-31')`, [fx.tenantA]))).toBe("BBK04");
  });

  it("fails closed: with no owner registered, even the former owner sees nothing", async () => {
    await db.exec(`truncate app_owner cascade`); // cascade: owner_profile (0013) references it
    expect(await as(owner(OWNER_A), `select * from tenants`)).toEqual([]);
    expect(
      await errorCode(createTenant(OWNER_A, { name: "X", rent: 1, leaseStart: "2026-03-01", units: ["AC-T1-G06"] }))
    ).toBe("BBK04");
  });

  it("allows only one owner row and hides it from the browser roles", async () => {
    expect(await errorCode(db.query(`insert into app_owner (user_id) values ('${OWNER_B}')`))).toBe("23505");
    expect(await errorCode(as(owner(OWNER_A), `select * from app_owner`))).toBe("42501");
    expect(await as(owner(OWNER_A), `select is_app_owner() as ok`)).toEqual([{ ok: true }]);
    expect(await as(owner(OWNER_B), `select is_app_owner() as ok`)).toEqual([{ ok: false }]);
  });
});

describe("draft tenants from the paper register (0007)", () => {
  // The master data seed is committed; the tenants seed holds real occupant
  // names, so it stays local (gitignored) and its test runs only where it exists.
  async function loadRegister() {
    await db.exec(`truncate tenant_units, tenant_rent_rates, rent_periods, tenants, units, properties, locations, app_owner cascade`);
    await db.exec(readFileSync(SEED, "utf8").replace("OWNER@EXAMPLE.COM", "a@example.com"));
  }

  /** A draft like the tenants seed makes: a name and houses, nothing else. */
  async function addDraft(name: string, units: string[]): Promise<string> {
    const [{ id }] = (
      await db.query<{ id: string }>(
        `insert into tenants (name, status, preferred_channel) values ($1, 'draft', 'both') returning id`,
        [name]
      )
    ).rows;
    await db.query(
      `insert into tenant_units (tenant_id, unit_code, start_date) select $1, c, current_date from unnest($2::text[]) c`,
      [id, units]
    );
    return id;
  }

  it.skipIf(!existsSync(TENANT_SEED))("loads 26 draft tenants holding 35 houses, idempotently, and bills none of them", async () => {
    await loadRegister();
    await db.exec(readFileSync(TENANT_SEED, "utf8"));
    await db.exec(readFileSync(TENANT_SEED, "utf8"));
    const { rows } = await db.query<{ tenants: number; drafts: number; held: number; vacant: string }>(
      `select (select count(*)::int from tenants) as tenants,
              (select count(*)::int from tenants where status = 'draft') as drafts,
              (select count(*)::int from tenant_units where end_date is null) as held,
              (select string_agg(unit_code, ',' order by unit_code collate "C") from units u
                 where not exists (select 1 from tenant_units tu where tu.unit_code = u.unit_code)) as vacant`
    );
    expect(rows[0]).toEqual({
      tenants: 26,
      drafts: 26,
      held: 35,
      vacant: "AC-T1-105,RM-T1-102,RM-T2-102,RM-T2-G01,RM-TW-G03",
    });
    const [{ n }] = await as<{ n: number }>(service, `select ensure_rent_periods(null, '2026-12-01') as n`);
    expect(n).toBe(0);
    const units = await db.query(`select tenant_id from unit_occupancy where unit_code in ('AC-T1-G01', 'AC-T1-G04')`);
    expect(new Set(units.rows.map((r) => (r as { tenant_id: string }).tenant_id)).size).toBe(1);
  });

  it("units carry no occupant information any more", async () => {
    const { rows } = await db.query(
      `select column_name from information_schema.columns where table_name = 'units' and column_name = 'register_note'`
    );
    expect(rows).toEqual([]);
  });

  it("completing a draft's phone, rent and lease start makes it active and starts billing", async () => {
    await loadRegister();
    const houses = ["AC-T1-G01", "AC-T1-G02", "AC-T1-G03", "AC-T1-G04"];
    const id = await addDraft("Mohan Das", houses);
    const save = (phone: string | null, rent: number | null, leaseStart: string | null) =>
      as(
        owner(OWNER_A),
        `select update_tenant($1, 'Mohan Das', null, $2, 'both', $3::text[], null, $4, null, $5, '2026-07-01')`,
        [id, phone, houses, rent, leaseStart]
      );

    // Partial details are saved but it stays a draft; rent without a lease start is refused.
    await save("+919876543210", null, null);
    expect((await db.query(`select status, phone from tenants where id = $1`, [id])).rows).toEqual([
      { status: "draft", phone: "+919876543210" },
    ]);
    expect(await errorCode(save("+919876543210", 12000, null))).toBe("BBK00");

    await save("+919876543210", 12000, "2026-08-01");
    expect((await db.query(`select status, to_char(lease_start, 'YYYY-MM-DD') as d from tenants where id = $1`, [id])).rows)
      .toEqual([{ status: "active", d: "2026-08-01" }]);
    expect((await tenancies("AC-T1-G01"))[0]).toMatchObject({ tenant_id: id, start_date: "2026-08-01", end_date: null });

    await as(service, `select ensure_rent_periods($1::uuid[], '2026-10-01')`, [[id]]);
    expect(await periodsOf(id)).toEqual([
      { period_month: "2026-08-01", amount_due: 12000 },
      { period_month: "2026-09-01", amount_due: 12000 },
      { period_month: "2026-10-01", amount_due: 12000 },
    ]);
  });

  it("a draft's houses can be changed freely, and a draft can be moved out", async () => {
    await loadRegister();
    const id = await addDraft("Dutta", ["RM-TS-01"]);
    await as(owner(OWNER_A), `select update_tenant($1, 'Dutta', null, null, 'both', $2::text[], null, null, null, null)`, [
      id,
      ["RM-TS-01", "RM-T1-102"],
    ]);
    expect((await tenancies("RM-T1-102")).map((t) => t.tenant_id)).toEqual([id]);
    await as(owner(OWNER_A), `select move_out_tenant($1, current_date)`, [id]);
    expect((await db.query(`select status from tenants where id = $1`, [id])).rows).toEqual([{ status: "inactive" }]);
  });

  it("an active tenant still needs a phone", async () => {
    expect(
      await errorCode(
        as(owner(OWNER_A), `select update_tenant($1, 'Asha', null, null, 'both', null, null, null, null, null)`, [fx.tenantA])
      )
    ).toBe("BBK00");
  });
});

describe("billing start vs lease start (0008)", () => {
  async function draftFor(name: string, units: string[]): Promise<string> {
    const [{ id }] = (
      await db.query<{ id: string }>(
        `insert into tenants (name, status, preferred_channel) values ($1, 'draft', 'both') returning id`,
        [name]
      )
    ).rows;
    await db.query(
      `insert into tenant_units (tenant_id, unit_code, start_date) select $1, c, current_date from unnest($2::text[]) c`,
      [id, units]
    );
    return id;
  }

  function complete(id: string, units: string[], leaseStart: string, paidThrough: string | null) {
    return as(
      owner(OWNER_A),
      `select update_tenant($1, 'X', null, '+919876543210', 'both', $2::text[], null, 12000, null, $3, $4)`,
      [id, units, leaseStart, paidThrough]
    );
  }

  async function billingStart(id: string): Promise<string | null> {
    const { rows } = await db.query<{ d: string | null }>(
      `select to_char(billing_start, 'YYYY-MM-DD') as d from tenants where id = $1`,
      [id]
    );
    return rows[0].d;
  }

  it("an old lease start with rent paid up to Sep 2026 bills only from Oct 2026", async () => {
    const id = await draftFor("Old tenant", ["AC-T1-G05"]);
    await complete(id, ["AC-T1-G05"], "2019-04-01", "2026-09-01");
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-12-01')`, [[id]]);

    expect(await billingStart(id)).toBe("2026-10-01");
    expect((await periodsOf(id)).map((p) => p.period_month)).toEqual(["2026-10-01", "2026-11-01", "2026-12-01"]);
    // The tenancy itself still records when they moved in.
    expect((await tenancies("AC-T1-G05"))[0]).toMatchObject({ tenant_id: id, start_date: "2019-04-01" });
  });

  it("defaults 'paid up to' to last month, so billing starts this month", async () => {
    const id = await draftFor("Default", ["AC-T1-G05"]);
    await complete(id, ["AC-T1-G05"], "2019-04-01", null);
    const [{ m }] = (await db.query<{ m: string }>(`select to_char(date_trunc('month', current_date), 'YYYY-MM-DD') as m`)).rows;
    expect(await billingStart(id)).toBe(m);
  });

  it("never starts billing before the lease month", async () => {
    const id = await draftFor("Recent", ["AC-T1-G05"]);
    await complete(id, ["AC-T1-G05"], "2026-08-15", "2026-03-01");
    expect(await billingStart(id)).toBe("2026-08-01");
  });

  it("a prepaid future month creates nothing until the month after it", async () => {
    const id = await draftFor("Prepaid", ["AC-T1-G05"]);
    await complete(id, ["AC-T1-G05"], "2019-04-01", "2027-01-01");
    await as(service, `select ensure_rent_periods($1::uuid[], '2027-03-01')`, [[id]]);
    expect((await periodsOf(id)).map((p) => p.period_month)).toEqual(["2027-02-01", "2027-03-01"]);
  });

  it("create_tenant bills from the lease month, or the month after 'paid up to' when given", async () => {
    const fresh = await createTenant(OWNER_A, { name: "New", rent: 5000, leaseStart: "2026-09-10", units: ["AC-T1-G05"] });
    expect(await billingStart(fresh)).toBe("2026-09-01");

    const [{ id: paying }] = await as<{ id: string }>(
      owner(OWNER_A),
      `select create_tenant('Paper payer', null, '+919876543212', 'both', 4000, '2018-01-01', array['AC-T1-G06'], '2026-08-01') as id`
    );
    expect(await billingStart(paying)).toBe("2026-09-01");
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-10-01')`, [[paying]]);
    expect(await periodsOf(paying)).toEqual([
      { period_month: "2026-09-01", amount_due: 4000 },
      { period_month: "2026-10-01", amount_due: 4000 },
    ]);
  });
});

describe("security deposit (0008)", () => {
  async function deposit(id: string): Promise<number | null> {
    const { rows } = await db.query<{ d: string | null }>(`select deposit_amount as d from tenants where id = $1`, [id]);
    return rows[0].d === null ? null : Number(rows[0].d);
  }

  it("can be set and changed while a draft, and is frozen once the tenant is active", async () => {
    const [{ id }] = (
      await db.query<{ id: string }>(`insert into tenants (name, status, preferred_channel) values ('Draft D', 'draft', 'both') returning id`)
    ).rows;
    await db.query(`insert into tenant_units (tenant_id, unit_code, start_date) values ($1, 'AC-T1-G05', current_date)`, [id]);
    const save = (dep: number | null, activate: boolean) =>
      as(
        owner(OWNER_A),
        `select update_tenant($1, 'Draft D', null, $2, 'both', null, null, $3, null, $4, '2026-09-01', $5)`,
        [id, activate ? "+919876543210" : null, activate ? 5000 : null, activate ? "2019-04-01" : null, dep]
      );

    await save(20000, false);
    expect(await deposit(id)).toBe(20000);
    await save(25000, false);
    expect(await deposit(id)).toBe(25000);

    await save(25000, true); // completes the draft with the same deposit
    expect((await db.query(`select status from tenants where id = $1`, [id])).rows).toEqual([{ status: "active" }]);

    // Now frozen: through the function...
    expect(await errorCode(as(owner(OWNER_A), `select update_tenant($1, 'Draft D', null, '+919876543210', 'both', null, null, null, null, null, null, 30000)`, [id]))).toBe("BBK09");
    // ...re-sending the same value or leaving it out is fine...
    await as(owner(OWNER_A), `select update_tenant($1, 'Draft D', null, '+919876543210', 'both', null, null, null, null, null, null, 25000)`, [id]);
    await as(owner(OWNER_A), `select update_tenant($1, 'Draft D', null, '+919876543210', 'both', null, null, null, null, null, null, null)`, [id]);
    // ...and even a direct UPDATE is refused by the trigger.
    expect(await errorCode(db.query(`update tenants set deposit_amount = 1 where id = $1`, [id]))).toBe("BBK09");
    expect(await deposit(id)).toBe(25000);
  });

  it("is optional, positive, and fixed at onboarding for a new tenant", async () => {
    const [{ id }] = await as<{ id: string }>(
      owner(OWNER_A),
      `select create_tenant('With deposit', null, '+919876543213', 'both', 5000, '2026-10-01', array['AC-T1-G05'], null, 10000) as id`
    );
    expect(await deposit(id)).toBe(10000);
    expect(await deposit(fx.tenantA)).toBeNull();
    expect(
      await errorCode(
        as(owner(OWNER_A), `select create_tenant('Bad', null, '+919876543214', 'both', 5000, '2026-10-01', array['AC-T1-G06'], null, -5)`)
      )
    ).toBe("23514");
  });
});

describe("tenant documents (0011)", () => {
  const doc = (overrides: Record<string, unknown> = {}) => ({
    type: "ID proof (Aadhaar)",
    path: `tenants/${fx.tenantA}/documents/ab12cd34-1-aadhaar.jpg`,
    ...overrides,
  });
  const add = (who: Role, d: { type: unknown; path: unknown; tenant?: string }) =>
    as(
      who,
      `insert into tenant_documents (tenant_id, document_type, storage_path, file_name, content_type, size_bytes)
       values ($1, $2, $3, 'aadhaar.jpg', 'image/jpeg', 2048) returning id`,
      [d.tenant ?? fx.tenantA, d.type, d.path]
    );

  it("lets the owner add, list and delete a document, but never edit one", async () => {
    const [{ id }] = await add(owner(OWNER_A), doc());
    expect(await as(owner(OWNER_A), `select document_type from tenant_documents`)).toEqual([
      { document_type: "ID proof (Aadhaar)" },
    ]);
    expect(await errorCode(as(owner(OWNER_A), `update tenant_documents set document_type = 'x'`))).toBe("42501");
    expect(await as(owner(OWNER_A), `delete from tenant_documents where id = $1 returning id`, [id])).toHaveLength(1);
  });

  it("keeps the file inside the tenant's own folder", async () => {
    expect(await errorCode(add(owner(OWNER_A), doc({ path: `tenants/${fx.tenantA2}/documents/x.jpg` })))).toBe("23514");
    expect(await errorCode(add(owner(OWNER_A), doc({ path: `tenants/${fx.tenantA}/documents/` })))).toBe("23514");
    expect(await errorCode(add(owner(OWNER_A), doc({ path: `payments/${fx.tenantA}/documents/x.jpg` })))).toBe("23514");
  });

  it("requires a document type of 1-60 characters (free text)", async () => {
    expect(await errorCode(add(owner(OWNER_A), doc({ type: "   " })))).toBe("23514");
    expect(await errorCode(add(owner(OWNER_A), doc({ type: "x".repeat(61) })))).toBe("23514");
    expect(await errorCode(add(owner(OWNER_A), doc({ type: "Electricity bill" })))).toBe("ok");
  });

  it("shows another account nothing and lets it add or delete nothing", async () => {
    await add(owner(OWNER_A), doc());
    expect(await as(owner(OWNER_B), `select * from tenant_documents`)).toEqual([]);
    expect(await errorCode(add(owner(OWNER_B), doc({ path: `tenants/${fx.tenantA}/documents/b.jpg` })))).toBe("42501");
    expect(await as(owner(OWNER_B), `delete from tenant_documents returning id`)).toEqual([]);
    expect((await db.query(`select 1 from tenant_documents`)).rows).toHaveLength(1);
  });
});

describe("receipt numbers (0012)", () => {
  const month = () =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit" })
      .format(new Date())
      .replace("-", "/");
  const receiptNos = async (table: "payments" | "adjustments") =>
    (await db.query<{ receipt_no: string }>(`select receipt_no from ${table} order by created_at, receipt_no`)).rows.map(
      (r) => r.receipt_no
    );

  it("numbers payments yyyy/MM/NNN in the recorded month, one series across tenants", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    await createPayment(owner(OWNER_A), {
      tenant: fx.tenantA2,
      amount: 4000,
      allocations: [{ rent_period_id: fx.otherTenantPeriod, amount: 4000 }],
    });
    expect(await receiptNos("payments")).toEqual([`${month()}/001`, `${month()}/002`]);
  });

  it("leaves no gap when a payment is rejected", async () => {
    const full = [{ rent_period_id: fx.periods[0].id, amount: 5000 }];
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: full });
    expect(await errorCode(createPayment(owner(OWNER_A), { amount: 5000, allocations: full }))).toBe("BBK00");
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[1].id, amount: 5000 }] });
    expect(await receiptNos("payments")).toEqual([`${month()}/001`, `${month()}/002`]);
  });

  it("gives adjustments their own ADJ/ series", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    await confirmPin("adjustment", await latestPaymentId());
    await as(
      owner(OWNER_A),
      `select create_adjustment(gen_random_uuid(), $1, -100, 'x', 'sig.png', md5(random()::text), now(), $2::jsonb)`,
      [await latestPaymentId(), JSON.stringify([{ rent_period_id: fx.periods[0].id, amount: -100 }])]
    );
    expect(await receiptNos("adjustments")).toEqual([`ADJ/${month()}/001`]);
    expect(await receiptNos("payments")).toEqual([`${month()}/001`]);
  });

  it("can't be changed, and the counter is nobody's to touch", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    expect(await errorCode(db.query(`update payments set receipt_no = '2000/01/001'`))).toBe("BBK00");
    expect(await errorCode(as(owner(OWNER_A), `select * from receipt_counters`))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `select next_receipt_no('payment', now())`))).toBe("42501");
    expect(await errorCode(as(service, `select next_receipt_no('payment', now())`))).toBe("42501");
  });

  it("uses the Asia/Kolkata month and grows past 999 instead of truncating", async () => {
    // 2026-10-31 20:00 UTC is already 1 November in India.
    const [{ no }] = (
      await db.query<{ no: string }>(`select next_receipt_no('payment', '2026-10-31T20:00:00Z') as no`)
    ).rows;
    expect(no).toBe("2026/11/001");
    await db.exec(`update receipt_counters set last_no = 999 where month = '2026-11-01'`);
    const [{ next }] = (
      await db.query<{ next: string }>(`select next_receipt_no('payment', '2026-11-02T00:00:00Z') as next`)
    ).rows;
    expect(next).toBe("2026/11/1000");
  });
});

describe("owner profile (0013)", () => {
  const save = (who: Role, first: string, signature: string | null = null) =>
    as(
      who,
      `insert into owner_profile (first_name, last_name, signature_name, signature_path)
       values ($1, 'Sahu', 'Anil Sahu', $2)
       on conflict (singleton) do update set first_name = excluded.first_name, signature_path = excluded.signature_path`,
      [first, signature]
    );

  it("lets the owner create and edit the one row, but not delete it", async () => {
    await save(owner(OWNER_A), "Ramesh");
    await save(owner(OWNER_A), "Ramesh", "owner/signature-1.png");
    expect(await as(owner(OWNER_A), `select first_name, signature_path from owner_profile`)).toEqual([
      { first_name: "Ramesh", signature_path: "owner/signature-1.png" },
    ]);
    expect(await errorCode(as(owner(OWNER_A), `delete from owner_profile`))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `insert into owner_profile (singleton, first_name) values (false, 'x')`))).toBe(
      "23514"
    );
  });

  it("checks names and keeps the signature in the owner folder", async () => {
    expect(await errorCode(save(owner(OWNER_A), " Ramesh"))).toBe("23514");
    expect(await errorCode(save(owner(OWNER_A), ""))).toBe("23514");
    expect(await errorCode(save(owner(OWNER_A), "Ramesh", "payments/x.png"))).toBe("23514");
  });

  it("shows another account nothing and lets it write nothing", async () => {
    await save(owner(OWNER_A), "Ramesh");
    expect(await as(owner(OWNER_B), `select * from owner_profile`)).toEqual([]);
    expect(await errorCode(as(owner(OWNER_B), `update owner_profile set first_name = 'x' returning 1`))).toBe("ok");
    expect((await db.query<{ first_name: string }>(`select first_name from owner_profile`)).rows).toEqual([
      { first_name: "Ramesh" },
    ]);
    await db.exec(`truncate owner_profile`);
    expect(await errorCode(save(owner(OWNER_B), "Mallory"))).toBe("42501");
  });
});

describe("payment note presets (0024)", () => {
  const notes = async (who: Role) =>
    (await as<{ text: string }>(who, `select text from payment_note_presets order by text`)).map((r) => r.text);

  it("starts with a few notes the owner can add to, edit and delete", async () => {
    expect(await notes(owner(OWNER_A))).toContain("Paid via UPI");
    await as(owner(OWNER_A), `insert into payment_note_presets (text) values ('Paid by cheque')`);
    await as(owner(OWNER_A), `update payment_note_presets set text = 'Paid by cheque (cleared)' where text = 'Paid by cheque'`);
    expect(await notes(owner(OWNER_A))).toContain("Paid by cheque (cleared)");
    await as(owner(OWNER_A), `delete from payment_note_presets where text = 'Paid by cheque (cleared)'`);
    expect(await notes(owner(OWNER_A))).not.toContain("Paid by cheque (cleared)");
  });

  it("keeps one of each whatever the case, and refuses blank or padded text", async () => {
    expect(await errorCode(as(owner(OWNER_A), `insert into payment_note_presets (text) values ('paid VIA upi')`))).toBe("23505");
    expect(await errorCode(as(owner(OWNER_A), `insert into payment_note_presets (text) values ('')`))).toBe("23514");
    expect(await errorCode(as(owner(OWNER_A), `insert into payment_note_presets (text) values (' x')`))).toBe("23514");
  });

  it("shows another account nothing and lets it write nothing", async () => {
    expect(await notes(owner(OWNER_B))).toEqual([]);
    expect(await errorCode(as(owner(OWNER_B), `insert into payment_note_presets (text) values ('x')`))).toBe("42501");
    await as(owner(OWNER_B), `delete from payment_note_presets`);
    expect((await notes(owner(OWNER_A))).length).toBeGreaterThan(0);
  });
});

describe("payment tags (0030)", () => {
  const suggestions = async (who: Role) =>
    (await as<{ name: string }>(who, `select name from payment_tags order by lower(name)`)).map((r) => r.name);
  const tagsOf = async (who: Role, paymentId: string) =>
    (
      await as<{ name: string }>(who, `select name from payment_record_tags where payment_id = $1 order by lower(name)`, [
        paymentId,
      ])
    ).map((r) => r.name);
  let paymentId: string;

  // Each test starts from the seeded suggestions and one recorded payment
  // (the file's beforeEach truncates payments, and with them their tags).
  beforeEach(async () => {
    await db.exec(`
      delete from payment_tags;
      insert into payment_tags (name) values ('Priyaranjan'), ('Sankarshan'), ('Padma'), ('RameshSutar'), ('Malati');
    `);
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    paymentId = await latestPaymentId();
  });

  it("starts with the people who collect rent; the owner adds, renames and deletes suggestions", async () => {
    expect(await suggestions(owner(OWNER_A))).toEqual(["Malati", "Padma", "Priyaranjan", "RameshSutar", "Sankarshan"]);
    await as(owner(OWNER_A), `insert into payment_tags (name) values ('Ravi')`);
    await as(owner(OWNER_A), `update payment_tags set name = 'Ravi K' where name = 'Ravi'`);
    await as(owner(OWNER_A), `delete from payment_tags where name = 'Ravi K'`);
    expect(await suggestions(owner(OWNER_A))).not.toContain("Ravi K");
  });

  it("keeps one suggestion of each whatever the case, and refuses blank, padded or long names", async () => {
    expect(await errorCode(as(owner(OWNER_A), `insert into payment_tags (name) values ('PADMA')`))).toBe("23505");
    for (const bad of ["", " Padma", "x".repeat(41)]) {
      expect(await errorCode(as(owner(OWNER_A), `insert into payment_tags (name) values ($1)`, [bad]))).toBe("23514");
    }
  });

  it("a payment keeps its own copy: renaming or deleting the suggestion leaves it as it was", async () => {
    await as(owner(OWNER_A), `insert into payment_record_tags (payment_id, name) values ($1, 'Padma')`, [paymentId]);
    await as(owner(OWNER_A), `update payment_tags set name = 'Padmini' where name = 'Padma'`);
    expect(await tagsOf(owner(OWNER_A), paymentId)).toEqual(["Padma"]);
    await as(owner(OWNER_A), `delete from payment_tags where name = 'Padmini'`);
    expect(await tagsOf(owner(OWNER_A), paymentId)).toEqual(["Padma"]);
  });

  it("one of each on a payment whatever the case; never updated; removable; a payment must exist", async () => {
    const add = (name: string, id = paymentId) =>
      as(owner(OWNER_A), `insert into payment_record_tags (payment_id, name) values ($1, $2)`, [id, name]);
    await add("Padma");
    expect(await errorCode(add("PADMA"))).toBe("23505");
    expect(await errorCode(add(" x"))).toBe("23514");
    expect(await errorCode(add("Malati", "00000000-0000-4000-8000-000000000999"))).toBe("23503");
    expect(
      await errorCode(as(owner(OWNER_A), `update payment_record_tags set name = 'Malati' where payment_id = $1`, [paymentId]))
    ).toBe("42501");
    await as(owner(OWNER_A), `delete from payment_record_tags where payment_id = $1`, [paymentId]);
    expect(await tagsOf(owner(OWNER_A), paymentId)).toEqual([]);
  });

  it("shows another account nothing and lets it write nothing", async () => {
    await as(owner(OWNER_A), `insert into payment_record_tags (payment_id, name) values ($1, 'Malati')`, [paymentId]);
    expect(await suggestions(owner(OWNER_B))).toEqual([]);
    expect(await tagsOf(owner(OWNER_B), paymentId)).toEqual([]);
    expect(await errorCode(as(owner(OWNER_B), `insert into payment_tags (name) values ('x')`))).toBe("42501");
    expect(
      await errorCode(as(owner(OWNER_B), `insert into payment_record_tags (payment_id, name) values ($1, 'x')`, [paymentId]))
    ).toBe("42501");
    await as(owner(OWNER_B), `delete from payment_record_tags`);
    await as(owner(OWNER_B), `delete from payment_tags`);
    expect(await tagsOf(owner(OWNER_A), paymentId)).toEqual(["Malati"]);
    expect((await suggestions(owner(OWNER_A))).length).toBe(5);
    expect(await errorCode(as({ role: "anon" } as unknown as Role, `select * from payment_record_tags`))).toBe("42501");
  });
});

describe("correct_paid_through (0014)", () => {
  const correct = async (who: Role, paidThrough: string | null, tenant = fx.tenantA) => {
    await confirmPinAs(who, "paid_through", tenant);
    return as<{ billing_start: string }>(
      who,
      `select to_char(correct_paid_through($1, $2::date), 'YYYY-MM-DD') as billing_start`,
      [tenant, paidThrough]
    );
  };
  const billingStart = async () =>
    (
      await db.query<{ b: string }>(`select to_char(billing_start, 'YYYY-MM-DD') as b from tenants where id = $1`, [
        fx.tenantA,
      ])
    ).rows[0].b;
  const months = async () => (await periodsOf(fx.tenantA)).map((p) => p.period_month);

  it("moves billing later, dropping the months it no longer bills", async () => {
    // Asha: lease 2026-01-15, billed Jan-Mar.
    expect(await correct(owner(OWNER_A), "2026-01-01")).toEqual([{ billing_start: "2026-02-01" }]);
    expect(await billingStart()).toBe("2026-02-01");
    expect(await months()).toEqual(["2026-02-01", "2026-03-01"]);
  });

  it("moves billing earlier (not before the lease month), adding the months as owed at the first rent", async () => {
    await correct(owner(OWNER_A), "2026-02-01");
    expect(await months()).toEqual(["2026-03-01"]);
    expect(await correct(owner(OWNER_A), "2025-06-01")).toEqual([{ billing_start: "2026-01-01" }]);
    expect(await periodsOf(fx.tenantA)).toEqual([
      { period_month: "2026-01-01", amount_due: 5000 },
      { period_month: "2026-02-01", amount_due: 5000 },
      { period_month: "2026-03-01", amount_due: 5000 },
    ]);
    const rates = await db.query<{ m: string }>(
      `select to_char(effective_month, 'YYYY-MM-DD') as m from tenant_rent_rates where tenant_id = $1`,
      [fx.tenantA]
    );
    expect(rates.rows).toEqual([{ m: "2026-01-01" }]);
  });

  it("won't drop a month that has a payment, and leaves payments where they are", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[1].id, amount: 5000 }] });
    expect(await errorCode(correct(owner(OWNER_A), "2026-02-01"))).toBe("BBK09");
    expect(await billingStart()).toBe("2026-01-01");
    // Dropping only the unpaid January is fine; February keeps its payment.
    await correct(owner(OWNER_A), "2026-01-01");
    expect(await allocated(fx.periods[1].id)).toBe(5000);
  });

  it("refuses non-owners, drafts and moved-out tenants, and a missing month", async () => {
    expect(await errorCode(correct(owner(OWNER_B), "2026-01-01"))).toBe("BBK04");
    expect(await errorCode(correct(owner(OWNER_A), null))).toBe("BBK00");
    expect(await errorCode(correct(owner(OWNER_A), "2099-01-01"))).toBe("BBK00");
    await confirmPin("move_out", fx.tenantA);
    await as(owner(OWNER_A), `select move_out_tenant($1, '2026-03-31')`, [fx.tenantA]);
    expect(await errorCode(correct(owner(OWNER_A), "2026-01-01"))).toBe("BBK09");
    expect(await errorCode(as(owner(OWNER_A), `update tenants set billing_start = '2026-02-01'`))).toBe("42501");
  });
});

describe("correct_rent (0025)", () => {
  const correct = async (who: Role, from: string | null, amount: number | null, tenant = fx.tenantA) => {
    await confirmPinAs(who, "rent", tenant);
    return as(who, `select correct_rent($1, $2::date, $3)`, [tenant, from, amount]);
  };
  const dues = async () => (await periodsOf(fx.tenantA)).map((p) => p.amount_due);
  const rates = async () =>
    (
      await db.query<{ m: string; amount: number }>(
        `select to_char(effective_month, 'YYYY-MM-DD') as m, monthly_amount::float as amount
         from tenant_rent_rates where tenant_id = $1 order by effective_month`,
        [fx.tenantA]
      )
    ).rows;

  it("re-prices every month from the one chosen, paid ones included, and keeps the payment", async () => {
    // Asha: billed Jan-Mar at 5,000; February has 4,000 paid.
    await createPayment(owner(OWNER_A), { amount: 4000, allocations: [{ rent_period_id: fx.periods[1].id, amount: 4000 }] });
    await correct(owner(OWNER_A), "2026-01-01", 4500);
    expect(await dues()).toEqual([4500, 4500, 4500]);
    expect(await allocated(fx.periods[1].id)).toBe(4000);
    expect(await rates()).toEqual([{ m: "2026-01-01", amount: 4500 }]);
  });

  it("replaces later rates but keeps earlier ones", async () => {
    await asOwnerUnchecked(
      `select private.update_tenant_unchecked($1, 'Asha', null, '+919876543210', 'both', null, null, 6000, '2026-03-01', null)`,
      [fx.tenantA]
    );
    await correct(owner(OWNER_A), "2026-02-01", 4500);
    expect(await rates()).toEqual([
      { m: "2026-01-01", amount: 5000 },
      { m: "2026-02-01", amount: 4500 },
    ]);
    expect(await dues()).toEqual([5000, 4500, 4500]);
  });

  it("won't price a month below what is already counted against it", async () => {
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[1].id, amount: 5000 }] });
    expect(await errorCode(correct(owner(OWNER_A), "2026-01-01", 4500))).toBe("BBK09");
    expect(await dues()).toEqual([5000, 5000, 5000]);
    // From March, after the paid month, is fine.
    await correct(owner(OWNER_A), "2026-03-01", 4500);
    expect(await dues()).toEqual([5000, 5000, 4500]);
  });

  it("refuses non-owners, months before billing, a bad amount and unbilled tenants", async () => {
    expect(await errorCode(correct(owner(OWNER_B), "2026-01-01", 4500))).toBe("BBK04");
    expect(await errorCode(correct(owner(OWNER_A), "2025-12-01", 4500))).toBe("BBK00");
    expect(await errorCode(correct(owner(OWNER_A), "2026-01-01", 0))).toBe("BBK00");
    expect(await errorCode(correct(owner(OWNER_A), null, 4500))).toBe("BBK00");
    const [{ id: draft }] = (
      await db.query<{ id: string }>(`insert into tenants (name, status, preferred_channel) values ('Draft', 'draft', 'both') returning id`)
    ).rows;
    expect(await errorCode(correct(owner(OWNER_A), "2026-01-01", 4500, draft))).toBe("BBK09");
  });
});

describe("audit log (0015)", () => {
  type Entry = { action: string; actor_kind: string; changes: Record<string, [unknown, unknown]>; tx_id: string };
  const log = async (filter = "true", params: unknown[] = []) =>
    (
      await db.query<Entry>(
        `select action, actor_kind, changes, tx_id::text from audit_log where ${filter} order by id`,
        params
      )
    ).rows;
  const updateTenant = async (args: { phone?: string; rent?: number; month?: string }) => {
    return asOwnerUnchecked(`select private.update_tenant_unchecked($1, 'Asha', null, $2, 'both', null, null, $3, $4, null)`, [
      fx.tenantA,
      args.phone ?? "+919876543210",
      args.rent ?? null,
      args.month ?? null,
    ]);
  };

  it("records onboarding: the tenant, the tenancy and the first rent, by the owner", async () => {
    const rows = await log(`tenant_id = $1`, [fx.tenantA]);
    expect(rows.map((r) => r.action)).toEqual(["tenant.created", "rent_rate.set", "tenancy.started"]);
    expect(new Set(rows.map((r) => r.actor_kind))).toEqual(new Set(["owner"]));
    expect(new Set(rows.map((r) => r.tx_id)).size).toBe(1);
    expect(rows[1].changes.monthly_amount).toEqual([null, 5000]);
  });

  it("keeps the old value of an edit, and skips edits that change nothing", async () => {
    await db.exec(`truncate audit_log`);
    await updateTenant({ phone: "+919800000000" });
    await updateTenant({ phone: "+919800000000" });
    expect(await log()).toEqual([
      expect.objectContaining({ action: "tenant.updated", changes: { phone: ["+919876543210", "+919800000000"] } }),
    ]);
  });

  it("keeps a rent that was overwritten for the same month, and the re-priced months", async () => {
    await db.exec(`truncate audit_log`);
    await updateTenant({ rent: 6000, month: "2026-03-01" });
    await updateTenant({ rent: 6500, month: "2026-03-01" });
    const rows = await log();
    expect(rows.map((r) => [r.action, r.changes.monthly_amount ?? r.changes.amount_due ?? null])).toEqual([
      ["rent_rate.set", [null, 6000]],
      ["rent_period.repriced", [5000, 6000]],
      ["rent_rate.changed", [6000, 6500]],
      ["rent_period.repriced", [6000, 6500]],
    ]);
  });

  it("groups a move-out with the tenancy it ends and the months it drops", async () => {
    await db.exec(`truncate audit_log`);
    await confirmPin("move_out", fx.tenantA);
    await as(owner(OWNER_A), `select move_out_tenant($1, '2026-02-28')`, [fx.tenantA]);
    const rows = await log();
    expect(rows.map((r) => r.action).sort()).toEqual([
      "correction.confirmed",
      "rent_period.deleted",
      "tenancy.ended",
      "tenant.moved_out",
    ]);
    expect(new Set(rows.map((r) => r.tx_id)).size).toBe(1);
    expect(rows.find((r) => r.action === "rent_period.deleted")?.changes.period_month).toEqual(["2026-03-01", null]);
  });

  it("records a corrected 'paid up to' and the months it drops", async () => {
    await db.exec(`truncate audit_log`);
    await confirmPin("paid_through", fx.tenantA);
    await as(owner(OWNER_A), `select correct_paid_through($1, '2026-01-01')`, [fx.tenantA]);
    expect((await log()).map((r) => [r.action, Object.keys(r.changes)])).toEqual([
      ["correction.confirmed", []],
      ["rent_period.deleted", ["amount_due", "period_month"]],
      ["billing_start.corrected", ["billing_start"]],
    ]);
  });

  it("records master-data edits, documents and payments, and who recorded a payment", async () => {
    await db.exec(`truncate audit_log`);
    await as(owner(OWNER_A), `update units set label = 'Chemist' where unit_code = 'AC-T1-G01'`);
    const [{ id }] = await as<{ id: string }>(
      owner(OWNER_A),
      `insert into tenant_documents (tenant_id, document_type, storage_path, file_name, content_type, size_bytes)
       values ($1, 'ID proof', $2, 'id.jpg', 'image/jpeg', 10) returning id`,
      [fx.tenantA, `tenants/${fx.tenantA}/documents/id.jpg`]
    );
    await as(owner(OWNER_A), `delete from tenant_documents where id = $1`, [id]);
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    const paymentId = await latestPaymentId();
    await acknowledge("payment", paymentId);

    const rows = await log();
    expect(rows.map((r) => [r.action, r.actor_kind])).toEqual([
      ["unit.updated", "owner"],
      ["document.added", "owner"],
      ["document.deleted", "owner"],
      ["payment.recorded", "owner"],
      ["payment.acknowledged", "tenant"],
    ]);
    expect(rows[0].changes).toEqual({ label: [null, "Chemist"] });
    expect(rows[3].changes).toMatchObject({ amount: [null, 5000], mode: [null, "cash"] });
    expect(JSON.stringify(rows)).not.toMatch(/token_hash|sig\.png|tenant\.png/);

    const { rows: payment } = await db.query<{ recorded_by: string }>(`select recorded_by from payments where id = $1`, [
      paymentId,
    ]);
    expect(payment).toEqual([{ recorded_by: OWNER_A }]);
    expect(await errorCode(as(service, `update payments set recorded_by = null where id = $1`, [paymentId]))).toBe("BBK00");
  });

  it("can't be written, edited or deleted directly - not even by the service role", async () => {
    for (const who of [owner(OWNER_A), service]) {
      expect(
        await errorCode(
          as(who, `insert into audit_log (actor_kind, action, entity_type) values ('system', 'x.y', 'x')`)
        )
      ).toBe("42501");
      expect(await errorCode(as(who, `update audit_log set action = 'x.y'`))).toBe("42501");
      expect(await errorCode(as(who, `delete from audit_log`))).toBe("42501");
    }
    // Even with table rights, the trigger refuses.
    expect(await errorCode(db.query(`delete from audit_log`))).toBe("BBK09");
  });

  it("shows the owner the log, and nobody else", async () => {
    expect((await as(owner(OWNER_A), `select 1 from audit_log`)).length).toBeGreaterThan(0);
    expect(await as(owner(OWNER_B), `select 1 from audit_log`)).toEqual([]);
  });

  it("log_event: the owner logs their own events, the service role names the actor, others are refused", async () => {
    await db.exec(`truncate audit_log`);
    await as(owner(OWNER_A), `select log_event('receipt.downloaded', $1, 'payment', 'p1')`, [fx.tenantA]);
    await as(service, `select log_event('auth.sign_in_failed', null, null, null, '{"method":"password"}', 'visitor')`);
    expect(await errorCode(as(owner(OWNER_B), `select log_event('auth.sign_in')`))).toBe("BBK04");
    expect(await errorCode(as(owner(OWNER_A), `select log_event('payment.recorded')`))).toBe("BBK00");
    expect(await errorCode(as({ role: "anon" } as unknown as Role, `select log_event('auth.sign_in')`))).toBe("42501");
    const rows = await db.query<{ action: string; actor_kind: string; actor_id: string | null; entity_type: string }>(
      `select action, actor_kind, actor_id, entity_type from audit_log order by id`
    );
    expect(rows.rows).toEqual([
      { action: "receipt.downloaded", actor_kind: "owner", actor_id: OWNER_A, entity_type: "payment" },
      { action: "auth.sign_in_failed", actor_kind: "visitor", actor_id: null, entity_type: "auth" },
    ]);
  });
});

describe("government tenants with untracked rent (0016)", () => {
  /** A government tenant whose rent is paid to the owner directly: no phone, no billing. */
  async function createGovt(rent: number | null = 20000): Promise<string> {
    const [row] = await as<{ id: string }>(
      owner(OWNER_A),
      `select create_tenant('Block Office', null, null, 'both', $1, '2026-01-01', array['AC-T1-G03'], null, null,
         'government', false) as id`,
      [rent]
    );
    return row.id;
  }

  async function tenantRow(id: string) {
    const { rows } = await db.query<{ status: string; tenant_kind: string; rent_tracked: boolean; billing_start: string | null }>(
      `select status, tenant_kind, rent_tracked, to_char(billing_start, 'YYYY-MM-DD') as billing_start
       from tenants where id = $1`,
      [id]
    );
    return rows[0];
  }

  it("is active and holds its houses, but never gets rent months, even when asked by id", async () => {
    const id = await createGovt();
    expect(await tenantRow(id)).toEqual({
      status: "active",
      tenant_kind: "government",
      rent_tracked: false,
      billing_start: null,
    });
    expect((await tenancies("AC-T1-G03")).map((t) => t.tenant_id)).toEqual([id]);
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-12-01')`, [[id]]);
    await as(service, `select ensure_rent_periods(null, '2026-12-01')`);
    expect(await periodsOf(id)).toEqual([]);
    // Rent is optional while untracked.
    await db.exec(`truncate tenant_units cascade`);
    expect(await errorCode(createGovt(null))).toBe("ok");
  });

  it("only a government tenant may skip tracking or the phone; existing tenants are backfilled by business name", async () => {
    const create = (kind: string, phone: string | null, tracked: boolean) =>
      as(
        owner(OWNER_A),
        `select create_tenant('X', null, $1, 'both', 1000, '2026-01-01', array['AC-T1-G04'], null, null, $2, $3)`,
        [phone, kind, tracked]
      );
    expect(await errorCode(create("business", "+919876543210", false))).toBe("BBK00");
    expect(await errorCode(create("individual", null, true))).toBe("BBK00");
    expect(await errorCode(create("government", null, true))).toBe("ok");
    expect(await errorCode(db.query(`update tenants set rent_tracked = false where id = $1`, [fx.tenantA]))).toBe("23514");
    expect((await tenantRow(fx.tenantA)).tenant_kind).toBe("individual");
  });

  it("a government draft is completed untracked with just a lease start", async () => {
    const [{ id }] = (
      await db.query<{ id: string }>(`insert into tenants (name, status, preferred_channel) values ('Tahasil', 'draft', 'both') returning id`)
    ).rows;
    await as(
      owner(OWNER_A),
      `select update_tenant($1, 'Tahasil', null, null, 'both', array['AC-T1-G05'], null, null, null, '2025-04-01', null, null,
         'government', false)`,
      [id]
    );
    expect(await tenantRow(id)).toEqual({ status: "active", tenant_kind: "government", rent_tracked: false, billing_start: null });
    // It can't change type while untracked.
    expect(
      await errorCode(
        as(owner(OWNER_A), `select update_tenant($1, 'Tahasil', null, '+919876543210', 'both', null, null, null, null, null,
          null, null, 'business')`, [id])
      )
    ).toBe("BBK09");
  });

  it("start_rent_tracking bills from the month after 'paid up to'; stop undoes it until a payment exists", async () => {
    const id = await createGovt(null);
    expect(await errorCode(as(owner(OWNER_A), `select start_rent_tracking($1, null, '2026-02-01')`, [id]))).toBe("BBK00");
    expect(await errorCode(as(owner(OWNER_B), `select start_rent_tracking($1, 20000, '2026-02-01')`, [id]))).toBe("BBK04");
    await confirmPin("paid_through", id);
    expect(await errorCode(as(owner(OWNER_A), `select correct_paid_through($1, '2026-02-01')`, [id]))).toBe("BBK09");

    await db.exec(`truncate audit_log`);
    await as(owner(OWNER_A), `select start_rent_tracking($1, 20000, '2026-02-01')`, [id]);
    expect(await tenantRow(id)).toMatchObject({ rent_tracked: true, billing_start: "2026-03-01" });
    const months = await periodsOf(id);
    expect(months[0]).toEqual({ period_month: "2026-03-01", amount_due: 20000 });
    expect(await errorCode(as(owner(OWNER_A), `select start_rent_tracking($1, 20000, null)`, [id]))).toBe("BBK09");

    const { rows: actions } = await db.query<{ action: string }>(
      `select action from audit_log where entity_type = 'tenant' order by id`
    );
    expect(actions.map((a) => a.action)).toEqual(["rent_tracking.started"]);

    await confirmPin("stop_tracking", id);
    await as(owner(OWNER_A), `select stop_rent_tracking($1)`, [id]);
    expect(await tenantRow(id)).toMatchObject({ rent_tracked: false, billing_start: null });
    expect(await periodsOf(id)).toEqual([]);

    await as(owner(OWNER_A), `select start_rent_tracking($1, null, '2026-02-01')`, [id]);
    const [march] = (
      await db.query<{ id: string }>(`select id from rent_periods where tenant_id = $1 and period_month = '2026-03-01'`, [id])
    ).rows;
    await createPayment(owner(OWNER_A), { tenant: id, amount: 20000, allocations: [{ rent_period_id: march.id, amount: 20000 }] });
    await confirmPin("stop_tracking", id);
    expect(await errorCode(as(owner(OWNER_A), `select stop_rent_tracking($1)`, [id]))).toBe("BBK09");
    await confirmPin("stop_tracking", fx.tenantA);
    expect(await errorCode(as(owner(OWNER_A), `select stop_rent_tracking($1)`, [fx.tenantA]))).toBe("BBK09");
  });
});

describe("stored audit text (0017)", () => {
  type Text = { action: string; title: string; details: string; actor_name: string };
  const texts = async (filter = "true", params: unknown[] = []) =>
    (await db.query<Text>(`select action, title, details, actor_name from audit_log where ${filter} order by id`, params))
      .rows;
  const sql = async (expr: string, params: unknown[] = []) =>
    (await db.query<{ v: string }>(`select ${expr} as v`, params)).rows[0].v;

  it("formats money, dates and times exactly as the app does", async () => {
    for (const amount of [0, 5, 999.5, 5000, 30000, 123456.78, 1234567.5, 100000000, -500, -123456]) {
      expect(await sql(`audit_money($1)`, [amount])).toBe(formatMoney(amount));
    }
    for (const day of ["2026-01-05", "2026-06-30", "2026-07-01", "2026-09-05", "2026-12-31"]) {
      expect(await sql(`audit_date($1::date)`, [day])).toBe(formatDateKey(day));
      expect(await sql(`audit_month($1::date)`, [day])).toBe(formatMonth(day));
    }
    for (const at of ["2026-10-26T13:20:00Z", "2026-06-01T00:05:00Z", "2026-09-28T06:30:00Z", "2026-07-01T18:30:00Z"]) {
      expect(await sql(`audit_datetime($1::timestamptz)`, [at])).toBe(formatDateTime(at));
    }
  });

  it("uses the app's labels for every action and value", async () => {
    for (const action of AUDIT_ACTIONS) {
      expect(await sql(`audit_action_label($1)`, [action])).toBe(auditActionLabel(action));
    }
    const value = (v: string, format: string) => sql(`audit_value(to_jsonb($1::text), $2)`, [v, format]);
    for (const [k, d] of Object.entries(TENANT_STATUS_DISPLAY)) expect(await value(k, "status")).toBe(d.label);
    for (const [k, label] of Object.entries(TENANT_KIND_LABELS)) expect(await value(k, "kind")).toBe(label);
    for (const [k, label] of Object.entries(PREFERRED_CHANNEL_LABELS)) expect(await value(k, "channel")).toBe(label);
    for (const [k, label] of Object.entries(UNIT_TYPE_LABELS)) expect(await value(k, "unitType")).toBe(label);
    for (const [k, label] of Object.entries(PAYMENT_MODE_LABELS)) expect(await value(k, "mode")).toBe(label);
    for (const [k, label] of Object.entries(MAINTENANCE_CATEGORY_LABELS)) expect(await value(k, "category")).toBe(label);
    for (const floor of ["G", "B", "B2", "1", "12"]) expect(await value(floor, "floor")).toBe(formatFloor(floor));
  });

  it("writes the text of a table change when it happens", async () => {
    await db.exec(`truncate audit_log`);
    const rent = async (amount: number) => {
      return asOwnerUnchecked(`select private.update_tenant_unchecked($1, 'Asha', null, '+919876543210', 'both', null, null, $2, '2026-03-01', null)`, [
        fx.tenantA,
        amount,
      ]);
    };
    await rent(6000);
    await rent(6500);
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    await confirmPin("move_out", fx.tenantA);
    await as(owner(OWNER_A), `select move_out_tenant($1, '2026-02-28')`, [fx.tenantA]);
    const rows = await texts();
    expect(rows.find((r) => r.action === "rent_rate.changed")).toMatchObject({
      title: "Rent changed",
      details: "Monthly rent: ₹6,000.00 → ₹6,500.00",
      actor_name: "Owner",
    });
    expect(rows.find((r) => r.action === "rent_rate.set")?.details).toBe("From month: March 2026 · Monthly rent: ₹6,000.00");
    expect(rows.find((r) => r.action === "payment.recorded")?.details).toMatch(
      /^Receipt: \d{4}\/\d{2}\/\d{3} · Amount: ₹5,000\.00 · Paid on: 05\/03\/2026 · Mode: Cash$/
    );
    const movedOut = rows.find((r) => r.action === "tenant.moved_out");
    expect(movedOut?.title).toBe("Moved out");
    expect(movedOut?.details).toContain("Status: Active → Moved out");
    expect(movedOut?.details).toContain("Moved out on: — → 28/02/2026");
    expect(rows.map((r) => r.details).join("\n")).not.toMatch(/inactive|bank_transfer|\d{4}-\d{2}-\d{2}/);
  });

  it("names the owner from their profile, and the tenant and the system by role", async () => {
    await as(owner(OWNER_A), `insert into owner_profile (first_name, last_name) values ('Ramesh', 'Sahu')`);
    await db.exec(`truncate audit_log`);
    await as(owner(OWNER_A), `update units set label = 'Chemist' where unit_code = 'AC-T1-G01'`);
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
    await acknowledge("payment", await latestPaymentId());
    await as(
      service,
      `select log_event('auth.sign_in_failed', null, null, null, '{"method":"password","reason":"wrong_password"}', 'visitor')`
    );
    expect((await texts()).map((r) => [r.title, r.actor_name, r.details])).toEqual([
      ["House details changed", "Ramesh Sahu", "Label: — → Chemist"],
      ["Payment recorded", "Ramesh Sahu", expect.stringContaining("Amount: ₹5,000.00")],
      ["Payment acknowledged by tenant", "Tenant", expect.stringMatching(/^Acknowledged: — → \d\d\/\d\d\/\d{4}, \d+:\d\d [ap]m IST$/)],
      ["Failed sign-in", "Not signed in", "Password · Wrong password"],
    ]);
  });

  it("writes the text of app events from their context", async () => {
    await db.exec(`truncate audit_log`);
    await as(
      owner(OWNER_A),
      `select log_event('message.sent', $1, 'payment', 'p1', '{"channel":"sms","delivered":false,"receiptNo":"2026/03/001"}')`,
      [fx.tenantA]
    );
    await as(owner(OWNER_A), `select log_event('message.sent', $1, 'payment', 'p1', '{"channel":"both","delivered":true}')`, [
      fx.tenantA,
    ]);
    await as(owner(OWNER_A), `insert into owner_profile (first_name, signature_path) values ('Ramesh', 'owner/a.png')`);
    await as(owner(OWNER_A), `update owner_profile set signature_path = 'owner/b.png'`);
    expect((await texts()).map((r) => [r.title, r.details])).toEqual([
      ["Link not delivered to tenant", "SMS · not delivered · Receipt 2026/03/001"],
      ["Link sent to tenant", "WhatsApp + SMS · delivered"],
      ["Profile set up", "First name: Ramesh · Saved signature added"],
      ["Profile changed", "Saved signature replaced"],
    ]);
  });

  it("has text on every row, and the text can't be rewritten", async () => {
    const { rows } = await db.query<{ n: number }>(
      `select count(*)::int as n from audit_log where title is null or details is null or actor_name is null`
    );
    expect(rows[0].n).toBe(0);
    expect(await errorCode(db.query(`update audit_log set title = 'x'`))).toBe("BBK09");
  });

  describe("audit_history_page", () => {
    type Page = {
      rows: { id: number; title: string; details: string; unit_code: string | null }[];
      total: number;
      all: number;
      page: number;
    };
    const page = async (args: Record<string, unknown> = {}, who: Role = owner(OWNER_A)) => {
      const names = Object.keys(args);
      const named = names.map((n, i) => `, p_${n} => $${i + 2}`).join("");
      const [row] = await as<{ v: Page }>(who, `select audit_history_page(p_tenant_id => $1${named}) as v`, [
        fx.tenantA,
        ...names.map((n) => args[n]),
      ]);
      return row.v;
    };
    const details = (p: Page) => p.rows.map((r) => r.details);
    const filters = (items: unknown[]) => JSON.stringify(items);

    beforeEach(async () => {
      await db.exec(`truncate audit_log`);
      for (let i = 1; i <= 25; i++) {
        const receiptNo = `2026/03/${String(i).padStart(3, "0")}`;
        await as(owner(OWNER_A), `select log_event('receipt.downloaded', $1, 'payment', 'p', $2::jsonb)`, [
          fx.tenantA,
          JSON.stringify({ receiptNo }),
        ]);
      }
      await as(owner(OWNER_A), `select log_event('receipt.downloaded', $1)`, [fx.tenantA2]);
    });

    it("returns one page, newest first, with the counts, and the last page when past the end", async () => {
      const first = await page();
      expect(first).toMatchObject({ total: 25, all: 25, page: 0 });
      expect(first.rows).toHaveLength(10);
      expect(details(first)[0]).toBe("Receipt 2026/03/025");
      expect(details(await page({ page: 2 }))).toEqual([
        "Receipt 2026/03/005",
        "Receipt 2026/03/004",
        "Receipt 2026/03/003",
        "Receipt 2026/03/002",
        "Receipt 2026/03/001",
      ]);
      expect((await page({ page: 9 })).page).toBe(2);
      expect((await page({ page_size: 25 })).rows).toHaveLength(25);
    });

    it("searches every word in who, what, house and details, taking % and _ literally", async () => {
      expect(details(await page({ search: "2026/03/007" }))).toEqual(["Receipt 2026/03/007"]);
      expect((await page({ search: "owner downloaded 2026/03/01" })).total).toBe(10);
      expect((await page({ search: "%" })).total).toBe(0);
      expect((await page({ search: "_" })).total).toBe(0);
      expect((await page({ search: "nothing like this" })).total).toBe(0);
    });

    it("applies column filters with and / or, Show and the dates", async () => {
      const ends = (value: string) => ({ field: "details", operator: "endsWith", value });
      expect((await page({ filters: filters([ends("009")]) })).total).toBe(1);
      expect((await page({ filters: filters([ends("009"), ends("010")]) })).total).toBe(0);
      expect((await page({ filters: filters([ends("009"), ends("010")]), logic: "or" })).total).toBe(2);
      expect((await page({ filters: filters([{ field: "unit_code", operator: "isNotEmpty" }]) })).total).toBe(0);
      expect((await page({ filters: filters([{ field: "title", operator: "contains", value: "" }]), logic: "or" })).total).toBe(25);
      expect((await page({ actions: ["tenant.updated"] })).total).toBe(0);
      expect((await page({ actions: ["receipt.downloaded"] })).total).toBe(25);
      expect((await page({ from: "2999-01-01" })).total).toBe(0);
    });

    it("sorts by a column either way, ties newest first", async () => {
      expect(details(await page({ sort: "title", dir: "asc" }))[0]).toBe("Receipt 2026/03/025");
      expect(details(await page({ sort: "at", dir: "asc" }))[0]).toBe("Receipt 2026/03/001");
    });

    it("refuses a bad query, and shows nothing to anyone but the owner", async () => {
      expect(await errorCode(page({ sort: "changes" }))).toBe("BBK00");
      expect(await errorCode(page({ page_size: 500 }))).toBe("BBK00");
      expect(await errorCode(page({ filters: filters([{ field: "changes", operator: "contains", value: "x" }]) }))).toBe("BBK00");
      expect(await page({}, owner(OWNER_B))).toMatchObject({ rows: [], total: 0, all: 0 });
      expect(await errorCode(page({}, { role: "anon" } as unknown as Role))).toBe("42501");
    });

    it("pages the whole log without a tenant, and searches, filters and sorts by tenant name", async () => {
      // A business name wins over the person's name, as tenantDisplayName does.
      await db.query(`update tenants set business_name = 'Lotus Prints' where id = $1`, [fx.tenantA2]);
      const whole = async (args: Record<string, unknown> = {}) => {
        const names = Object.keys(args);
        const named = names.map((n, i) => `${i ? ", " : ""}p_${n} => $${i + 1}`).join("");
        const [row] = await as<{ v: Page }>(owner(OWNER_A), `select audit_history_page(${named}) as v`, names.map((n) => args[n]));
        return row.v;
      };
      // 25 receipts for Asha, one for Lotus Prints, and the business-name edit.
      expect(await whole()).toMatchObject({ total: 27, all: 27, page: 0 });
      expect((await whole({ search: "lotus" })).total).toBe(2);
      expect((await whole({ search: "bimal" })).total).toBe(0);
      expect((await whole({ filters: filters([{ field: "tenant_name", operator: "equals", value: "asha" }]) })).total).toBe(25);
      const byTenant = await whole({ sort: "tenant_name", dir: "desc" });
      // Lotus Prints first: its name edit (newest), then its receipt download (no receipt number).
      expect(byTenant.rows.slice(0, 2).map((r) => [r.title, r.details])).toEqual([
        ["Tenant details changed", "Business: — → Lotus Prints"],
        ["Receipt downloaded", ""],
      ]);
      expect((await whole({ sort: "tenant_name", dir: "asc", page_size: 25 })).rows.every((r) => r.details.startsWith("Receipt"))).toBe(
        true
      );
      expect(await errorCode(whole({ sort: "tenant" }))).toBe("BBK00");
    });
  });
});

describe("tenant_months_page (0019)", () => {
  type MonthsPage = {
    rows: { period_month: string; amount_due: number; amount_allocated: number; display_status: string; month_label: string }[];
    total: number;
    all: number;
    page: number;
  };
  const months = async (args: Record<string, unknown> = {}, who: Role = owner(OWNER_A)) => {
    const names = Object.keys(args);
    const named = names.map((n, i) => `, p_${n} => $${i + 2}`).join("");
    const [row] = await as<{ v: MonthsPage }>(who, `select tenant_months_page(p_tenant_id => $1${named}) as v`, [
      fx.tenantA,
      ...names.map((n) => args[n]),
    ]);
    return row.v;
  };
  const labels = (p: MonthsPage) => p.rows.map((r) => r.month_label);

  beforeEach(async () => {
    // Jan-Mar 2026 (ended: owed) and, billed ahead, Oct 2026 onwards (not due yet while current).
    await as(service, `select ensure_rent_periods($1::uuid[], '2027-02-01')`, [[fx.tenantA]]);
    // January paid, February partly paid.
    await createPayment(owner(OWNER_A), {
      amount: 7000,
      allocations: [
        { rent_period_id: fx.periods[0].id, amount: 5000 },
        { rent_period_id: fx.periods[1].id, amount: 2000 },
      ],
    });
  });

  it("pages the months newest first, with the counts and the labels the app shows", async () => {
    const first = await months({ page_size: 10 });
    expect(first.all).toBe(14);
    expect(first).toMatchObject({ total: 14, page: 0 });
    expect(labels(first)[0]).toBe("February 2027");
    const last = await months({ page: 1, page_size: 10 });
    expect(labels(last)).toEqual(["April 2026", "March 2026", "February 2026", "January 2026"]);
    expect(last.rows.map((r) => r.display_status)).toEqual(["pending", "pending", "partially_paid", "paid"]);
    expect((await months({ page: 7 })).page).toBe(1);
  });

  it("shows unpaid, partly paid, paid and not-due-yet months", async () => {
    const shown = async (show: string) => labels(await months({ show, page_size: 100 }));
    expect(await shown("paid")).toEqual(["January 2026"]);
    expect(await shown("partly")).toEqual(["February 2026"]);
    expect((await shown("unpaid")).at(-1)).toBe("February 2026");
    const notDue = await months({ show: "notDue", page_size: 100 });
    expect(notDue.rows.every((r) => r.display_status === "not_due_yet")).toBe(true);
    expect(notDue.total + (await months({ show: "unpaid", page_size: 100 })).total + 1).toBe(14);
  });

  it("searches and filters the month and status labels, and sorts any column", async () => {
    expect(labels(await months({ search: "march" }))).toEqual(["March 2026"]);
    expect(labels(await months({ search: "2026 partially" }))).toEqual(["February 2026"]);
    expect((await months({ search: "%" })).total).toBe(0);
    const filters = JSON.stringify([{ field: "status", operator: "equals", value: "paid" }]);
    expect(labels(await months({ filters }))).toEqual(["January 2026"]);
    expect(labels(await months({ sort: "amount_allocated", dir: "desc" })).slice(0, 2)).toEqual(["January 2026", "February 2026"]);
    expect(labels(await months({ sort: "period_month", dir: "asc" }))[0]).toBe("January 2026");
  });

  it("refuses a bad query, and shows nothing to anyone but the owner", async () => {
    expect(await errorCode(months({ sort: "id" }))).toBe("BBK00");
    expect(await errorCode(months({ show: "everything" }))).toBe("BBK00");
    expect(await errorCode(months({ filters: JSON.stringify([{ field: "id", operator: "contains", value: "x" }]) }))).toBe("BBK00");
    expect(await months({}, owner(OWNER_B))).toMatchObject({ rows: [], total: 0, all: 0 });
    expect(await errorCode(months({}, { role: "anon" } as unknown as Role))).toBe("42501");
  });
});

describe("tenant_ledger_page (0020)", () => {
  type LedgerDbRow = {
    id: string;
    type: string;
    date: string;
    description: string;
    caption: string;
    debit: number;
    credit: number;
    balance: number;
    status: string;
    receipt_no: string | null;
  };
  type LedgerPage = { rows: LedgerDbRow[]; total: number; all: number; page: number };
  const ledger = async (args: Record<string, unknown> = {}, who: Role = owner(OWNER_A)) => {
    const names = Object.keys(args);
    const named = names.map((n, i) => `, p_${n} => $${i + 2}`).join("");
    const [row] = await as<{ v: LedgerPage }>(who, `select tenant_ledger_page(p_tenant_id => $1${named}) as v`, [
      fx.tenantA,
      ...names.map((n) => args[n]),
    ]);
    return row.v;
  };
  const pay = (date: string, amount: number, periodId: string) =>
    as(
      owner(OWNER_A),
      `select create_payment(gen_random_uuid(), $1, $2, $3, 'bank_transfer', 'NEFT', 'sig.png',
         md5(random()::text), now() + interval '14 days', $4::jsonb)`,
      [fx.tenantA, amount, date, JSON.stringify([{ rent_period_id: periodId, amount }])]
    );
  const all = async () => (await ledger({ sort: "date", dir: "asc", page_size: 100 })).rows;

  beforeEach(async () => {
    // Jan 2026 to two months after this one at 5,000: the months from this one on are
    // upcoming. Relative to today, so there are always three of them, whatever the date.
    await as(service, `select ensure_rent_periods($1::uuid[], $2::date)`, [
      [fx.tenantA],
      addMonthsToKey(currentMonthKey(), 2),
    ]);
    await pay("2026-01-10", 5000, fx.periods[0].id);
    await pay("2026-03-05", 5000, fx.periods[1].id);
    // A correction of the January payment: 500 less, so 500 more owed (dated today).
    const [{ id: janPayment }] = (
      await db.query<{ id: string }>(`select id from payments where payment_date = '2026-01-10'`)
    ).rows;
    await confirmPin("adjustment", janPayment);
    await as(
      owner(OWNER_A),
      `select create_adjustment(gen_random_uuid(), $1, -500, 'Counted twice', 'sig.png',
         md5(random()::text), now() + interval '14 days', $2::jsonb)`,
      [janPayment, JSON.stringify([{ rent_period_id: fx.periods[0].id, amount: -500 }])]
    );
  });

  it("builds the journal with the app's text and a running balance over billed, confirmed rows", async () => {
    const rows = await all();
    expect(rows.slice(0, 5).map((r) => [r.type, r.date, r.description, r.debit, r.credit, r.balance, r.status])).toEqual([
      ["charge", "2026-01-01", "Rent due — January 2026", 5000, 0, 5000, "billed"],
      ["payment", "2026-01-10", "Payment received (bank transfer) — NEFT", 0, 5000, 0, "confirmed"],
      ["charge", "2026-02-01", "Rent due — February 2026", 5000, 0, 5000, "billed"],
      ["charge", "2026-03-01", "Rent due — March 2026", 5000, 0, 10000, "billed"],
      ["payment", "2026-03-05", "Payment received (bank transfer) — NEFT", 0, 5000, 5000, "confirmed"],
    ]);
    expect(rows[0].caption).toBe("Charge");
    expect(rows[1].caption).toMatch(/^#\d{4}\/\d{2}\/\d{3} · not signed by tenant$/);

    // Months from this one on are shown as upcoming and leave the balance alone;
    // the correction (a debit, dated today) still counts.
    const upcoming = rows.filter((r) => r.status === "upcoming");
    expect(upcoming.length).toBeGreaterThanOrEqual(3);
    const adjustment = rows.find((r) => r.type === "adjustment");
    expect(adjustment).toMatchObject({ description: "Adjustment — Counted twice", debit: 500, credit: 0, status: "confirmed" });
    expect(adjustment?.caption).toMatch(/^#ADJ\/\d{4}\/\d{2}\/\d{3} · not signed by tenant$/);
    const billed = rows.filter((r) => r.type === "charge" && r.status === "billed").length;
    expect(rows.at(-1)?.balance).toBe(billed * 5000 - 10000 + 500);
    for (const r of upcoming) expect(r.balance).toBe(rows[rows.indexOf(r) - 1].balance);
  });

  it("shows the all-time balance on every page and under every filter", async () => {
    const balances = new Map((await all()).map((r) => [r.id, r.balance]));
    const page2 = await ledger({ page: 1, page_size: 4 });
    expect(page2.rows).toHaveLength(4);
    for (const r of page2.rows) expect(r.balance).toBe(balances.get(r.id));
    const march = await ledger({ from: "2026-03-01", to: "2026-03-31" });
    expect(march.rows.map((r) => [r.description, r.balance])).toEqual([
      ["Payment received (bank transfer) — NEFT", 5000],
      ["Rent due — March 2026", 10000],
    ]);
    expect(march).toMatchObject({ total: 2, all: balances.size });
  });

  it("searches what the table shows, filters it, and sorts any column", async () => {
    // Every January from 2026 to two months from now: which ones depends on today.
    const januaries = (await ledger({ search: "january" })).rows.map((r) => r.description);
    expect(januaries).toEqual(expect.arrayContaining(["Rent due — January 2027", "Rent due — January 2026"]));
    for (const d of januaries) expect(d).toMatch(/^Rent due — January \d{4}$/);
    expect((await ledger({ search: "neft 10/01/2026" })).total).toBe(1);
    expect((await ledger({ search: "counted" })).rows.map((r) => r.type)).toEqual(["adjustment"]);
    expect((await ledger({ search: "%" })).total).toBe(0);
    const filters = JSON.stringify([{ field: "status", operator: "equals", value: "confirmed" }]);
    expect((await ledger({ filters })).total).toBe(3);
    expect((await ledger({ sort: "credit", dir: "desc" })).rows[0].credit).toBe(5000);
    expect((await ledger({ sort: "balance", dir: "asc" })).rows[0].balance).toBe(0);
    expect((await ledger({ page: 99 })).page).toBeGreaterThan(0);
  });

  it("refuses a bad query, and shows nothing to anyone but the owner", async () => {
    expect(await errorCode(ledger({ sort: "ref_id" }))).toBe("BBK00");
    expect(await errorCode(ledger({ filters: JSON.stringify([{ field: "debit", operator: "equals", value: "1" }]) }))).toBe("BBK00");
    expect(await ledger({}, owner(OWNER_B))).toMatchObject({ rows: [], total: 0, all: 0 });
    expect(await errorCode(ledger({}, { role: "anon" } as unknown as Role))).toBe("42501");
  });
});

describe("billing_page and billing_totals (0021)", () => {
  type BillingDbRow = {
    id: string;
    tenant_name: string;
    property_name: string;
    unit_codes: string[];
    period_month: string;
    month_label: string;
    amount_due: number;
    amount_allocated: number;
    balance: number;
    status: string;
    not_yet_due: boolean;
    paid_direct: boolean;
    payments: { receipt_no: string; payment_date: string; mode: string; amount: number }[];
  };
  type BillingPage = { rows: BillingDbRow[]; total: number; all: number; page: number };
  const billing = async (args: Record<string, unknown> = {}, who: Role = owner(OWNER_A)) => {
    const full = { from: "2026-01-01", to: "2026-03-01", ...args };
    const names = Object.keys(full);
    const named = names.map((n, i) => `p_${n} => $${i + 1}`).join(", ");
    const [row] = await as<{ v: BillingPage }>(who, `select billing_page(${named}) as v`, names.map((n) => full[n as keyof typeof full]));
    return row.v;
  };
  const totals = async (paidDirect = true, from = "2026-01-01", to = "2026-03-01") =>
    (await as<{ v: Record<string, number | null> }>(owner(OWNER_A), `select billing_totals($1, $2, $3) as v`, [from, to, paidDirect]))[0].v;
  const ids = (p: BillingPage) => p.rows.map((r) => `${r.tenant_name} ${r.month_label}`);

  beforeEach(async () => {
    // A government office paying the owner's bank directly: 20,000 a month from January.
    await as(
      owner(OWNER_A),
      `select create_tenant('Block Office', null, null, 'both', 20000, '2026-01-01', array['AC-T1-G03'], null, null,
         'government', false)`
    );
    // Asha pays January (recorded 5 March).
    await createPayment(owner(OWNER_A), { amount: 5000, allocations: [{ rent_period_id: fx.periods[0].id, amount: 5000 }] });
  });

  it("lists each tenant's months with tower, houses and receipts, plus paid-direct months", async () => {
    const page = await billing({ page_size: 100, sort: "tenant_name", dir: "asc" });
    expect(page).toMatchObject({ total: 9, all: 9, page: 0 });
    const asha = page.rows.find((r) => r.tenant_name === "Asha" && r.month_label === "January 2026");
    expect(asha).toMatchObject({
      property_name: "Tower 1",
      unit_codes: ["AC-T1-G01"],
      amount_due: 5000,
      amount_allocated: 5000,
      balance: 0,
      status: "paid",
      paid_direct: false,
    });
    expect(asha?.payments).toEqual([
      expect.objectContaining({ payment_date: "2026-03-05", mode: "cash", amount: 5000, receipt_no: expect.stringMatching(/^\d{4}\/\d{2}\/\d{3}$/) }),
    ]);
    const direct = page.rows.filter((r) => r.paid_direct);
    expect(direct.map((r) => [r.tenant_name, r.month_label, r.amount_due, r.amount_allocated, r.status])).toEqual([
      ["Block Office", "March 2026", 20000, 20000, "paid"],
      ["Block Office", "February 2026", 20000, 20000, "paid"],
      ["Block Office", "January 2026", 20000, 20000, "paid"],
    ]);
    expect((await billing({ paid_direct: false })).all).toBe(6);
  });

  it("makes the same paid-direct months as the app, up to two months ahead", async () => {
    const through = addMonthsToKey(currentMonthKey(), 2);
    const from = addMonthsToKey(currentMonthKey(), -1);
    const to = addMonthsToKey(currentMonthKey(), 5);
    const sql = (await billing({ from, to, show: "paidDirect", page_size: 100, sort: "period_month", dir: "asc" })).rows.map(
      (r) => [r.period_month, r.amount_due]
    );
    const js = paidDirectMonths(
      { leaseStart: "2026-01-01", movedOutOn: null },
      [{ effective_month: "2026-01-01", monthly_amount: 20000 }],
      monthsIn({ from, to }),
      through
    ).map((m) => [m.month, m.amount]);
    expect(sql).toEqual(js);
    expect(sql.at(-1)?.[0]).toBe(through);
  });

  it("shows unpaid, partly paid, paid and paid-direct months, and searches what the table shows", async () => {
    expect((await billing({ show: "paid" })).total).toBe(4);
    expect((await billing({ show: "paidDirect" })).total).toBe(3);
    expect((await billing({ show: "unpaid" })).total).toBe(5);
    expect((await billing({ show: "partly" })).total).toBe(0);
    expect((await billing({ search: "bimal" })).total).toBe(3);
    expect((await billing({ search: "tower 1 march" })).total).toBe(3);
    expect(ids(await billing({ search: "05/03/2026" }))).toEqual(["Asha January 2026"]);
    expect((await billing({ search: "%" })).total).toBe(0);
    const filters = JSON.stringify([{ field: "status", operator: "equals", value: "Paid direct" }]);
    expect((await billing({ filters })).total).toBe(3);
  });

  it("sorts by need (status, then balance) and by any column", async () => {
    const byNeed = await billing({ sort: "status", dir: "desc", page_size: 100 });
    expect(byNeed.rows.slice(0, 2).map((r) => [r.tenant_name, r.status, r.balance])).toEqual([
      ["Asha", "pending", 5000],
      ["Asha", "pending", 5000],
    ]);
    expect(byNeed.rows.at(-1)?.paid_direct).toBe(true);
    expect((await billing({ sort: "amount_due", dir: "asc" })).rows[0].amount_due).toBe(4000);
    expect((await billing({ page: 50, page_size: 4 })).page).toBe(2);
  });

  it("totals the whole range for the stat cards", async () => {
    expect(await totals()).toEqual({
      billed: 87000,
      collected: 65000,
      balance: 22000,
      overdue: 22000,
      collection_rate: 75,
      tenants: 3,
    });
    expect(await totals(false)).toMatchObject({ billed: 27000, collected: 5000, collection_rate: 19, tenants: 2 });
    expect(await totals(true, "2030-01-01", "2030-02-01")).toMatchObject({ billed: 0, collection_rate: null, tenants: 0 });
  });

  it("refuses a bad query, and shows nothing to anyone but the owner", async () => {
    expect(await errorCode(billing({ sort: "id" }))).toBe("BBK00");
    expect(await errorCode(billing({ show: "owed" }))).toBe("BBK00");
    expect(await errorCode(billing({ from: "2026-03-01", to: "2026-01-01" }))).toBe("BBK00");
    expect(await billing({}, owner(OWNER_B))).toMatchObject({ rows: [], total: 0, all: 0 });
    expect(await errorCode(billing({}, { role: "anon" } as unknown as Role))).toBe("42501");
  });
});

describe("tenant_account_summary (0022)", () => {
  type Summary = {
    total_outstanding: number;
    overdue_months: number;
    not_yet_due: number;
    ended_months: number;
    paid_ended_months: number;
    can_stop_rent_tracking: boolean;
  };
  const summary = async (tenantId: string, who: Role = owner(OWNER_A)) =>
    (await as<{ v: Summary }>(who, `select tenant_account_summary($1) as v`, [tenantId]))[0].v;

  /** The tenant's months as the JS side reads them. */
  async function monthsOf(tenantId: string) {
    const { rows } = await db.query<{ id: string; period_month: string; amount_due: string; amount_allocated: string }>(
      `select id, to_char(period_month, 'YYYY-MM-DD') as period_month, amount_due, amount_allocated
       from rent_periods where tenant_id = $1`,
      [tenantId]
    );
    // numeric comes back as text from PGlite; the app's rows carry numbers.
    return rows.map((r) => ({ ...r, amount_due: Number(r.amount_due), amount_allocated: Number(r.amount_allocated) }));
  }

  it("splits owed (ended months) from not due yet, as summarizeBalance does", async () => {
    // Billed a few months ahead of today, like the app does.
    await as(service, `select ensure_rent_periods($1::uuid[], $2)`, [[fx.tenantA], addMonthsToKey(currentMonthKey(), 2)]);
    // January paid, February partly paid.
    await createPayment(owner(OWNER_A), {
      amount: 7000,
      allocations: [
        { rent_period_id: fx.periods[0].id, amount: 5000 },
        { rent_period_id: fx.periods[1].id, amount: 2000 },
      ],
    });
    const months = await monthsOf(fx.tenantA);
    const s = await summary(fx.tenantA);
    const js = summarizeBalance(months, currentMonthKey());
    expect({
      totalOutstanding: Number(s.total_outstanding),
      overdueMonths: s.overdue_months,
      notYetDue: Number(s.not_yet_due),
    }).toEqual(js);
    const ended = months.filter((m) => m.period_month < currentMonthKey());
    expect(s.ended_months).toBe(ended.length);
    expect(s.paid_ended_months).toBe(1); // January only; February is partly paid
    expect(s.overdue_months).toBe(ended.length - 1);
    expect(Number(s.not_yet_due)).toBeGreaterThan(0);
  });

  it("is all zeros for a tenant without months, and nothing for anyone but the owner", async () => {
    await db.query(`delete from rent_periods where tenant_id = $1`, [fx.tenantA2]);
    expect(await summary(fx.tenantA2)).toEqual({
      total_outstanding: 0,
      overdue_months: 0,
      not_yet_due: 0,
      ended_months: 0,
      paid_ended_months: 0,
      can_stop_rent_tracking: false,
    });
    expect(await summary(fx.tenantA, owner(OWNER_B))).toMatchObject({ total_outstanding: 0, ended_months: 0 });
    expect(await errorCode(summary(fx.tenantA, { role: "anon" } as unknown as Role))).toBe("42501");
  });

  it("allows stopping tracking only for a tracked government tenant with nothing recorded", async () => {
    const [{ id }] = await as<{ id: string }>(
      owner(OWNER_A),
      `select create_tenant('Block Office', null, null, 'both', 20000, '2026-01-01', array['AC-T1-G04'], null, null,
         'government', true) as id`
    );
    await as(service, `select ensure_rent_periods($1::uuid[], '2026-03-01')`, [[id]]);
    expect((await summary(id)).can_stop_rent_tracking).toBe(true);
    expect((await summary(fx.tenantA)).can_stop_rent_tracking).toBe(false); // an individual
    const [first] = (await db.query<{ id: string }>(`select id from rent_periods where tenant_id = $1 order by period_month limit 1`, [id]))
      .rows;
    await createPayment(owner(OWNER_A), { tenant: id, amount: 20000, allocations: [{ rent_period_id: first.id, amount: 20000 }] });
    expect((await summary(id)).can_stop_rent_tracking).toBe(false);
    // The same rule stop_rent_tracking enforces.
    await confirmPin("stop_tracking", id);
    expect(await errorCode(as(owner(OWNER_A), `select stop_rent_tracking($1)`, [id]))).toBe("BBK09");
  });
});

describe("statement timeouts (0023)", () => {
  it("caps how long one query from the API roles may run", async () => {
    const { rows } = await db.query<{ rolname: string; rolconfig: string[] }>(
      `select rolname, rolconfig from pg_roles where rolname in ('anon', 'authenticated') order by rolname`
    );
    expect(rows).toEqual([
      { rolname: "anon", rolconfig: ["statement_timeout=3s"] },
      { rolname: "authenticated", rolconfig: ["statement_timeout=5s"] },
    ]);
  });
});

describe("app_drizzle login (0027)", () => {
  /**
   * Runs the statements in order with app_drizzle as the session user, as a
   * pooler connection would be, returning the last one's rows.
   */
  async function asLogin(...statements: string[]): Promise<unknown[]> {
    await db.exec(`set session authorization app_drizzle`);
    try {
      let rows: unknown[] = [];
      for (const statement of statements) rows = (await db.query(statement)).rows;
      return rows;
    } finally {
      // PGlite's RESET SESSION AUTHORIZATION keeps app_drizzle; name the test's own user instead.
      await db.exec(`reset role; set session authorization postgres`);
    }
  }

  it("is a no-inherit login with no password set by the migration and a 5s backstop timeout", async () => {
    const { rows } = await db.query(
      `select r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication,
              a.rolpassword is null as no_password, r.rolconfig
       from pg_roles r join pg_authid a on a.oid = r.oid where r.rolname = 'app_drizzle'`
    );
    expect(rows).toEqual([
      {
        rolcanlogin: true,
        rolinherit: false,
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        no_password: true,
        rolconfig: ["statement_timeout=5s"],
      },
    ]);
  });

  /** 0028 again: the 0027 cases below re-run 0027, which revokes service_role. */
  const regrant0028 = () => db.exec(readFileSync(path.join(MIGRATIONS, "0028_app_drizzle_service_role.sql"), "utf8"));

  it("is a member of authenticated, service_role (0028) and tenant_reader (0033) - and of nothing else", async () => {
    const { rows } = await db.query<{ rolname: string; inherit: boolean }>(
      `select r.rolname, m.inherit_option as inherit from pg_auth_members m join pg_roles r on r.oid = m.roleid
       join pg_roles u on u.oid = m.member where u.rolname = 'app_drizzle' order by r.rolname`
    );
    expect(rows.map((r) => r.rolname)).toEqual(["authenticated", "service_role", "tenant_reader"]);
    // NOINHERIT: it only ever acts as them after switching role.
    expect(rows.every((r) => !r.inherit)).toBe(true);
  });

  it("ends in the same state when the role already existed with other settings", async () => {
    await db.exec(`alter role app_drizzle inherit createdb createrole; grant service_role to app_drizzle;`);
    await db.exec(readFileSync(path.join(MIGRATIONS, "0027_app_drizzle_role.sql"), "utf8"));
    const { rows } = await db.query(
      `select rolinherit, rolcreatedb, rolcreaterole, pg_has_role('app_drizzle', 'service_role', 'MEMBER') as service
       from pg_roles where rolname = 'app_drizzle'`
    );
    expect(rows).toEqual([{ rolinherit: false, rolcreatedb: false, rolcreaterole: false, service: false }]);
    await regrant0028();
  });

  it("runs as a role that isn't a superuser, like Supabase's postgres in the SQL editor", async () => {
    // What Supabase's postgres has: CREATEROLE/CREATEDB, admin of the API roles
    // and of the roles it created, but not SUPERUSER.
    // As before 0028: a revoke only drops grants its own role made (Postgres 16+),
    // and here 0028 was granted by the test's superuser, not the migrator.
    await db.exec(`
      revoke service_role from app_drizzle;
      create role migrator_0027 createrole createdb;
      grant authenticated, service_role to migrator_0027 with admin option;
      grant app_drizzle to migrator_0027 with admin option, inherit false, set false;
      set role migrator_0027;
      grant service_role to app_drizzle;
    `);
    try {
      await db.exec(readFileSync(path.join(MIGRATIONS, "0027_app_drizzle_role.sql"), "utf8"));
      await db.exec(`reset role`);
      const { rows } = await db.query(
        `select rolinherit, rolsuper, rolbypassrls, pg_has_role('app_drizzle', 'authenticated', 'MEMBER') as owner,
                pg_has_role('app_drizzle', 'service_role', 'MEMBER') as service
         from pg_roles where rolname = 'app_drizzle'`
      );
      expect(rows).toEqual([{ rolinherit: false, rolsuper: false, rolbypassrls: false, owner: true, service: false }]);
    } finally {
      // Never leave the test role behind for the 0027 cases that follow.
      await db.exec(`reset role; drop owned by migrator_0027; drop role migrator_0027`);
      await regrant0028();
    }
  });

  it("refuses a role that has BYPASSRLS, which only a superuser can remove", async () => {
    await db.exec(`alter role app_drizzle bypassrls`);
    try {
      await expect(db.exec(readFileSync(path.join(MIGRATIONS, "0027_app_drizzle_role.sql"), "utf8"))).rejects.toThrow(
        /SUPERUSER, REPLICATION or BYPASSRLS/
      );
    } finally {
      await db.exec(`alter role app_drizzle nobypassrls`);
    }
  });

  it("can read and run nothing before switching role", async () => {
    expect(await errorCode(asLogin(`select count(*) from tenants`))).toBe("42501");
    expect(await errorCode(asLogin(`select count(*) from payments`))).toBe("42501");
    expect(await errorCode(asLogin(`select tenant_account_summary('${fx.tenantA}')`))).toBe("42501");
  });

  it("0028 runs as a role that isn't a superuser, and again, granting set but never inherit", async () => {
    // From scratch, as on a project where postgres grants it: drop the test superuser's grant first.
    await db.exec(`
      revoke service_role from app_drizzle;
      create role migrator_0028 createrole;
      grant service_role to migrator_0028 with admin option;
      set role migrator_0028;
    `);
    try {
      await regrant0028();
      await regrant0028();
      await db.exec(`reset role`);
      const { rows } = await db.query(
        `select g.rolname as grantor, m.inherit_option, m.set_option, m.admin_option
         from pg_auth_members m
         join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member join pg_roles g on g.oid = m.grantor
         where r.rolname = 'service_role' and u.rolname = 'app_drizzle'`
      );
      expect(rows).toEqual([{ grantor: "migrator_0028", inherit_option: false, set_option: true, admin_option: false }]);
    } finally {
      await db.exec(`reset role; revoke service_role from app_drizzle granted by migrator_0028`);
      await db.exec(`drop owned by migrator_0028; drop role migrator_0028`);
      await regrant0028();
    }
  });

  it("counts rate-limit hits as service_role (0028), the first system method on Drizzle", async () => {
    const hits = (await asLogin(
      `select set_config('role', 'service_role', false)`,
      `select hit_rate_limit('test:0028', 1, 60) as ok`
    )) as { ok: boolean }[];
    expect(hits).toEqual([{ ok: true }]);
    // ...and still can't touch the table as itself.
    expect(await errorCode(asLogin(`select count(*) from rate_limits`))).toBe("42501");
  });

  it("can switch to authenticated (then RLS applies) or service_role, never postgres or anon", async () => {
    await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [OWNER_A]);
    // Like inScope(): the switch is its own statement, then the query runs as that role.
    const [owner] = (await asLogin(
      `select set_config('role', 'authenticated', false)`,
      `select count(*)::int as n, is_app_owner() as is_owner from tenants`
    )) as { n: number; is_owner: boolean }[];
    expect(owner).toMatchObject({ n: 2, is_owner: true });
    await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
    // service_role since 0028 (above); never the schema owner or anon.
    for (const other of ["postgres", "anon"]) {
      expect(await errorCode(asLogin(`set role ${other}`))).toBe("42501");
    }
  });
});

describe("payments_page (0026)", () => {
  type Row = { receipt_no: string; payment_date: string; tenant_name: string; mode: string; amount: number; months_text: string; note: string };
  type Page = {
    rows: Row[];
    total: number;
    all: number;
    page: number;
    totals: { amount: number; count: number; by_mode: Record<string, number> };
  };
  const payments = async (args: Record<string, unknown> = {}, who: Role = owner(OWNER_A)) => {
    const full = { from: "2026-03-01", to: "2026-03-31", ...args };
    const names = Object.keys(full);
    const named = names.map((n, i) => `p_${n} => $${i + 1}`).join(", ");
    const [row] = await as<{ v: Page }>(who, `select payments_page(${named}) as v`, names.map((n) => full[n as keyof typeof full]));
    return row.v;
  };
  const pay = (date: string, mode: string, amount: number, period: string, note: string | null = null, tenant = fx.tenantA) =>
    as(
      owner(OWNER_A),
      `select create_payment(gen_random_uuid(), $1, $2, $3::date, $4, $5, 'sig.png', md5(random()::text),
         now() + interval '14 days', $6::jsonb)`,
      [tenant, amount, date, mode, note, JSON.stringify([{ rent_period_id: period, amount }])]
    );
  const receipts = (p: Page) => p.rows.map((r) => `${r.payment_date} ${r.mode} ${r.amount}`);

  beforeEach(async () => {
    await pay("2026-03-02", "cash", 1000, fx.periods[0].id, "Paid in cash at site");
    await pay("2026-03-10", "upi", 2000, fx.periods[0].id, "Paid via UPI");
    await pay("2026-03-20", "bank_transfer", 3000, fx.periods[1].id);
    await pay("2026-03-25", "cheque", 500, fx.otherTenantPeriod, null, fx.tenantA2);
    await pay("2026-04-01", "cash", 700, fx.periods[2].id);
  });

  it("labels modes exactly as the app does", async () => {
    // The frozen function predates set_off (0032, A22), which it calls Other; never edit the rollback script.
    for (const [mode, label] of Object.entries(PAYMENT_MODE_LABELS).filter(([m]) => m !== "set_off")) {
      expect((await as<{ v: string }>(owner(OWNER_A), `select payment_mode_label($1) as v`, [mode]))[0].v).toBe(label);
    }
  });

  it("lists payments by the day received, newest first, with totals per mode", async () => {
    const page = await payments();
    expect(receipts(page)).toEqual([
      "2026-03-25 cheque 500",
      "2026-03-20 bank_transfer 3000",
      "2026-03-10 upi 2000",
      "2026-03-02 cash 1000",
    ]);
    expect(page).toMatchObject({ total: 4, all: 4, page: 0 });
    expect(page.totals).toEqual({
      amount: 6500,
      count: 4,
      by_mode: { cash: 1000, upi: 2000, bank_transfer: 3000, cheque: 500, other: 0 },
    });
    expect(page.rows[3]).toMatchObject({ tenant_name: "Asha", months_text: "January 2026", note: "Paid in cash at site" });
    expect(receipts(await payments({ from: "2026-03-10", to: "2026-03-20" }))).toEqual([
      "2026-03-20 bank_transfer 3000",
      "2026-03-10 upi 2000",
    ]);
  });

  it("searches and filters what the table shows, and the totals follow", async () => {
    const upi = await payments({ search: "via upi" });
    expect(receipts(upi)).toEqual(["2026-03-10 upi 2000"]);
    expect(upi.totals).toMatchObject({ amount: 2000, count: 1, by_mode: { upi: 2000, cash: 0 } });
    expect((await payments({ search: "bimal" })).total).toBe(1);
    expect((await payments({ search: "10/03/2026" })).total).toBe(1);
    expect((await payments({ search: "%" })).total).toBe(0);
    const filters = JSON.stringify([
      { field: "mode", operator: "equals", value: "Cash" },
      { field: "mode", operator: "equals", value: "UPI" },
    ]);
    const either = await payments({ filters, logic: "or" });
    expect(either).toMatchObject({ total: 2, all: 4, totals: { amount: 3000 } });
    const months = JSON.stringify([{ field: "months", operator: "contains", value: "february" }]);
    expect(receipts(await payments({ filters: months }))).toEqual(["2026-03-20 bank_transfer 3000"]);
  });

  it("sorts any column and clamps the page", async () => {
    expect((await payments({ sort: "amount", dir: "asc" })).rows.map((r) => r.amount)).toEqual([500, 1000, 2000, 3000]);
    expect((await payments({ sort: "tenant_name", dir: "desc" })).rows[0].tenant_name).toBe("Bimal");
    expect((await payments({ sort: "mode", dir: "asc" })).rows[0].mode).toBe("bank_transfer");
    const last = await payments({ page: 9, page_size: 10 });
    expect(last.page).toBe(0);
  });

  it("refuses a bad query, shows nothing to anyone but the owner, and nothing to anon", async () => {
    expect(await errorCode(payments({ sort: "note" }))).toBe("BBK00");
    expect(await errorCode(payments({ from: "2026-03-31", to: "2026-03-01" }))).toBe("BBK00");
    expect(await errorCode(payments({ from: "2024-01-01", to: "2026-03-31" }))).toBe("BBK00");
    expect(await payments({}, owner(OWNER_B))).toMatchObject({ rows: [], total: 0, all: 0 });
    expect(await errorCode(payments({}, { role: "anon" } as unknown as Role))).toBe("42501");
  });
});

describe("dropping the replaced functions (0029)", () => {
  /** The functions the Drizzle adapter replaced (A19): 0029 drops them all. */
  const DROPPED = [
    "payments_page", "payments_matching", "payments_rows",
    "billing_page", "billing_totals", "billing_matching", "billing_rows",
    "tenant_ledger_page", "tenant_ledger_matching", "tenant_ledger_rows",
    "tenant_months_page", "tenant_months_matching", "tenant_month_rows",
    "audit_history_page", "audit_matches", "audit_field",
    "grid_check", "grid_row_matches", "grid_words", "grid_active_filters",
    "audit_text_matches", "like_escape", "period_display_status", "status_label", "payment_mode_label",
    "tenant_placement_now", "tenant_account_summary", "app_current_month",
    "hit_rate_limit", "prune_rate_limits",
  ];
  /** What stays in Postgres (A19), allocation_rows included: create_payment / create_adjustment use it. */
  const KEPT = [
    "allocation_rows", "create_payment", "create_adjustment", "next_receipt_no", "correct_rent",
    "create_tenant", "update_tenant", "move_out_tenant", "correct_paid_through",
    "start_rent_tracking", "stop_rent_tracking", "ensure_rent_periods", "rent_for_month",
    "acknowledge_payment", "acknowledge_adjustment", "log_event", "is_app_owner",
    "audit_describe", "audit_row_change", "audit_log_fill_text",
  ];
  const present = async (fresh: PGlite, names: string[]) =>
    (
      await fresh.query<{ proname: string }>(
        `select distinct proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and proname = any($1::text[]) order by 1`,
        [names]
      )
    ).rows.map((r) => r.proname);

  it("leaves none of them, keeps what stays, and can run again", async () => {
    const fresh = await createMigratedDb();
    try {
      expect(await present(fresh, DROPPED)).toEqual([]);
      expect(await present(fresh, KEPT)).toEqual([...KEPT].sort());
      await fresh.exec(readFileSync(path.join(MIGRATIONS, "0029_drop_replaced_functions.sql"), "utf8"));
      expect(await present(fresh, DROPPED)).toEqual([]);
    } finally {
      await fresh.close();
    }
  });

  it("leaves no remaining function, view or policy naming a dropped one", async () => {
    // PL/pgSQL bodies are only checked when they run, so a stale call would
    // otherwise surface in production first.
    const fresh = await createMigratedDb();
    try {
      const calls = new RegExp(`\\b(${DROPPED.join("|")})\\s*[(]`);
      const { rows: fns } = await fresh.query<{ name: string; def: string }>(
        `select p.proname as name, pg_get_functiondef(p.oid) as def from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prokind = 'f'`
      );
      const { rows: views } = await fresh.query<{ name: string; def: string }>(
        `select viewname as name, definition as def from pg_views where schemaname = 'public'`
      );
      const { rows: policies } = await fresh.query<{ name: string; def: string }>(
        `select policyname as name, coalesce(qual, '') || ' ' || coalesce(with_check, '') as def from pg_policies`
      );
      const naming = [...fns, ...views, ...policies].filter((r) => calls.test(r.def)).map((r) => r.name);
      expect(naming).toEqual([]);
      expect(fns.length).toBeGreaterThan(KEPT.length);
    } finally {
      await fresh.close();
    }
  });

  it("is undone by its rollback script: the same definitions and grants as 0028 left", async () => {
    const snapshot = async (pg: PGlite) =>
      (
        await pg.query<{ sig: string; def: string; acl: string | null }>(
          `select p.oid::regprocedure::text as sig, pg_get_functiondef(p.oid) as def, p.proacl::text as acl
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname = any($1::text[]) order by 1`,
          [DROPPED]
        )
      ).rows;
    const before = await createMigratedDb({ through: "0028" });
    const restored = await createMigratedDb();
    try {
      await restored.exec(readFileSync(ORACLES, "utf8"));
      const expected = await snapshot(before);
      expect(expected.map((r) => r.sig.replace(/\(.*/, "")).sort()).toEqual([...DROPPED].sort());
      expect(await snapshot(restored)).toEqual(expected);
    } finally {
      await before.close();
      await restored.close();
    }
  });
});

describe("maintenance expenses (0031)", () => {
  const ID = "00000000-0000-4000-8000-0000000000e1";
  const anon = { role: "anon" } as unknown as Role;
  type Args = { id?: string; date?: string; amount?: number; category?: string; units?: string[] | null; vendor?: string | null };
  const args = (a: Args) => [
    a.id ?? ID,
    a.date ?? "2026-03-05",
    a.amount ?? 1000,
    a.category ?? "plumbing",
    "Tap repair",
    a.vendor === undefined ? "Ramesh" : a.vendor,
    null,
    a.units === undefined ? ["AC-T1-G03", "AC-T1-G01", "AC-T1-G02"] : a.units,
  ];
  const CALL = `($1::uuid, $2::date, $3::numeric, $4::text, $5::text, $6::text, $7::text, $8::text[])`;
  const create = (who: Role, a: Args = {}) => as(who, `select create_maintenance_expense${CALL}`, args(a));
  const update = (who: Role, a: Args = {}) => as(who, `select update_maintenance_expense${CALL}`, args(a));
  const shares = async (id = ID) =>
    (
      await as<{ unit_code: string; share: string }>(
        owner(OWNER_A),
        `select unit_code, share_amount::text as share from maintenance_expense_units where expense_id = $1 order by unit_code`,
        [id]
      )
    ).map((r) => ({ unitCode: r.unit_code, share: Number(r.share) }));

  it("splits the amount equally, the odd paise to the first houses, as splitEqually does", async () => {
    await create(owner(OWNER_A));
    expect(await shares()).toEqual(splitEqually(1000, ["AC-T1-G01", "AC-T1-G02", "AC-T1-G03"]));
    expect((await shares()).map((s) => s.share)).toEqual([333.34, 333.33, 333.33]);
    for (const [amount, n] of [
      [0.05, 6],
      [777.77, 4],
    ] as const) {
      const id = `00000000-0000-4000-8000-00000000${String(n).padStart(4, "0")}`;
      const units = Array.from({ length: n }, (_, i) => `AC-T1-G0${i + 1}`);
      await create(owner(OWNER_A), { id, amount, units });
      expect(await shares(id)).toEqual(splitEqually(amount, units));
    }
  });

  it("records an expense on no house, and an edit can drop every house (0042); its rollback refuses none again", async () => {
    await create(owner(OWNER_A), { units: [] });
    expect(await shares()).toEqual([]);
    await update(owner(OWNER_A), { units: ["AC-T1-G01", "AC-T1-G02"] });
    expect((await shares()).map((s) => s.share)).toEqual([500, 500]);
    await update(owner(OWNER_A), { units: [] });
    expect(await shares()).toEqual([]);
    const [{ amount }] = await as<{ amount: string }>(owner(OWNER_A), `select amount::text from maintenance_expenses where id = $1`, [ID]);
    expect(amount).toBe("1000.00");

    const fresh = await createMigratedDb();
    try {
      const rollback = readFileSync(path.resolve(__dirname, "../supabase/rollback/0042_maintenance_houses_optional.sql"), "utf8");
      await fresh.exec(rollback);
      const refused = await fresh.query(`select assert_maintenance_units('{}'::text[], null)`).then(
        () => "ok",
        (err: { code?: string }) => err.code
      );
      expect(refused).toBe("BBK00");
    } finally {
      await fresh.close();
    }
  });

  it("refuses a null house list, a repeated, unknown or retired house, a bad amount and a bad category", async () => {
    expect(await errorCode(create(owner(OWNER_A), { units: null }))).toBe("BBK00");
    expect(await errorCode(create(owner(OWNER_A), { units: ["AC-T1-G01", "AC-T1-G01"] }))).toBe("BBK00");
    expect(await errorCode(create(owner(OWNER_A), { units: ["AC-T1-G99"] }))).toBe("BBK00");
    await db.exec(`update units set is_active = false where unit_code = 'AC-T1-G06'`);
    expect(await errorCode(create(owner(OWNER_A), { units: ["AC-T1-G06"] }))).toBe("BBK00");
    expect(await errorCode(create(owner(OWNER_A), { amount: 0 }))).toBe("BBK00");
    expect(await errorCode(create(owner(OWNER_A), { category: "garden" }))).toBe("23514");
    expect(await errorCode(create(owner(OWNER_A), { vendor: " padded" }))).toBe("23514");
    const [{ n }] = await as<{ n: number }>(owner(OWNER_A), `select count(*)::int as n from maintenance_expenses`);
    expect(n).toBe(0);
  });

  it("edits the fields and houses, re-splitting; a retired house already on it may stay", async () => {
    await create(owner(OWNER_A));
    await db.exec(`update units set is_active = false where unit_code = 'AC-T1-G01'`);
    await update(owner(OWNER_A), { amount: 500, units: ["AC-T1-G01", "AC-T1-G04"], category: "painting" });
    expect(await shares()).toEqual([
      { unitCode: "AC-T1-G01", share: 250 },
      { unitCode: "AC-T1-G04", share: 250 },
    ]);
    const [row] = await as<{ amount: string; category: string }>(
      owner(OWNER_A),
      `select amount::text, category from maintenance_expenses where id = $1`,
      [ID]
    );
    expect(row).toEqual({ amount: "500.00", category: "painting" });
    expect(await errorCode(update(owner(OWNER_A), { units: ["AC-T1-G01", "AC-T1-G06"] }))).toBe("ok");
    await db.exec(`update units set is_active = false where unit_code = 'AC-T1-G05'`);
    expect(await errorCode(update(owner(OWNER_A), { units: ["AC-T1-G05"] }))).toBe("BBK00");
    expect(await errorCode(update(owner(OWNER_A), { id: "00000000-0000-4000-8000-000000000999" }))).toBe("BBK04");
  });

  it("voids once, with a reason; a voided expense can't be edited", async () => {
    await create(owner(OWNER_A));
    const voidIt = (reason: string, id = ID) => as(owner(OWNER_A), `select void_maintenance_expense($1, $2)`, [id, reason]);
    expect(await errorCode(voidIt(""))).toBe("23514");
    await voidIt("Entered twice");
    expect(await errorCode(voidIt("Again"))).toBe("BBK09");
    expect(await errorCode(voidIt("x", "00000000-0000-4000-8000-000000000999"))).toBe("BBK04");
    expect(await errorCode(update(owner(OWNER_A)))).toBe("BBK09");
    const [row] = await as<{ void_reason: string; voided: boolean }>(
      owner(OWNER_A),
      `select void_reason, voided_at is not null as voided from maintenance_expenses where id = $1`,
      [ID]
    );
    expect(row).toEqual({ void_reason: "Entered twice", voided: true });
  });

  it("is written only through the functions; tags and files are owner writes kept in the expense's folder", async () => {
    await create(owner(OWNER_A));
    expect(
      await errorCode(
        as(
          owner(OWNER_A),
          `insert into maintenance_expenses (expense_date, amount, category, description) values ('2026-03-01', 1, 'other', 'x')`
        )
      )
    ).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `update maintenance_expenses set amount = 1`))).toBe("42501");
    expect(await errorCode(as(owner(OWNER_A), `delete from maintenance_expense_units`))).toBe("42501");

    const tag = (name: string) =>
      as(owner(OWNER_A), `insert into maintenance_expense_tags (expense_id, name) values ($1, $2)`, [ID, name]);
    await tag("Padma");
    expect(await errorCode(tag("PADMA"))).toBe("23505");
    const file = (path: string) =>
      as(
        owner(OWNER_A),
        `insert into maintenance_files (expense_id, storage_path, file_name, content_type, size_bytes)
         values ($1, $2, 'bill.pdf', 'application/pdf', 10)`,
        [ID, path]
      );
    expect(await errorCode(file(`maintenance/${ID}/files/1-bill.pdf`))).toBe("ok");
    expect(await errorCode(file(`maintenance/${ID}/files/`))).toBe("23514");
    expect(await errorCode(file(`tenants/${ID}/files/1-bill.pdf`))).toBe("23514");
    expect(await errorCode(as(owner(OWNER_A), `update maintenance_files set file_name = 'x'`))).toBe("42501");
    await as(owner(OWNER_A), `delete from maintenance_files where expense_id = $1`, [ID]);
  });

  it("shows another account nothing and lets it change nothing", async () => {
    await create(owner(OWNER_A));
    expect(await errorCode(create(owner(OWNER_B), { id: "00000000-0000-4000-8000-0000000000e2" }))).toBe("BBK04");
    expect(await errorCode(update(owner(OWNER_B)))).toBe("BBK04");
    expect(await errorCode(as(owner(OWNER_B), `select void_maintenance_expense($1, 'nope')`, [ID]))).toBe("BBK04");
    for (const table of ["maintenance_expenses", "maintenance_expense_units", "maintenance_expense_tags", "maintenance_files"]) {
      expect(await as(owner(OWNER_B), `select * from ${table}`)).toEqual([]);
      expect(await errorCode(as(anon, `select * from ${table}`))).toBe("42501");
    }
    expect(await errorCode(as(anon, `select create_maintenance_expense${CALL}`, args({})))).toBe("42501");
  });

  it("logs every change under the expense, each house in its own history", async () => {
    await db.exec(`truncate audit_log`);
    await create(owner(OWNER_A), { units: ["AC-T1-G01", "AC-T1-G02"] });
    await update(owner(OWNER_A), { amount: 600, units: ["AC-T1-G02", "AC-T1-G03"] });
    await as(owner(OWNER_A), `select void_maintenance_expense($1, 'Entered twice')`, [ID]);
    const rows = (
      await db.query<{ action: string; entity_id: string; unit_code: string | null; property_code: string | null; details: string }>(
        `select action, entity_id, unit_code, property_code, details from audit_log order by id`
      )
    ).rows;
    expect(rows.every((r) => r.entity_id === ID)).toBe(true);
    expect(rows.map((r) => r.action)).toEqual([
      "maintenance.recorded",
      "maintenance.house_added",
      "maintenance.house_added",
      "maintenance.updated",
      "maintenance.house_removed",
      "maintenance.share_changed",
      "maintenance.house_added",
      "maintenance.voided",
    ]);
    expect(rows[0].details).toBe("For: Tap repair · Category: Plumbing · Spent on: 05/03/2026 · Amount: ₹1,000.00 · Paid to: Ramesh");
    expect(rows[1]).toMatchObject({ unit_code: "AC-T1-G01", property_code: "AC-T1", details: "House: AC-T1-G01 · Share: ₹500.00" });
    expect(rows[3].details).toBe("Amount: ₹1,000.00 → ₹600.00");
    expect(rows[5].details).toBe("Share: ₹500.00 → ₹300.00");
    expect(rows[7].details).toBe("Reason: Entered twice");
  });
});

describe("set-off payments (0032)", () => {
  const pay = (mode: string) =>
    as(
      owner(OWNER_A),
      `select create_payment(gen_random_uuid(), $1, 1200, '2026-03-05', $2, 'Paint bought from the shop', 'sig.png',
         md5(random()::text), now() + interval '14 days', $3::jsonb)`,
      [fx.tenantA, mode, JSON.stringify([{ rent_period_id: fx.periods[0].id, amount: 1200 }])]
    );

  it("takes set_off like any mode: it pays the rent month", async () => {
    expect(await errorCode(pay("set_off"))).toBe("ok");
    expect(await allocated(fx.periods[0].id)).toBe(1200);
    expect(await errorCode(pay("barter"))).toBe("23514");
  });

  it("can pay for one maintenance expense, up to its amount; nothing else can", async () => {
    await pay("set_off");
    const setOff = await latestPaymentId();
    await pay("cash");
    const cash = await latestPaymentId();
    const expense = (id: string, amount: number, paymentId: string) =>
      as(
        owner(OWNER_A),
        `select create_maintenance_expense($1::uuid, '2026-03-05', $2::numeric, 'painting', 'Paint', null, null,
           array['AC-T1-G01'], $3::uuid)`,
        [id, amount, paymentId]
      );
    const E1 = "00000000-0000-4000-8000-0000000000f1";
    const E2 = "00000000-0000-4000-8000-0000000000f2";
    expect(await errorCode(expense(E1, 1200, cash))).toBe("BBK00");
    expect(await errorCode(expense(E1, 1200.01, setOff))).toBe("BBK00");
    expect(await errorCode(expense(E1, 1200, setOff))).toBe("ok");
    expect(await errorCode(expense(E2, 100, setOff))).toBe("BBK09");
    // Edited, it stays within the set-off.
    const edit = (amount: number) =>
      as(
        owner(OWNER_A),
        `select update_maintenance_expense($1::uuid, '2026-03-05', $2::numeric, 'painting', 'Paint', null, null,
           array['AC-T1-G01'])`,
        [E1, amount]
      );
    expect(await errorCode(edit(1200.01))).toBe("BBK00");
    expect(await errorCode(edit(1000))).toBe("ok");
    // A voided expense frees the set-off; the link itself never changes.
    await as(owner(OWNER_A), `select void_maintenance_expense($1, 'Wrong house')`, [E1]);
    expect(await errorCode(expense(E2, 1200, setOff))).toBe("ok");
    expect(
      await errorCode(db.query(`update maintenance_expenses set settled_by_payment_id = null where id = $1`, [E2]))
    ).toBe("BBK00");
  });

  it("labels it in the history", async () => {
    await db.exec(`truncate audit_log`);
    await pay("set_off");
    const { rows } = await db.query<{ details: string }>(`select details from audit_log where action = 'payment.recorded'`);
    expect(rows[0].details).toContain("Mode: Set-off (deducted by tenant)");
  });
});

describe("tenant portal (0033)", () => {
  /** Runs `sql` as tenant_reader for `tenantId`, as inScope() does for a signed-in tenant. */
  async function asTenant<T = Record<string, unknown>>(tenantId: string, sql: string, params: unknown[] = []): Promise<T[]> {
    await db.query(`select set_config('app.tenant_id', $1, false), set_config('request.jwt.claim.sub', '', false)`, [tenantId]);
    await db.exec(`set role tenant_reader`);
    try {
      return (await db.query<T>(sql, params)).rows;
    } finally {
      await db.exec(`reset role`);
      await db.query(`select set_config('app.tenant_id', '', false)`);
    }
  }

  async function payFor(tenantId: string, periodId: string) {
    await createPayment(owner(OWNER_A), { tenant: tenantId, amount: 100, allocations: [{ rent_period_id: periodId, amount: 100 }] });
    return latestPaymentId();
  }

  it("shows a tenant their own rows and nobody else's", async () => {
    const mine = await payFor(fx.tenantA, fx.periods[0].id);
    await payFor(fx.tenantA2, fx.otherTenantPeriod);
    await db.query(
      `insert into payment_proofs (payment_id, storage_path, file_name, content_type, size_bytes)
       select id, 'payments/' || tenant_id || '/' || id || '/proofs/a.png', 'a.png', 'image/png', 1 from payments`
    );

    expect(await asTenant(fx.tenantA, `select id from tenants`)).toEqual([{ id: fx.tenantA }]);
    const periods = await asTenant<{ tenant_id: string }>(fx.tenantA, `select tenant_id from rent_periods`);
    expect(periods.length).toBe(3);
    expect(periods.every((p) => p.tenant_id === fx.tenantA)).toBe(true);
    expect(await asTenant(fx.tenantA, `select id from payments`)).toEqual([{ id: mine }]);
    expect(await asTenant(fx.tenantA, `select payment_id from payment_proofs`)).toEqual([{ payment_id: mine }]);
    expect(await asTenant(fx.tenantA, `select unit_code from tenant_units`)).toEqual([{ unit_code: "AC-T1-G01" }]);
    expect(await asTenant(fx.tenantA, `select unit_code from units`)).toEqual([{ unit_code: "AC-T1-G01" }]);
    expect(await asTenant(fx.tenantA, `select property_code from properties`)).toEqual([{ property_code: "AC-T1" }]);
    expect(await asTenant(fx.tenantA, `select tenant_id from unit_occupancy`)).toEqual([{ tenant_id: fx.tenantA }]);
    expect(await asTenant(fx.tenantA, `select count(*)::int as n from tenant_rent_rates`)).toEqual([{ n: 1 }]);
    // Another tenant's id in the query changes nothing: RLS decides.
    expect(await asTenant(fx.tenantA, `select id from tenants where id = $1`, [fx.tenantA2])).toEqual([]);
  });

  it("sees nothing without a tenant set", async () => {
    await db.query(`select set_config('app.tenant_id', '', false)`);
    await db.exec(`set role tenant_reader`);
    try {
      expect((await db.query(`select id from tenants`)).rows).toEqual([]);
      expect((await db.query(`select id from rent_periods`)).rows).toEqual([]);
    } finally {
      await db.exec(`reset role`);
    }
  });

  it("can't read the confirm-link token, signatures or the owner's tags and records", async () => {
    const mine = await payFor(fx.tenantA, fx.periods[0].id);
    await as(owner(OWNER_A), `select set_payment_tags($1, array['Padma'])`, [mine]).catch(() => undefined);
    for (const column of ["token_hash", "owner_signature_path", "pdf_path", "recorded_by"]) {
      expect(await errorCode(asTenant(fx.tenantA, `select ${column} from payments`)), column).toBe("42501");
    }
    expect(await errorCode(asTenant(fx.tenantA, `select * from payments`))).toBe("42501");
    expect(await asTenant(fx.tenantA, `select * from payment_record_tags`)).toEqual([]);
    for (const table of ["audit_log", "owner_profile", "tenant_sessions", "maintenance_expenses", "payment_tags", "rate_limits", "app_owner", "locations"]) {
      expect(await errorCode(asTenant(fx.tenantA, `select * from ${table}`)), table).toBe("42501");
    }
  });

  it("can change nothing and run none of the owner's functions", async () => {
    expect(await errorCode(asTenant(fx.tenantA, `update tenants set name = 'x'`))).toBe("42501");
    expect(await errorCode(asTenant(fx.tenantA, `insert into tenant_documents (tenant_id, document_type, storage_path, file_name, content_type, size_bytes) values ($1::uuid, 'x', 'tenants/' || $1::text || '/documents/x', 'x', 'application/pdf', 1)`, [fx.tenantA]))).toBe("42501");
    expect(await errorCode(asTenant(fx.tenantA, `delete from rent_periods`))).toBe("42501");
    expect(
      await errorCode(
        asTenant(
          fx.tenantA,
          `select create_payment(gen_random_uuid(), $1, 100, '2026-03-05', 'cash', null, 'sig.png',
             md5(random()::text), now() + interval '14 days', $2::jsonb)`,
          [fx.tenantA, JSON.stringify([{ rent_period_id: fx.periods[0].id, amount: 100 }])]
        )
      )
    ).not.toBe("ok");
    expect(await errorCode(asTenant(fx.tenantA, `select move_out_tenant($1, '2026-03-31')`, [fx.tenantA]))).not.toBe("ok");
    expect(await errorCode(asTenant(fx.tenantA, `select log_event('receipt.downloaded')`))).toBe("42501");
    expect(await errorCode(asTenant(fx.tenantA, `select ensure_rent_periods(null, '2026-04-01')`))).toBe("42501");
    expect((await db.query(`select name from tenants where id = $1`, [fx.tenantA])).rows).toEqual([{ name: "Asha" }]);
  });

  it("keeps sessions to the service role, and the owner's view of a non-owner unchanged", async () => {
    for (const who of [owner(OWNER_A), owner(OWNER_B)]) {
      expect(await errorCode(as(who, `select * from tenant_sessions`))).toBe("42501");
    }
    await db.exec(`set role anon`);
    try {
      expect(await errorCode(db.query(`select * from tenant_sessions`))).toBe("42501");
    } finally {
      await db.exec(`reset role`);
    }
    await as(service, `insert into tenant_sessions (token_hash, phone, tenant_id, expires_at) values ('h', '+919876543210', $1, now() + interval '7 days')`, [fx.tenantA]);
    expect(await as(service, `select phone from tenant_sessions`)).toEqual([{ phone: "+919876543210" }]);
    // The tenant role's policies give an ordinary signed-in account nothing.
    expect(await as(owner(OWNER_B), `select * from tenants`)).toEqual([]);
  });

  it("refuses a session that ends before it starts, or a malformed phone", async () => {
    expect(
      await errorCode(as(service, `insert into tenant_sessions (token_hash, phone, expires_at) values ('h', '+919876543210', now() - interval '1 day')`))
    ).toBe("23514");
    expect(
      await errorCode(as(service, `insert into tenant_sessions (token_hash, phone, expires_at) values ('h', '98765', now() + interval '1 day')`))
    ).toBe("23514");
  });
});

describe("tenant portal hardening (0034)", () => {
  it("lets tenant_reader run one function and read exactly the portal's tables, nothing else", async () => {
    // Every function in public it may execute, extension functions (btree_gist) aside.
    const { rows: functions } = await db.query<{ fn: string }>(
      `select p.oid::regprocedure::text as fn
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public'
         and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
         and has_function_privilege('tenant_reader', p.oid, 'execute')
       order by 1`
    );
    expect(functions.map((f) => f.fn)).toEqual(["current_tenant_id()"]);

    const { rows: relations } = await db.query<{ rel: string }>(
      `select c.relname as rel
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'v', 'm', 'p')
         and (has_table_privilege('tenant_reader', c.oid, 'select') or has_any_column_privilege('tenant_reader', c.oid, 'select'))
       order by 1`
    );
    expect(relations.map((r) => r.rel)).toEqual([
      "adjustments",
      "app_settings",
      "payment_proofs",
      "payment_record_tags",
      "payments",
      "properties",
      "rent_periods",
      "tenant_documents",
      "tenant_rent_rates",
      "tenant_units",
      "tenants",
      "unit_occupancy",
      "units",
    ]);
    // ...and writes none of them.
    const { rows: writable } = await db.query(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'v', 'p')
         and (has_table_privilege('tenant_reader', c.oid, 'insert, update, delete, truncate')
           or has_any_column_privilege('tenant_reader', c.oid, 'insert, update'))`
    );
    expect(writable).toEqual([]);
  });

  it("hides the confirm-link token, signatures, stored PDF and recorder on every table", async () => {
    const hidden: Record<string, string[]> = {
      payments: ["token_hash", "token_expires_at", "owner_signature_path", "tenant_signature_path", "pdf_path", "otp_verified_at", "recorded_by"],
      adjustments: ["token_hash", "token_expires_at", "owner_signature_path", "tenant_signature_path", "pdf_path", "otp_verified_at", "recorded_by"],
      tenant_units: ["recorded_by"],
      tenant_rent_rates: ["recorded_by"],
      tenant_documents: ["recorded_by"],
      units: ["base_rent"],
    };
    for (const [table, columns] of Object.entries(hidden)) {
      for (const column of columns) {
        const { rows } = await db.query<{ ok: boolean }>(
          `select has_column_privilege('tenant_reader', $1::regclass, $2, 'select') as ok`,
          [table, column]
        );
        expect(rows[0].ok, `${table}.${column}`).toBe(false);
      }
    }
  });

  it("refuses to run over a tenant_reader that could bypass RLS", async () => {
    const run0034 = () => db.exec(readFileSync(path.join(MIGRATIONS, "0034_tenant_portal_hardening.sql"), "utf8"));
    await db.exec(`alter role tenant_reader bypassrls`);
    try {
      await expect(run0034()).rejects.toThrow(/could read every tenant/);
    } finally {
      await db.exec(`alter role tenant_reader nobypassrls`);
    }
    // And runs again cleanly otherwise.
    await run0034();
  });
});

describe("otp_sessions (0035)", () => {
  it("is the service role's only, and refuses a reference that expires before it starts", async () => {
    for (const who of [owner(OWNER_A), owner(OWNER_B)]) {
      expect(await errorCode(as(who, `select * from otp_sessions`))).toBe("42501");
    }
    await db.exec(`set role tenant_reader`);
    try {
      expect(await errorCode(db.query(`select * from otp_sessions`))).toBe("42501");
    } finally {
      await db.exec(`reset role`);
    }
    await as(service, `insert into otp_sessions (key, reference, expires_at) values ('k', 'session-1', now() + interval '15 minutes')`);
    expect(await as(service, `select reference from otp_sessions`)).toEqual([{ reference: "session-1" }]);
    expect(
      await errorCode(as(service, `insert into otp_sessions (key, reference, expires_at) values ('k2', 's', now() - interval '1 minute')`))
    ).toBe("23514");
  });
});

describe("app settings: the date format (0040, D42)", () => {
  const read = (who: Role) => as<{ date_format: string }>(who, `select date_format from app_settings`);
  const save = (who: Role, format: string) =>
    as(
      who,
      `insert into app_settings (singleton, date_format) values (true, $1)
       on conflict (singleton) do update set date_format = excluded.date_format`,
      [format]
    );

  it("has no row until the owner picks a format; the column's default is dd/MMM/yyyy", async () => {
    await db.exec(`delete from app_settings`);
    expect(await read(owner(OWNER_A))).toEqual([]);
    await as(owner(OWNER_A), `insert into app_settings default values`);
    expect(await read(owner(OWNER_A))).toEqual([{ date_format: "DD/MMM/YYYY" }]);
  });

  it("lets the owner save one of the offered formats, and is audited", async () => {
    await db.exec(`delete from app_settings; truncate audit_log`);
    await save(owner(OWNER_A), "DD/MM/YYYY");
    await save(owner(OWNER_A), "YYYY-MM-DD");
    expect(await read(owner(OWNER_A))).toEqual([{ date_format: "YYYY-MM-DD" }]);
    expect(await errorCode(save(owner(OWNER_A), "MM/DD/YYYY"))).toBe("23514");
    const { rows } = await db.query<{ action: string; title: string; details: string }>(
      `select action, title, details from audit_log order by id`
    );
    expect(rows).toEqual([
      { action: "settings.created", title: "Settings changed", details: "Date format: DD/MM/YYYY" },
      { action: "settings.updated", title: "Settings changed", details: "Date format: DD/MM/YYYY → YYYY-MM-DD" },
    ]);
  });

  it("is read by the tenant portal, written by nobody but the owner", async () => {
    await db.exec(`delete from app_settings`);
    await save(owner(OWNER_A), "DD MMM YYYY");
    // Another account sees and changes nothing.
    expect(await read(owner(OWNER_B))).toEqual([]);
    await as(owner(OWNER_B), `update app_settings set date_format = 'DD/MM/YYYY'`);
    expect(await read(owner(OWNER_A))).toEqual([{ date_format: "DD MMM YYYY" }]);
    expect(await errorCode(as(anonRole, `select * from app_settings`))).toBe("42501");
    const asTenant = async (sql: string) => {
      await db.query(`select set_config('app.tenant_id', $1, false)`, [fx.tenantA]);
      await db.exec(`set role tenant_reader`);
      try {
        return (await db.query(sql)).rows;
      } finally {
        await db.exec("reset role");
      }
    };
    expect(await asTenant(`select date_format from app_settings`)).toEqual([{ date_format: "DD MMM YYYY" }]);
    expect(await errorCode(asTenant(`update app_settings set date_format = 'DD/MM/YYYY'`))).toBe("42501");
  });

  it("lets tenants read the date format column only (0041), and its rollbacks undo it", async () => {
    await db.exec(`delete from app_settings`);
    await save(owner(OWNER_A), "DD/MM/YYYY");
    const asTenant = async (sql: string) => {
      await db.query(`select set_config('app.tenant_id', $1, false)`, [fx.tenantA]);
      await db.exec(`set role tenant_reader`);
      try {
        return (await db.query(sql)).rows;
      } finally {
        await db.exec("reset role");
      }
    };
    expect(await asTenant(`select date_format from app_settings`)).toEqual([{ date_format: "DD/MM/YYYY" }]);
    expect(await errorCode(asTenant(`select updated_at from app_settings`))).toBe("42501");
    expect(await errorCode(asTenant(`select * from app_settings`))).toBe("42501");

    const fresh = await createMigratedDb();
    try {
      // Safe to run again.
      await fresh.exec(readFileSync(path.join(MIGRATIONS, "0041_app_settings_hardening.sql"), "utf8"));
      const rollback = (name: string) => readFileSync(path.resolve(__dirname, "../supabase/rollback", name), "utf8");
      await fresh.exec(rollback("0041_app_settings_hardening.sql"));
      const whole = await fresh.query<{ ok: boolean }>(`select has_table_privilege('tenant_reader', 'app_settings', 'select') as ok`);
      expect(whole.rows).toEqual([{ ok: true }]);
      await fresh.exec(rollback("0040_app_settings.sql"));
      expect((await fresh.query<{ t: string | null }>(`select to_regclass('public.app_settings')::text as t`)).rows).toEqual([{ t: null }]);
    } finally {
      await fresh.close();
    }
  });
});

describe("house rents (0036, D39)", () => {
  const rentOf = async (code: string) => {
    const { rows } = await db.query<{ base_rent: string | null }>(`select base_rent from units where unit_code = $1`, [code]);
    return rows[0].base_rent === null ? null : Number(rows[0].base_rent);
  };
  const run0036 = () => db.exec(readFileSync(path.join(MIGRATIONS, "0036_unit_base_rent.sql"), "utf8"));

  it("backfills each house from its current or last tenant, split equally, and runs again cleanly", async () => {
    // Fixture: Asha holds G01 at 5,000, Bimal G02 at 4,000. Chitra takes G03 + G04 at
    // 9,000.01 (the odd paisa to G03); Dev had G05 at 7,000 and moved out; G06 was never let.
    await createTenant(OWNER_A, { name: "Chitra", rent: 9000.01, leaseStart: "2026-01-01", units: ["AC-T1-G04", "AC-T1-G03"] });
    const dev = await createTenant(OWNER_A, { name: "Dev", rent: 7000, leaseStart: "2025-01-01", units: ["AC-T1-G05"] });
    await confirmPin("move_out", dev);
    await as(owner(OWNER_A), `select move_out_tenant($1, '2025-06-30')`, [dev]);
    await db.exec(`update units set base_rent = 1234 where unit_code = 'AC-T1-G06'`);
    await db.exec(`update units set base_rent = null where unit_code <> 'AC-T1-G06'`);

    await run0036();
    const rents = await Promise.all(["G01", "G02", "G03", "G04", "G05"].map((h) => rentOf(`AC-T1-${h}`)));
    expect(rents).toEqual([5000, 4000, 4500.01, 4500, 7000]);
    // A house that already has a rent keeps it (here: one never let, set by hand).
    expect(await rentOf("AC-T1-G06")).toBe(1234);
    expect(splitEqually(9000.01, ["AC-T1-G03", "AC-T1-G04"]).map((h) => h.share)).toEqual([4500.01, 4500]);
  });

  it("is the owner's to set, above zero; another account changes nothing", async () => {
    await as(owner(OWNER_A), `update units set base_rent = 6500 where unit_code = 'AC-T1-G06'`);
    expect(await rentOf("AC-T1-G06")).toBe(6500);
    expect(await errorCode(as(owner(OWNER_A), `update units set base_rent = 0 where unit_code = 'AC-T1-G06'`))).toBe("23514");
    await as(owner(OWNER_B), `update units set base_rent = 1 where unit_code = 'AC-T1-G06'`);
    expect(await rentOf("AC-T1-G06")).toBe(6500);
  });

  it("is written in the house's history as House rent", async () => {
    await db.exec(`update units set base_rent = 5000 where unit_code = 'AC-T1-G01'`);
    await db.exec(`truncate audit_log`);
    await as(owner(OWNER_A), `update units set base_rent = 6000 where unit_code = 'AC-T1-G01'`);
    const { rows } = await db.query<{ title: string; details: string }>(`select title, details from audit_log`);
    expect(rows).toEqual([{ title: "House details changed", details: `House rent: ${formatMoney(5000)} → ${formatMoney(6000)}` }]);
  });
});
