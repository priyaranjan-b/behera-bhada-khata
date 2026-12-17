import * as z from "zod";
import { isDateKey } from "@/lib/dates";
import { AUDIT_CATEGORIES, AUDIT_TABLE_FILTER_FIELDS, AUDIT_TABLE_SORT_FIELDS } from "@/lib/domain/audit";
import { FILTER_LOGICS, GRID_OPERATORS, SORT_DIRECTIONS, type SortDirection } from "@/lib/domain/gridQuery";
import {
  BILLING_FILTER_FIELDS,
  BILLING_SHOWS,
  BILLING_SORT_FIELDS,
  TENANT_MONTH_FILTER_FIELDS,
  TENANT_MONTH_SHOWS,
  TENANT_MONTH_SORT_FIELDS,
} from "@/lib/domain/billing";
import { MAINTENANCE_FILTER_FIELDS, MAINTENANCE_SORT_FIELDS } from "@/lib/domain/maintenance";
import { LEDGER_FILTER_FIELDS, LEDGER_SHOWS, LEDGER_SORT_FIELDS } from "@/lib/domain/tenantLedger";
import { normalizePhone } from "@/lib/domain/phone";
import { PAYMENTS_FILTER_FIELDS, PAYMENTS_SORT_FIELDS } from "@/lib/domain/payments";
import {
  DISPLAY_DATE_FORMATS,
  MAINTENANCE_CATEGORIES,
  PAID_DIRECT_VIEWS,
  PAYMENT_MODES,
  PREFERRED_CHANNELS,
  RECORD_TYPES,
  TENANT_KINDS,
  UNIT_TYPES,
  type TenantKind,
} from "@/lib/types";

// Every request body the API accepts, validated by the service that receives
// it (parseInput in src/server/services/context.ts). Client-safe, so forms
// can reuse the same rules.

/** E.164, as tenants.phone stores it (the tenants_phone_e164 CHECK in 0006 is the same pattern). */
const PHONE_E164 = /^\+[1-9]\d{7,14}$/;

export const phoneE164Schema = z.string().regex(PHONE_E164, "Phone must be in E.164 format, e.g. +919876543210");

/** A real yyyy-MM-dd calendar date. */
export const dateKeySchema = z.string().refine(isDateKey, "Use a valid date (yyyy-MM-dd)");

// numeric(12,2): at most 10 digits before the point, and whole paise.
const MAX_AMOUNT = 9_999_999_999.99;
const hasPaiseOnly = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;

const moneySchema = z.coerce
  .number()
  .refine(Number.isFinite, "Enter an amount")
  .refine(hasPaiseOnly, "Use at most 2 decimal places")
  .refine((n) => Math.abs(n) <= MAX_AMOUNT, "Amount is too large");

const positiveMoneySchema = moneySchema.refine((n) => n > 0, "Must be more than zero");
const nonZeroMoneySchema = moneySchema.refine((n) => n !== 0, "Must not be zero");

/** ~150 KB of PNG - far more than a drawn signature needs, small enough to bound uploads. */
export const MAX_SIGNATURE_DATA_URL_LENGTH = 200_000;

export const signaturePngSchema = z
  .string()
  .startsWith("data:image/png;base64,", "Signature must be a PNG")
  .max(MAX_SIGNATURE_DATA_URL_LENGTH, "Signature image is too large");

const optionalText = (max: number) => z.string().trim().max(max).optional();

/** Suggested tenant document types (0011); the owner may type any other. */
export const TENANT_DOCUMENT_TYPES = [
  "ID proof (Aadhaar)",
  "ID proof (PAN)",
  "ID proof (Voter ID)",
  "ID proof (Driving licence)",
  "Passport photo",
  "Rent agreement",
  "Police verification",
  "Business licence / GST",
] as const;

export const tenantDocumentTypeSchema = z
  .string()
  .trim()
  .min(1, "Choose or type what each document is")
  .max(60, "Keep a document type under 60 characters");

/**
 * Payment proof attachments (0009_payment_proofs.sql). One request carries
 * them all, so the total stays under Vercel's 4.5 MB request body limit; the
 * form downscales photos to fit.
 */
export const PROOF_LIMITS = {
  maxFiles: 5,
  maxTotalBytes: 4 * 1024 * 1024,
  /** For the file picker; the server checks the bytes, not the name or type. */
  accept: "image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf",
} as const;

/** Shape of a file-upload limit; the schema, the service and the form all read the same one. */
export type FileLimits = { maxFiles: number; maxTotalBytes: number; accept: string };

/**
 * Tenant documents (0011_tenant_documents.sql), per save. Same request-size
 * ceiling as proofs today, but kept separate so the two can change apart.
 */
export const DOCUMENT_LIMITS: FileLimits = { ...PROOF_LIMITS };

/**
 * Receipts, bills and photos on a maintenance expense (0031), per save. Same
 * request-size ceiling as proofs, kept separate so the two can change apart.
 */
export const MAINTENANCE_FILE_LIMITS: FileLimits = { ...PROOF_LIMITS };

/** One type per uploaded file, in the order the files are sent. */
export const uploadTenantDocumentsSchema = z.object({
  documentTypes: z
    .array(tenantDocumentTypeSchema)
    .min(1, "Choose at least one file")
    .max(DOCUMENT_LIMITS.maxFiles, `Attach at most ${DOCUMENT_LIMITS.maxFiles} documents at a time`),
});

// ---- Auth --------------------------------------------------------------------

const emailSchema = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email"));

export const magicLinkSchema = z.object({
  email: emailSchema,
  next: z.string().max(2048).optional(),
});

/**
 * Owner password length (72 = the most bcrypt, and so Supabase Auth, uses).
 * `recentSignInMinutes`: changing the password needs the current one, except
 * this soon after signing in (e.g. setting a first one after an email link).
 */
export const PASSWORD_LIMITS = { minLength: 8, maxLength: 72, recentSignInMinutes: 10 } as const;

export const passwordSignInSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Enter your password").max(PASSWORD_LIMITS.maxLength),
  next: z.string().max(2048).optional(),
});

export const changePasswordSchema = z
  .object({
    /** Required unless the session signed in within PASSWORD_LIMITS.recentSignInMinutes (the service checks). */
    currentPassword: z.string().max(PASSWORD_LIMITS.maxLength).optional(),
    password: z
      .string()
      .min(PASSWORD_LIMITS.minLength, `Use at least ${PASSWORD_LIMITS.minLength} characters`)
      .max(PASSWORD_LIMITS.maxLength, `Use at most ${PASSWORD_LIMITS.maxLength} characters`),
    confirmPassword: z.string(),
  })
  .refine((v) => v.password === v.confirmPassword, { path: ["confirmPassword"], message: "The passwords don't match" });

export const sessionTokensSchema = z.object({
  accessToken: z.string().min(1).max(8192),
  refreshToken: z.string().min(1).max(8192),
});

// ---- Sites, towers, houses & tenants ----------------------------------------
// Codes match the CHECK constraints in 0006_property_master_data.sql and are
// upper-cased on the way in, so "ac-t1-g01" works too.

const upperCode = (pattern: RegExp, message: string) =>
  z.string().trim().toUpperCase().regex(pattern, message);

export const locationCodeSchema = upperCode(/^[A-Z]{2,4}$/, "Site code: 2-4 letters, e.g. AC");
export const towerCodeSchema = upperCode(/^T[A-Z0-9]{1,3}$/, "Tower code: T followed by 1-3 letters/digits, e.g. T1");
export const propertyCodeSchema = upperCode(/^[A-Z]{2,4}-T[A-Z0-9]{1,3}$/, "Tower code looks like AC-T1");
export const houseNumberSchema = upperCode(/^[A-Z0-9]{1,4}$/, "House number: 1-4 letters/digits, e.g. G01 or 101");
export const unitCodeSchema = upperCode(/^[A-Z]{2,4}-T[A-Z0-9]{1,3}-[A-Z0-9]{1,4}$/, "House code looks like AC-T1-G01");

/** How many houses one tenant may hold; their rent split (houseRents) has one share each. */
export const MAX_HOUSES_PER_TENANT = 20;

export const unitCodesSchema = z
  .array(unitCodeSchema)
  .min(1, "Choose at least one house")
  .max(MAX_HOUSES_PER_TENANT, `At most ${MAX_HOUSES_PER_TENANT} houses per tenant`)
  .refine((codes) => new Set(codes).size === codes.length, "Each house can only be chosen once");

/**
 * How a tenant's rent splits over their houses (D39): each house's rent.
 * Needed when the rent is set for several houses; the service checks it
 * against the tenant's houses and rent (rentSplitProblem).
 */
const houseRentsSchema = z
  .array(z.object({ unitCode: unitCodeSchema, share: positiveMoneySchema }))
  .max(MAX_HOUSES_PER_TENANT, `At most ${MAX_HOUSES_PER_TENANT} houses per tenant`)
  .optional();

/** The Houses page's "Set rent" (D39): empty clears the house's rent. */
export const setHouseRentSchema = z.object({
  baseRent: positiveMoneySchema.nullable(),
});

const floorSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^(G|B[0-9]?|[0-9]{1,2})$/, "Floor: G, B, or a number")
  .optional();

/** A first-of-month key; "2026-07" is accepted and normalised to "2026-07-01". */
export const monthKeySchema = z
  .string()
  .trim()
  .transform((v) => (/^\d{4}-\d{2}$/.test(v) ? `${v}-01` : v))
  .pipe(dateKeySchema)
  .refine((v) => v.endsWith("-01"), "Use the first of the month");

export const createPropertySchema = z.object({
  locationCode: locationCodeSchema,
  towerCode: towerCodeSchema,
  name: z.string().trim().min(1, "Required").max(200),
});

export const createUnitSchema = z.object({
  propertyCode: propertyCodeSchema,
  houseNumber: houseNumberSchema,
  floor: floorSchema,
  unitType: z.enum(UNIT_TYPES),
  label: optionalText(100),
});

const tenantContact = {
  name: z.string().trim().min(1, "Required").max(200),
  businessName: optionalText(200),
  phone: phoneE164Schema,
  preferredChannel: z.enum(PREFERRED_CHANNELS),
};

/**
 * Only a government tenant may leave the phone empty or its rent untracked
 * (0016). An edit that doesn't send the kind keeps the stored one, which the
 * database checks.
 */
function checkGovernmentOnly(
  input: { tenantKind?: TenantKind; phone?: string; rentTracked?: boolean },
  ctx: z.RefinementCtx,
  { phoneRequired }: { phoneRequired: boolean }
) {
  if (input.tenantKind === undefined || input.tenantKind === "government") return;
  if (phoneRequired && !input.phone) ctx.addIssue({ code: "custom", path: ["phone"], message: "Required" });
  if (input.rentTracked === false) {
    ctx.addIssue({
      code: "custom",
      path: ["rentTracked"],
      message: "Only a government tenant's rent can be left untracked",
    });
  }
}

/**
 * One tenant, the houses they take on `leaseStart`, and their combined monthly
 * rent. A government tenant may have no phone, and with `rentTracked: false`
 * is never billed (the rent is then optional, the agreement rent).
 */
export const createTenantSchema = z
  .object({
    ...tenantContact,
    tenantKind: z.enum(TENANT_KINDS).default("individual"),
    phone: phoneE164Schema.optional(),
    rentTracked: z.boolean().default(true),
    monthlyRentAmount: positiveMoneySchema.optional(),
    leaseStart: dateKeySchema,
    unitCodes: unitCodesSchema,
    /** Rent already settled outside the app up to this month; billing starts the month after. */
    paidThrough: monthKeySchema.optional(),
    /** Security deposit (optional); can't be changed once the tenant is active. */
    depositAmount: positiveMoneySchema.optional(),
    houseRents: houseRentsSchema,
  })
  .superRefine((input, ctx) => {
    checkGovernmentOnly(input, ctx, { phoneRequired: true });
    if (input.rentTracked && input.monthlyRentAmount === undefined) {
      ctx.addIssue({ code: "custom", path: ["monthlyRentAmount"], message: "Required" });
    }
  });

/**
 * The full new state of a tenant. The database works out what changed:
 * houses added/removed take effect on `unitsEffective`, a different rent
 * from `rentEffectiveMonth` - each required only when that part changed.
 * A draft (from the paper register) may be saved with details still missing;
 * phone + rent + `leaseStart` together make it active.
 */
export const updateTenantSchema = z
  .object({
    ...tenantContact,
    /** Omitted = unchanged. */
    tenantKind: z.enum(TENANT_KINDS).optional(),
    phone: phoneE164Schema.optional(),
    unitCodes: unitCodesSchema,
    unitsEffective: dateKeySchema.optional(),
    monthlyRentAmount: positiveMoneySchema.optional(),
    rentEffectiveMonth: monthKeySchema.optional(),
    leaseStart: dateKeySchema.optional(),
    /** Drafts: rent settled on paper up to this month (default: last month). */
    paidThrough: monthKeySchema.optional(),
    /** Drafts only - frozen once active (sending the stored value is fine). */
    depositAmount: positiveMoneySchema.optional(),
    /** Drafts only: false completes a government draft without billing it. */
    rentTracked: z.boolean().optional(),
    houseRents: houseRentsSchema,
  })
  .superRefine((input, ctx) => checkGovernmentOnly(input, ctx, { phoneRequired: false }));

// ---- Display settings (0040, D42) -----------------------------------------

/** How the UI shows dates (A36): one of DISPLAY_DATE_FORMATS. */
export const displaySettingsSchema = z.object({
  dateFormat: z.enum(DISPLAY_DATE_FORMATS, { error: "Pick one of the date formats" }),
});

// ---- Corrections PIN (0039, D41) -------------------------------------------

/** The corrections PIN: what confirms every change to the ledger's history. */
export const CORRECTION_LIMITS = {
  pinLength: 6,
  /** Mirrors correction_pin_failed() in 0039: wrong PINs in a row before a lockout, and its length. */
  attemptsBeforeLock: 5,
  lockMinutes: 15,
} as const;

/** Never echoes the value back in an error. */
export const correctionPinSchema = z
  .string({ error: "Enter your corrections PIN" })
  .regex(new RegExp(`^[0-9]{${CORRECTION_LIMITS.pinLength}}$`), `Enter your ${CORRECTION_LIMITS.pinLength}-digit corrections PIN`);

/** Sets the first PIN, or changes it with the current one. */
export const setCorrectionPinSchema = z.object({
  pin: correctionPinSchema,
  currentPin: correctionPinSchema.optional(),
});

/** A correction's own fields plus the PIN that confirms it. */
const withPin = { pin: correctionPinSchema };

/** `pin`: needed only for a date before last month (moveOutNeedsPin), which can drop ended months. */
export const moveOutSchema = z.object({
  moveOutDate: dateKeySchema,
  pin: correctionPinSchema.optional(),
});

/** A moved-out tenant's move-out date entered wrongly (0037). */
export const correctMoveOutSchema = z.object({
  moveOutDate: dateKeySchema,
  ...withPin,
});

/** The last month rent was paid outside the app (yyyy-MM or yyyy-MM-01). */
export const correctPaidThroughSchema = z.object({
  paidThrough: monthKeySchema,
  ...withPin,
});

/** A rent entered wrongly (0025): the right amount, from the first month it was wrong. */
export const correctRentSchema = z.object({
  fromMonth: monthKeySchema,
  monthlyRent: positiveMoneySchema,
  houseRents: houseRentsSchema,
  ...withPin,
});

/** Stop tracking a government tenant's rent (0016). */
export const stopRentTrackingSchema = z.object({ ...withPin });

/**
 * Starts billing an untracked government tenant (0016): from the month after
 * `paidThrough` (default: last month). `monthlyRentAmount` is needed unless
 * the agreement rent is already on file.
 */
export const startRentTrackingSchema = z.object({
  monthlyRentAmount: positiveMoneySchema.optional(),
  paidThrough: monthKeySchema.optional(),
  houseRents: houseRentsSchema,
});

// ---- Payments & adjustments -------------------------------------------------

export const paymentAllocationInputSchema = z.object({
  rentPeriodId: z.uuid(),
  amountAllocated: positiveMoneySchema,
});

/**
 * A payment's note, and the quick-select notes offered for it (0024): one
 * length, so any saved note fits the field. `maxPresets` keeps the list short
 * enough to pick from.
 */
export const PAYMENT_NOTE_LIMITS = { maxLength: 500, maxPresets: 30 } as const;

export const paymentNotePresetSchema = z.object({
  text: z.string().trim().min(1, "Enter the note").max(PAYMENT_NOTE_LIMITS.maxLength),
});

/**
 * Payment tags (0030, D34): the name's length (the table's check), how many
 * one payment carries, and how many suggestions Settings keeps, so the list stays
 * short enough to pick from.
 */
export const PAYMENT_TAG_LIMITS = { maxLength: 40, maxPerPayment: 10, maxTags: 50 } as const;

export const paymentTagNameSchema = z
  .string()
  .trim()
  .min(1, "Enter the tag")
  .max(PAYMENT_TAG_LIMITS.maxLength, `A tag is at most ${PAYMENT_TAG_LIMITS.maxLength} characters`);

/** A payment's tags: names, one of each whatever the case (the first spelling wins). */
export const paymentTagsSchema = z
  .array(paymentTagNameSchema)
  .max(PAYMENT_TAG_LIMITS.maxPerPayment, `At most ${PAYMENT_TAG_LIMITS.maxPerPayment} tags on a payment`)
  .transform((names) => names.filter((n, i) => names.findIndex((m) => m.toLowerCase() === n.toLowerCase()) === i));

export const paymentTagSchema = z.object({ name: paymentTagNameSchema });

export const setPaymentTagsSchema = z.object({ tags: paymentTagsSchema });

export const createPaymentSchema = z.object({
  tenantId: z.uuid(),
  amount: positiveMoneySchema,
  paymentDate: dateKeySchema,
  mode: z.enum(PAYMENT_MODES),
  note: optionalText(PAYMENT_NOTE_LIMITS.maxLength),
  allocations: z.array(paymentAllocationInputSchema).min(1, "Select at least one period").max(240),
  /** Optional labels (0030); a new name joins the suggestions. */
  tags: paymentTagsSchema.default([]),
  /** Drawn for this payment; omitted = the saved signature (owner_profile, 0013). */
  ownerSignaturePng: signaturePngSchema.optional(),
  /** Message the tenant a link to acknowledge it (sign + OTP). Default: yes. */
  notifyTenant: z.boolean().optional(),
}).refine((p) => p.mode !== "set_off" || Boolean(p.note), {
  message: "Say what the tenant deducted it for",
  path: ["note"],
});

export const adjustmentAllocationInputSchema = z.object({
  rentPeriodId: z.uuid(),
  amountDelta: nonZeroMoneySchema,
});

export const createAdjustmentSchema = z.object({
  originalPaymentId: z.uuid(),
  deltaAmount: nonZeroMoneySchema,
  reason: z.string().trim().min(3, "Explain what's being corrected").max(500),
  allocations: z.array(adjustmentAllocationInputSchema).min(1, "Select at least one period").max(240),
  /** Drawn for this adjustment; omitted = the saved signature (owner_profile, 0013). */
  ownerSignaturePng: signaturePngSchema.optional(),
  /** Message the tenant a link to acknowledge it (sign + OTP). Default: yes. */
  notifyTenant: z.boolean().optional(),
  ...withPin,
});

// ---- Owner profile (0013) ----------------------------------------------------

/** Trimmed; empty means "not set". */
const optionalName = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => v || null);

export const ownerProfileSchema = z.object({
  firstName: z.string().trim().min(1, "Enter the owner's first name").max(60),
  lastName: optionalName(60),
  /** Who signs receipts on the owner's behalf; empty = the owner. */
  signatureName: optionalName(120),
  /** A new saved signature; omit to keep the current one. */
  signaturePng: signaturePngSchema.optional(),
  removeSignature: z.boolean().optional(),
});

// ---- Tenant confirm flow ----------------------------------------------------

export const otpSendSchema = z.object({
  token: z.string().min(1).max(200),
  recordType: z.enum(RECORD_TYPES),
});

export const confirmSchema = z.object({
  token: z.string().min(1).max(200),
  recordType: z.enum(RECORD_TYPES),
  otpCode: z.string().trim().regex(/^\d{4,10}$/, "Enter the code from the SMS"),
  tenantSignaturePng: signaturePngSchema,
});

// ---- Tenant portal sign-in (A32) ---------------------------------------------

/** The tenant portal's limits (A32): the forms and the sign-in service read these. */
export const TENANT_PORTAL_LIMITS = {
  /** The SMS code's length (Twilio Verify sends 6 digits). */
  otpLength: 6,
  /** Longest a typed phone number may be, spaces and dashes included. */
  phoneInputMaxLength: 20,
  /**
   * How long a moved-out tenant may still sign in, in months after the move-out
   * month: long enough for tax receipts, short enough that a mobile number
   * reassigned by the operator (after ~90 days unused) doesn't open it for
   * a stranger for good.
   */
  movedOutAccessMonths: 12,
} as const;

/** The number a tenant signs in with, typed any common way (normalizePhone), as E.164. */
export const tenantPhoneSchema = z.preprocess(
  (v) => (typeof v === "string" ? normalizePhone(v) : v),
  z.string("Enter your mobile number").regex(PHONE_E164, "Enter your 10-digit mobile number")
);

export const tenantOtpSendSchema = z.object({ phone: tenantPhoneSchema });

export const tenantOtpVerifySchema = z.object({
  phone: tenantPhoneSchema,
  code: z
    .string("Enter the code from the SMS")
    .trim()
    .regex(
      new RegExp(`^\\d{${TENANT_PORTAL_LIMITS.otpLength}}$`),
      `Enter the ${TENANT_PORTAL_LIMITS.otpLength}-digit code from the SMS`
    ),
});

export const tenancyChoiceSchema = z.object({ tenantId: z.uuid("Choose a tenancy") });

// ---- Server-side tables (A14) ---------------------------------------------------

/** Rows-per-page choices, the search length and how many column filters a server-side table accepts. */
export const GRID_LIMITS = {
  pageSizes: [10, 25, 50, 100],
  searchMax: 100,
  maxFilters: 5,
  /** Values one "is any of" filter may list. */
  maxFilterValues: 20,
  filtersJsonMax: 2000,
} as const;

/**
 * The query of a table that pages on the server (GridQueryParams in
 * src/lib/domain/gridQuery.ts). Query params arrive as strings; `filters` is a
 * JSON array.
 */
export function gridQuerySchema<S extends string, F extends string>(
  sortFields: readonly [S, ...S[]],
  filterFields: readonly [F, ...F[]],
  defaults: { sort: S; dir: SortDirection }
) {
  const text = z.string().max(GRID_LIMITS.searchMax);
  const filter = z
    .object({
      field: z.enum(filterFields),
      operator: z.enum(GRID_OPERATORS),
      value: z.union([text, z.array(text).max(GRID_LIMITS.maxFilterValues)]).optional(),
    })
    // "is any of" takes a list of values; every other operator one value (or none).
    .refine((f) => f.value === undefined || Array.isArray(f.value) === (f.operator === "isAnyOf"), "Filters are not valid");
  return z.object({
    page: z.coerce.number().int().min(0).default(0),
    pageSize: z.coerce
      .number()
      .int()
      .refine((n) => (GRID_LIMITS.pageSizes as readonly number[]).includes(n), "Choose a listed page size")
      .default(GRID_LIMITS.pageSizes[0]),
    sort: z.enum(sortFields).default(defaults.sort),
    dir: z.enum(SORT_DIRECTIONS).default(defaults.dir),
    q: z.string().trim().max(GRID_LIMITS.searchMax).optional(),
    filters: z
      .string()
      .max(GRID_LIMITS.filtersJsonMax)
      .transform((text, ctx) => {
        try {
          return JSON.parse(text) as unknown;
        } catch {
          ctx.addIssue({ code: "custom", message: "Filters are not valid" });
          return z.NEVER;
        }
      })
      .pipe(z.array(filter).max(GRID_LIMITS.maxFilters))
      .default([]),
    logic: z.enum(FILTER_LOGICS).default("and"),
  });
}

/** A tenant's Months table: paged, sorted, searched and filtered in SQL (A15). */
export const tenantMonthsQuerySchema = gridQuerySchema(TENANT_MONTH_SORT_FIELDS, TENANT_MONTH_FILTER_FIELDS, {
  sort: "periodMonth",
  dir: "desc",
}).extend({ show: z.enum(TENANT_MONTH_SHOWS).default("all") });

/** A tenant's Ledger table: paged, sorted, searched and filtered in SQL (A15). `from`/`to` are days, inclusive; `show` "credits" keeps only money in. */
export const tenantLedgerQuerySchema = gridQuerySchema(LEDGER_SORT_FIELDS, LEDGER_FILTER_FIELDS, { sort: "date", dir: "desc" })
  .extend({ from: dateKeySchema.optional(), to: dateKeySchema.optional(), show: z.enum(LEDGER_SHOWS).default("all") })
  .refine((q) => !q.from || !q.to || q.from <= q.to, "The start date must be on or before the end date");

// ---- Audit history (0015) ----------------------------------------------------

/** Entries per page of history (Activity page, house timeline). */
export const AUDIT_LIMITS = { pageSize: 50 } as const;

/** The house History dialog: `before` is the id to continue below (AuditPage.nextBefore). Query params arrive as strings. */
export const auditPageSchema = z.object({
  before: z.coerce.number().int().positive().optional(),
});

/** A history table (Activity, a tenant's Change history): paged, sorted, searched and filtered in SQL (A14). */
export const auditTableQuerySchema = gridQuerySchema(AUDIT_TABLE_SORT_FIELDS, AUDIT_TABLE_FILTER_FIELDS, {
  sort: "at",
  dir: "desc",
})
  .extend({
    category: z.enum(AUDIT_CATEGORIES).optional(),
    from: dateKeySchema.optional(),
    to: dateKeySchema.optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, "The start date must be on or before the end date");

// ---- Billing ------------------------------------------------------------------

/** The Billing page shows at most this many months at once. */
export const BILLING_LIMITS = { maxMonths: 24 } as const;

/** Include government rent paid direct (A11)? Missing or unknown = hidden: it is off until switched on. */
export const paidDirectViewSchema = z.enum(PAID_DIRECT_VIEWS).catch("hide").default("hide");

const yearMonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use a month (yyyy-MM)");

/** `?from=yyyy-MM&to=yyyy-MM` on /dashboard/billing; either may be missing (defaults in the service). */
export const billingQuerySchema = z.object({
  from: yearMonthSchema.optional(),
  to: yearMonthSchema.optional(),
  paidDirect: paidDirectViewSchema,
});

/** The Earnings page (A23): at most two years of months at once; one row per month. */
export const EARNINGS_LIMITS = { maxMonths: 24, defaultMonths: 12 } as const;

/** `?from=yyyy-MM&to=yyyy-MM&paidDirect=` on /earnings; either end may be missing (default: the last 12 months). */
export const earningsQuerySchema = billingQuerySchema;

/** The Payments page (A18): at most two years of days in one view (the query refuses more). */
export const PAYMENTS_LIMITS = { maxDays: 731 } as const;

/** `?from=yyyy-MM-dd&to=yyyy-MM-dd` on /payments: days received; either may be missing (default: last month). */
export const paymentsQuerySchema = z.object({
  from: dateKeySchema.optional(),
  to: dateKeySchema.optional(),
});

/** The Payments grid: the days, plus the grid's page, sort, search and filters (A15). */
export const paymentsPageQuerySchema = gridQuerySchema(PAYMENTS_SORT_FIELDS, PAYMENTS_FILTER_FIELDS, {
  sort: "paymentDate",
  dir: "desc",
}).extend(paymentsQuerySchema.shape);

// ---- Maintenance expenses (0031, D35) -----------------------------------------

/** Field lengths (the table's checks) and how many houses one expense may cover. */
export const MAINTENANCE_LIMITS = {
  descriptionMax: 120,
  vendorMax: 80,
  noteMax: 500,
  voidReasonMax: 200,
  maxUnits: 200,
  /** The Maintenance page shows at most two years of days at once. */
  maxDays: 731,
} as const;

const maintenanceFieldsSchema = z.object({
  expenseDate: dateKeySchema,
  amount: positiveMoneySchema,
  category: z.enum(MAINTENANCE_CATEGORIES, "Choose a category"),
  description: z
    .string()
    .trim()
    .min(1, "Say what it was for")
    .max(MAINTENANCE_LIMITS.descriptionMax, `Keep it under ${MAINTENANCE_LIMITS.descriptionMax} characters`),
  vendor: optionalText(MAINTENANCE_LIMITS.vendorMax),
  note: optionalText(MAINTENANCE_LIMITS.noteMax),
  /** None is fine (0042): a cost not tied to a house, e.g. society charges. */
  unitCodes: z
    .array(z.string().trim().toUpperCase())
    .max(MAINTENANCE_LIMITS.maxUnits, `Choose at most ${MAINTENANCE_LIMITS.maxUnits} houses`)
    .refine((codes) => new Set(codes).size === codes.length, "Each house can only be chosen once"),
});

/** Record maintenance: the expense, its houses, who paid (payment tag names, 0030) and, as files, receipts. */
export const createMaintenanceSchema = maintenanceFieldsSchema.extend({
  tags: paymentTagsSchema.default([]),
  /** The set-off payment that paid for it (A22); the database checks it is one. */
  settledByPaymentId: z.uuid().optional(),
});

/** Edit maintenance: every field and the houses (the split is redone). Tags and files change on their own. */
export const updateMaintenanceSchema = maintenanceFieldsSchema;

export const voidMaintenanceSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(3, "Say why it's being voided")
    .max(MAINTENANCE_LIMITS.voidReasonMax, `Keep it under ${MAINTENANCE_LIMITS.voidReasonMax} characters`),
});

/** `?fromPayment=` on /maintenance/new; anything but a uuid is ignored (no prefill). */
export const maintenanceFormQuerySchema = z.object({ fromPayment: z.uuid().optional().catch(undefined) });

/** `?from=yyyy-MM-dd&to=yyyy-MM-dd` on /maintenance: days spent; either may be missing (default: this month). */
export const maintenanceQuerySchema = z.object({
  from: dateKeySchema.optional(),
  to: dateKeySchema.optional(),
});

/** The Maintenance grid: the days, plus the grid's page, sort, search and filters (A15). */
export const maintenancePageQuerySchema = gridQuerySchema(MAINTENANCE_SORT_FIELDS, MAINTENANCE_FILTER_FIELDS, {
  sort: "expenseDate",
  dir: "desc",
}).extend(maintenanceQuerySchema.shape);

/** The Billing grid: the range and paid-direct view, plus the grid's page, sort, search and filters (A15). */
export const billingPageQuerySchema = gridQuerySchema(BILLING_SORT_FIELDS, BILLING_FILTER_FIELDS, {
  sort: "amountAllocated",
  dir: "desc",
}).extend({ ...billingQuerySchema.shape, show: z.enum(BILLING_SHOWS).default("all") });
