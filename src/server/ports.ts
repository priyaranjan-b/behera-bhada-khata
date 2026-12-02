// The backend's outside-world dependencies, as interfaces. Services depend
// only on these; `src/server/infra/index.ts` binds them to an implementation
// (today: src/server/adapters/drizzle for data, src/server/adapters/supabase
// for sign-in and storage, src/server/adapters/twilio for messages).
// Moving to another database or a standalone Node.js server means writing a
// new adapter that satisfies these interfaces - services and route handlers
// stay as they are.
import type {
  TenantLedgerSumsDb,
  BillingSumsDb,
  TenantMonthSumsDb,
  TenantAccountSummaryDb,
  Adjustment,
  AppAuditAction,
  AuditAction,
  AuditActorKind,
  AuditLogEntry,
  AuditTextColumn,
  TenantLedgerDbRow,
  BillingDbRow,
  BillingTotalsDb,
  TenantMonthDbRow,
  AdjustmentAllocation,
  Database,
  DisplayDateFormat,
  LedgerStatus,
  Location,
  MaintenanceCategory,
  MaintenanceDbRow,
  MaintenanceExpense,
  MaintenanceFile,
  MaintenanceFilterColumn,
  MaintenanceSortColumn,
  MaintenanceSumsDb,
  MaintenanceTotalsDb,
  OwnerProfile,
  PaymentNotePreset,
  PaymentTag,
  PaymentsDbRow,
  PaymentsFilterColumn,
  PaymentsSortColumn,
  PaymentsSumsDb,
  PaymentsTotalsDb,
  Payment,
  PaymentAllocation,
  PaymentProof,
  PreferredChannel,
  ProofArg,
  Property,
  RecordType,
  RentPeriod,
  Tenant,
  TenantDocument,
  TenantKind,
  TenantSession,
  TenantRentRate,
  TenantStatus,
  Unit,
  UnitOccupancy,
  UnitType,
} from "@/lib/types";
import type { FilterLogic, GridFilterValue, GridOperator, SortDirection } from "@/lib/domain/gridQuery";
import type { BillingShow, TenantMonthShow } from "@/lib/domain/billing";
import type { Session } from "@/lib/contracts";

type Insert<T extends keyof Database["public"]["Tables"]> = Database["public"]["Tables"][T]["Insert"];

export interface NewProperty {
  property_code: string;
  location_code: string;
  name: string;
}

/** A file kept on a tenant (0011); recorded_by and created_at come from the database. */
export type NewTenantDocument = Insert<"tenant_documents">;

/** A maintenance expense's fields (0031); the houses and the split are separate. */
export interface MaintenanceExpenseFields {
  expense_date: string;
  amount: number;
  category: MaintenanceCategory;
  description: string;
  vendor: string | null;
  note: string | null;
}

/** A file on a maintenance expense (0031), stored under maintenance/<expense_id>/files/. */
export type NewMaintenanceFile = Insert<"maintenance_files">;

/** One expense with its houses (and their towers), who paid and its files. */
export interface MaintenanceExpenseRecord {
  expense: MaintenanceExpense;
  /** In code order. */
  units: { unit_code: string; share_amount: number; property_code: string; property_name: string; label: string | null }[];
  /** Alphabetical. */
  tags: string[];
  /** Oldest first. */
  files: MaintenanceFile[];
  /** The receipt number of the set-off that paid for it (A22), if any. */
  settled_by_receipt_no: string | null;
}

export interface NewUnit {
  unit_code: string;
  property_code: string;
  floor: string | null;
  unit_type: UnitType;
  label: string | null;
}

/** A house's rent (D39); null clears it. Never prices a rent month. */
export interface HouseRent {
  unit_code: string;
  base_rent: number | null;
}

/** A tenant plus the houses they move into on lease_start, for one combined rent. */
export interface NewTenant {
  name: string;
  business_name: string | null;
  /** Optional only for a government tenant. */
  phone: string | null;
  preferred_channel: PreferredChannel;
  /** Optional only when `rent_tracked` is false (the agreement rent). */
  monthly_rent: number | null;
  lease_start: string;
  unit_codes: string[];
  /** Rent settled outside the app up to this month; null = bill from the lease month. */
  paid_through: string | null;
  /** Security deposit, fixed from creation. */
  deposit_amount: number | null;
  tenant_kind: TenantKind;
  /** false: government rent paid to the owner directly - never billed (0016). */
  rent_tracked: boolean;
}

/**
 * Edits to a tenant. `unit_codes: null` = houses unchanged; otherwise the
 * full new set, effective `units_effective`. `monthly_rent: null` = rent
 * unchanged; otherwise effective from `rent_effective_month` (first of month).
 */
export interface TenantChanges {
  name: string;
  business_name: string | null;
  /** Required for an active tenant; a draft may leave it empty. */
  phone: string | null;
  preferred_channel: PreferredChannel;
  unit_codes: string[] | null;
  units_effective: string | null;
  monthly_rent: number | null;
  rent_effective_month: string | null;
  /** Drafts only: with phone + rent, makes the draft active from this date. */
  lease_start: string | null;
  /** Drafts only: rent settled on paper up to this month; null = last month. */
  paid_through: string | null;
  /** A draft's deposit (null clears it); for an active tenant null or the stored value, else 409. */
  deposit_amount: number | null;
  /** null = unchanged. A tenant whose rent isn't tracked must stay government (409). */
  tenant_kind: TenantKind | null;
  /** Drafts only: false completes a government draft untracked; null = tracked. */
  rent_tracked: boolean | null;
}
export type NewPayment = Omit<Insert<"payments">, "created_at" | "status" | "amount"> & {
  id: string;
  amount: number;
  owner_signature_path: string;
};
export type NewAdjustment = Omit<
  Insert<"adjustments">,
  "created_at" | "status" | "tenant_id" | "delta_amount"
> & { id: string; delta_amount: number; owner_signature_path: string };

/** One allocation of a new payment (amount > 0) or adjustment (signed, non-zero) onto a rent period. */
export interface NewAllocation {
  rent_period_id: string;
  amount: number;
}

/** A proof file already uploaded under the payment's folder (`<folder>/proofs/...`). */
export type NewPaymentProof = ProofArg;

/** Columns written when a tenant acknowledges a payment/adjustment (optional; 0010). */
export interface AcknowledgementPatch {
  tenant_signature_path: string;
  pdf_path: string;
  otp_verified_at: string;
}

/** Which audit entries to read: newest first, `beforeId` for the next page. */
export interface AuditFilter {
  tenantId?: string;
  unitCode?: string;
  propertyCode?: string;
  /** One record's own history (a maintenance expense, 0031): its entity type and id. */
  entity?: { type: string; id: string };
  actions?: readonly AuditAction[];
  /** yyyy-MM-dd, inclusive, in the app time zone. */
  fromDate?: string;
  toDate?: string;
  beforeId?: number;
  limit: number;
}

/** One page of a table paged in SQL (A15). */
export interface DbPage<R> {
  rows: R[];
  /** Rows matching the filter, across all pages. */
  total: number;
  /** All rows before the filter. */
  all: number;
  /** The page returned: the last one when the asked-for page is past the end. */
  page: number;
}

/** One page of a tenant's rent months (A15): queries/tenantMonthsPage.ts (A19; was tenant_months_page, 0019). */
export interface TenantMonthsFilter {
  tenantId: string;
  /** Leave out months after this one with nothing paid yet (they exist only so rent can be paid in advance). */
  hideUnpaidAhead?: boolean;
  show: TenantMonthShow;
  search?: string;
  filters: { field: "month" | "status"; operator: GridOperator; value?: GridFilterValue }[];
  logic: FilterLogic;
  sort: "period_month" | "amount_due" | "amount_allocated" | "status";
  dir: SortDirection;
  page: number;
  pageSize: number;
}

/** One page of the Billing grid (A15): queries/billingPage.ts (A19; was billing_page, 0021). */
export interface BillingFilter {
  /** Month keys, both included. */
  from: string;
  to: string;
  paidDirect: boolean;
  show: BillingShow;
  search?: string;
  filters: { field: "month" | "tenant" | "status" | "payments"; operator: GridOperator; value?: GridFilterValue }[];
  logic: FilterLogic;
  sort: "period_month" | "tenant_name" | "amount_due" | "amount_allocated" | "balance" | "status";
  dir: SortDirection;
  page: number;
  pageSize: number;
}

/** One page of the Payments grid (A15): queries/paymentsPage.ts (A19; was payments_page, 0026). */
export interface PaymentsFilter {
  /** Days received, yyyy-MM-dd, both included. */
  from: string;
  to: string;
  search?: string;
  filters: { field: PaymentsFilterColumn; operator: GridOperator; value?: GridFilterValue }[];
  logic: FilterLogic;
  sort: PaymentsSortColumn;
  dir: SortDirection;
  page: number;
  pageSize: number;
}

/** One page of the Maintenance grid (A15): queries/maintenancePage.ts. */
export interface MaintenanceFilter {
  /** Days spent, yyyy-MM-dd, both included. */
  from: string;
  to: string;
  search?: string;
  filters: { field: MaintenanceFilterColumn; operator: GridOperator; value?: GridFilterValue }[];
  logic: FilterLogic;
  sort: MaintenanceSortColumn;
  dir: SortDirection;
  page: number;
  pageSize: number;
}

/** One page of a tenant's ledger (A15): queries/tenantLedgerPage.ts (A19; was tenant_ledger_page, 0020). */
export interface TenantLedgerFilter {
  tenantId: string;
  /** yyyy-MM-dd, inclusive. */
  fromDate?: string;
  toDate?: string;
  /** Only rows with a credit (money in): the Ledger's "Credits only". */
  creditsOnly?: boolean;
  search?: string;
  filters: { field: "date" | "description" | "status"; operator: GridOperator; value?: GridFilterValue }[];
  logic: FilterLogic;
  sort: "date" | "description" | "status" | "debit" | "credit" | "balance";
  dir: SortDirection;
  page: number;
  pageSize: number;
}

/** One page of history (A14): queries/auditHistoryPage.ts (A19; was audit_history_page, 0018). */
export interface AuditHistoryFilter {
  /** One tenant's history; none = every change (Activity). */
  tenantId?: string;
  actions?: readonly AuditAction[];
  /** yyyy-MM-dd, inclusive, in the app time zone. */
  fromDate?: string;
  toDate?: string;
  /** Words that must each appear in who, what, tenant, house or details. */
  search?: string;
  filters: { field: AuditTextColumn; operator: GridOperator; value?: GridFilterValue }[];
  logic: FilterLogic;
  sort: "at" | Exclude<AuditTextColumn, "details">;
  dir: SortDirection;
  /** 0-based. */
  page: number;
  pageSize: number;
}

export interface AuditHistoryPage {
  rows: AuditLogEntry[];
  /** Rows matching the filter, across all pages. */
  total: number;
  /** All of the tenant's rows, or the whole log's. */
  all: number;
  /** The page returned: the last one when the asked-for page is past the end. */
  page: number;
}

/** An app-level event for log_event (0015). Never a secret, OTP, signature or raw IP. */
export interface AuditEvent {
  action: AppAuditAction;
  tenantId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  context?: Record<string, string | number | boolean | null>;
}

// ---- Corrections PIN (0039, D41) ----

/**
 * The corrections PIN for one correction: every repository method that
 * rewrites the ledger's history takes it and checks it in the same
 * transaction as the write, so no service can skip it and no other session
 * can use the ticket it leaves.
 */
export interface CorrectionPin {
  pin: string;
}

/**
 * A PIN-checked write: done (`value`), or refused for a wrong PIN, with the
 * tries left and, if that one locked corrections, until when. The failure
 * count is committed either way.
 */
export type CorrectionResult<T> =
  | { ok: true; value: T }
  | { ok: false; triesLeft: number | null; lockedUntil: string | null };

export interface CorrectionPinStatusDb {
  pinSet: boolean;
  pinSetAt: string | null;
  /** While locked out after wrong PINs. */
  lockedUntil: string | null;
  /** While a first (or new) PIN may be set: opened from the SQL editor. */
  setupUntil: string | null;
}

// ---- The owner's data (an implementation must refuse anyone but the single app owner) ----

export interface OwnerRepositories {
  /** The corrections PIN (0039): checked in the database, never readable. */
  corrections: {
    status(): Promise<CorrectionPinStatusDb>;
    /**
     * Sets the first PIN while setup is open, or changes it with `currentPin`;
     * a wrong current PIN counts as a failure (ok false). 409 while setup is
     * closed or corrections are locked.
     */
    setPin(pin: string, currentPin: string | null): Promise<CorrectionResult<void>>;
  };
  /** History of every change (0015): read-only, plus the owner's own app events. */
  audit: {
    list(filter: AuditFilter): Promise<AuditLogEntry[]>;
    historyPage(filter: AuditHistoryFilter): Promise<AuditHistoryPage>;
    log(event: AuditEvent): Promise<void>;
  };
  /** Rent-book-wide preferences (0040, D42): so far how the UI shows dates. */
  appSettings: {
    /** The default until the owner picks one. */
    getDateFormat(): Promise<DisplayDateFormat>;
    setDateFormat(dateFormat: DisplayDateFormat): Promise<void>;
  };
  /** The owner's name (0013): one row. */
  ownerProfile: {
    get(): Promise<OwnerProfile | null>;
    /** Creates or replaces the row. */
    save(profile: Pick<OwnerProfile, "first_name" | "last_name" | "signature_name" | "signature_path">): Promise<void>;
  };
  /** Quick-select payment notes (0024). Duplicates (any case) are a 409. */
  paymentNotePresets: {
    /** Alphabetical. */
    list(): Promise<PaymentNotePreset[]>;
    create(text: string): Promise<void>;
    /** False if no such note. */
    update(id: string, text: string): Promise<boolean>;
    /** False if no such note. */
    remove(id: string): Promise<boolean>;
  };
  /**
   * Suggested payment tags (0030, D34). Duplicates (any case) are a 409.
   * Payments keep their own copy of each name, so renaming or removing one
   * never changes a payment.
   */
  paymentTags: {
    /** Alphabetical (any case), with how many payments carry the name. */
    list(): Promise<(PaymentTag & { payment_count: number })[]>;
    create(name: string): Promise<void>;
    /** False if no such tag. */
    update(id: string, name: string): Promise<boolean>;
    /** False if no such tag. */
    remove(id: string): Promise<boolean>;
  };
  /**
   * Maintenance expenses (0031, D35). The expense and its houses change only
   * through create / update / void (SQL functions: the split always adds up);
   * tags and files are plain writes. Refusals are ApiErrors (400/404/409).
   */
  maintenance: {
    /**
     * Per month (yyyy-MM-01) of `expense_date`, from `fromMonth` to `toMonth`
     * (both month keys, included): what was spent, voided expenses excluded,
     * and of it what was paid in cash (not by a set-off, A22). Months with
     * nothing are left out.
     */
    monthly(fromMonth: string, toMonth: string): Promise<{ month: string; amount: number; cash: number }[]>;
    /** Every expense spent in the days, one page, with the Amount footer's sums over every matching row (voided ones counted apart). */
    page(filter: MaintenanceFilter): Promise<DbPage<MaintenanceDbRow> & { sums: MaintenanceSumsDb }>;
    /** The stat cards: the days' expenses that aren't voided, whatever the table's search and filters (A18). */
    totals(range: { from: string; to: string }): Promise<MaintenanceTotalsDb>;
    get(id: string): Promise<MaintenanceExpenseRecord | null>;
    /**
     * The expense, its houses split equally, who paid and its files, in one
     * transaction. `settledByPaymentId`: the set-off that paid for it (A22);
     * refused unless a set-off of at least the amount, not already used.
     */
    create(
      id: string,
      fields: MaintenanceExpenseFields,
      unitCodes: string[],
      tags: string[],
      files: NewMaintenanceFile[],
      settledByPaymentId?: string | null
    ): Promise<void>;
    /** Every field and the houses (re-split); refused (409) once voided. */
    update(id: string, fields: MaintenanceExpenseFields, unitCodes: string[]): Promise<void>;
    /** Refused (409) if already voided. */
    void(id: string, reason: string): Promise<void>;
    /** As payments.setTags. Null if no such expense. */
    setTags(id: string, names: string[]): Promise<string[] | null>;
    addFiles(rows: NewMaintenanceFile[]): Promise<void>;
    getFile(fileId: string): Promise<MaintenanceFile | null>;
    /** False if no such file. */
    removeFile(fileId: string): Promise<boolean>;
  };
  locations: {
    /** By code. */
    list(): Promise<Location[]>;
  };
  properties: {
    /** By code. */
    list(): Promise<Property[]>;
    get(propertyCode: string): Promise<Property | null>;
    create(input: NewProperty): Promise<void>;
  };
  units: {
    /** By code. */
    list(filter?: { propertyCode?: string; unitCodes?: string[] }): Promise<Unit[]>;
    create(input: NewUnit): Promise<void>;
    /** Sets each house's rent (D39) in one statement. */
    setRents(rents: HouseRent[]): Promise<void>;
  };
  /** Who occupies (occupied) which house, when - oldest tenancy first. */
  occupancy: {
    list(filter?: { tenantIds?: string[]; propertyCode?: string }): Promise<UnitOccupancy[]>;
  };
  /** Files kept on a tenant (0011): added and deleted, never edited. */
  tenantDocuments: {
    /** Oldest first. */
    list(tenantId: string): Promise<TenantDocument[]>;
    /** Every tenant with at least one document (Overview's "No documents on file"). */
    tenantIdsWithDocuments(): Promise<string[]>;
    get(id: string): Promise<TenantDocument | null>;
    create(rows: NewTenantDocument[]): Promise<void>;
    /** False if no such document. */
    remove(id: string): Promise<boolean>;
  };
  rentRates: {
    /** Ordered by effective_month ascending. */
    listForTenants(tenantIds: string[]): Promise<TenantRentRate[]>;
  };
  tenants: {
    /** Oldest first. */
    list(filter?: { status?: TenantStatus }): Promise<Tenant[]>;
    get(id: string): Promise<Tenant | null>;
    /**
     * The write methods that set a rent take `houseRents` (D39): the houses'
     * rents, written in the same transaction (none = left as they are).
     *
     * Tenant, first rent rate and tenancies in one transaction. Rejects
     * (400/409) houses that don't exist, are retired, or are occupied.
     */
    create(input: NewTenant, houseRents?: HouseRent[]): Promise<{ id: string }>;
    /** Contact details, house set and combined rent - see TenantChanges. */
    update(id: string, changes: TenantChanges, houseRents?: HouseRent[]): Promise<void>;
    /**
     * Ends every tenancy on `date`, marks the tenant inactive and drops
     * untouched later months. A date before last month is a correction: pass
     * the PIN (0039); without one the database refuses it (409).
     */
    moveOut(id: string, date: string, pin?: CorrectionPin): Promise<CorrectionResult<void>>;
    /**
     * Fixes a moved-out tenant's move-out date (0037): their houses end on it
     * and they're billed up to its month. 409 if a dropped month has a
     * payment or a house was let to someone else by then.
     */
    correctMoveOut(id: string, date: string, pin: CorrectionPin): Promise<CorrectionResult<void>>;
    /**
     * Fixes an active tenant's "rent paid up to" (0014): billing starts the
     * month after. Earlier adds the months as owed; later drops months, 409
     * if one has a payment. Returns the new billing start.
     */
    correctPaidThrough(id: string, paidThrough: string, pin: CorrectionPin): Promise<CorrectionResult<string>>;
    /**
     * Fixes a rent entered wrongly (0025): the rent is `monthlyRent` from
     * `fromMonth` (a month key, not before billing start) on, and those months
     * are re-priced even if paid; 409 if one has more counted than that.
     */
    correctRent(
      id: string,
      fromMonth: string,
      monthlyRent: number,
      pin: CorrectionPin,
      houseRents?: HouseRent[]
    ): Promise<CorrectionResult<void>>;
    /**
     * Starts billing an untracked government tenant (0016) from the month
     * after `paidThrough` (null = last month). Returns the billing start.
     */
    startRentTracking(
      id: string,
      monthlyRent: number | null,
      paidThrough: string | null,
      houseRents?: HouseRent[]
    ): Promise<string>;
    /** Undoes startRentTracking; 409 once a payment or adjustment is recorded. */
    stopRentTracking(id: string, pin: CorrectionPin): Promise<CorrectionResult<void>>;
    /** The tenant's balance figures and whether tracking can stop, aggregated in SQL (0022). */
    accountSummary(id: string): Promise<TenantAccountSummaryDb>;
  };
  rentPeriods: {
    /**
     * Ordered by period_month ascending. `openOnly`: only periods with
     * something still owed. `openOrFrom` (a month key): those, plus every
     * period from that month on - what a dashboard needs, without loading
     * years of settled history. `months` (month keys, inclusive): only the
     * periods billed in that range.
     */
    listForTenants(
      tenantIds: string[],
      filter?: { openOnly?: boolean; openOrFrom?: string; months?: { from: string; to: string } }
    ): Promise<RentPeriod[]>;
    listByIds(ids: string[]): Promise<RentPeriod[]>;
    page(filter: TenantMonthsFilter): Promise<DbPage<TenantMonthDbRow> & { sums: TenantMonthSumsDb }>;
  };
  billing: {
    /** Tenants × months in the range (plus paid-direct months), one page. */
    page(filter: BillingFilter): Promise<DbPage<BillingDbRow> & { sums: BillingSumsDb }>;
    /** The range's totals: billed, collected, balance, overdue, rate, tenants. */
    totals(range: { from: string; to: string; paidDirect: boolean }): Promise<BillingTotalsDb>;
  };
  ledger: {
    /** Charges, payments and adjustments with the all-time running balance, one page. */
    page(filter: TenantLedgerFilter): Promise<DbPage<TenantLedgerDbRow> & { sums: TenantLedgerSumsDb }>;
  };
  payments: {
    /** `fromDate` (yyyy-MM-dd): only payments dated on or after it. */
    listForTenants(tenantIds: string[], filter?: { status?: LedgerStatus; fromDate?: string }): Promise<Payment[]>;
    get(id: string): Promise<Payment | null>;
    /**
     * Inserts the pending payment and its allocations atomically. Rejects
     * (ApiError 400) allocations that don't sum to the amount, belong to
     * another tenant, or exceed what's still owed on a period, and proofs
     * stored outside the payment's own folder.
     */
    create(payment: NewPayment, allocations: NewAllocation[], proofs?: NewPaymentProof[], tags?: string[]): Promise<void>;
    /**
     * Makes `names` the payment's tags (0030), stored on the payment: a name
     * new to it takes a suggestion's spelling (any case) or joins the
     * suggestions. Its tags after, alphabetical; null if no such payment.
     */
    setTags(paymentId: string, names: string[]): Promise<string[] | null>;
    listAllocations(paymentId: string): Promise<PaymentAllocation[]>;
    /** What each payment put towards these rent months (the Billing page's receipts per month). */
    listAllocationsForPeriods(periodIds: string[]): Promise<PaymentAllocation[]>;
    /** Proof files of these payments, in the order they were attached. */
    listProofs(paymentIds: string[]): Promise<PaymentProof[]>;
    getProof(proofId: string): Promise<PaymentProof | null>;
    /**
     * Replaces the confirm-link token of a payment the tenant hasn't
     * acknowledged yet; never touches ledger facts. False otherwise.
     */
    rotateToken(id: string, tokenHash: string, expiresAt: string): Promise<boolean>;
    /** Every tenant's payments received in the days, one page, with the Amount sums of all that match. */
    page(filter: PaymentsFilter): Promise<DbPage<PaymentsDbRow> & { sums: PaymentsSumsDb }>;
    /** Money per mode of every payment received in the days, whatever the table's search and filters (A18). */
    totals(range: { from: string; to: string }): Promise<PaymentsTotalsDb>;
  };
  adjustments: {
    /** `fromDate` (yyyy-MM-dd): only adjustments confirmed on or after it. */
    listForTenants(tenantIds: string[], filter?: { status?: LedgerStatus; fromDate?: string }): Promise<Adjustment[]>;
    get(id: string): Promise<Adjustment | null>;
    /**
     * Inserts the pending adjustment and its allocations atomically. Rejects
     * (ApiError 400) allocations outside the original payment's periods, not
     * summing to the delta, or pushing a period outside [0, amount_due].
     * The tenant is taken from the original payment.
     */
    create(adjustment: NewAdjustment, allocations: NewAllocation[], pin: CorrectionPin): Promise<CorrectionResult<void>>;
    listAllocations(adjustmentId: string): Promise<AdjustmentAllocation[]>;
    rotateToken(id: string, tokenHash: string, expiresAt: string): Promise<boolean>;
  };
}

// ---- Tenant portal (A32): one tenant's own rows, read-only ----

/**
 * The reads a tenant's account page makes. The owner's repositories provide
 * them (the owner's tenant page) and so do the tenant's own (the portal), so
 * the shaping in src/server/services/tenantAccount.ts is written once.
 */
export interface TenantAccountReads {
  tenants: Pick<OwnerRepositories["tenants"], "get" | "accountSummary">;
  rentPeriods: Pick<OwnerRepositories["rentPeriods"], "page">;
  ledger: OwnerRepositories["ledger"];
  payments: Pick<OwnerRepositories["payments"], "listProofs" | "getProof">;
  occupancy: OwnerRepositories["occupancy"];
  rentRates: OwnerRepositories["rentRates"];
  properties: Pick<OwnerRepositories["properties"], "list">;
  units: Pick<OwnerRepositories["units"], "list">;
  tenantDocuments: Pick<OwnerRepositories["tenantDocuments"], "list" | "get">;
  appSettings: Pick<OwnerRepositories["appSettings"], "getDateFormat">;
}

/**
 * A signed-in tenant's data access (0033, D37): reads only, and only that
 * tenant's rows - the database enforces it (tenant_reader, RLS on
 * current_tenant_id()), whatever id a method is passed. There is no write.
 */
export interface TenantRepositories extends TenantAccountReads {
  records: {
    /** Whether this payment or adjustment is the tenant's own (false for anyone else's). */
    exists(kind: RecordType, id: string): Promise<boolean>;
  };
}

/** Writes the tenant session cookie (an opaque random token); the browser never reads it. */
export interface TenantSessionCookie {
  read(): Promise<string | null>;
  /** HttpOnly, Secure, SameSite=Lax, until `expiresAt`. */
  write(token: string, expiresAt: Date): Promise<void>;
  /** Best effort (a Server Component can't set cookies). Never throws. */
  clear(): Promise<void>;
}

export type NewTenantSession = Database["public"]["Tables"]["tenant_sessions"]["Insert"];

/**
 * Work that runs after the response is sent (Next's `after()`), so slow
 * outside calls - an SMS - don't show in the response time (A32: the timing
 * mustn't reveal who is a tenant). The task must catch its own errors.
 */
export interface AfterResponse {
  run(task: () => Promise<void>): void;
}

// ---- System access (bypasses the owner check) - only for flows that authorize some other way:
// the tenant confirm link (possession of the token), rent-period upkeep, rate limits and cron. ----

export interface SystemRepositories {
  /** For the pages without a session (/tenant/select, /confirm): the date format only. */
  appSettings: Pick<OwnerRepositories["appSettings"], "getDateFormat">;
  audit: {
    /** Logs an event for someone without an owner session (the tenant, a failed sign-in) or the system. */
    log(event: AuditEvent & { actorKind: AuditActorKind; actorId?: string | null }): Promise<void>;
  };
  locations: {
    get(locationCode: string): Promise<Location | null>;
  };
  properties: {
    get(propertyCode: string): Promise<Property | null>;
  };
  tenants: {
    get(id: string): Promise<Tenant | null>;
    /** Active and moved-out tenants with this phone, oldest first: who may sign in to the portal with it (A32). */
    listByPhone(phone: string): Promise<Tenant[]>;
  };
  /** Tenant portal sign-ins (0033, A32). */
  tenantSessions: {
    create(row: NewTenantSession): Promise<void>;
    /** The session for this token hash, if not revoked or expired. */
    findActive(tokenHash: string): Promise<TenantSession | null>;
    /** Points an active session at one of its phone's tenancies; false if it has ended. */
    choose(id: string, tenantId: string): Promise<boolean>;
    revoke(id: string): Promise<void>;
    /** Drops sessions that ended over a month ago; returns how many. */
    prune(): Promise<number>;
  };
  occupancy: {
    /** A tenant's tenancies, oldest first. */
    listForTenant(tenantId: string): Promise<UnitOccupancy[]>;
  };
  rentPeriods: {
    listByIds(ids: string[]): Promise<RentPeriod[]>;
    /**
     * Creates any missing periods from each tenant's lease start through
     * `throughMonth` (a month key), in one round trip. `tenantIds: null`
     * means every active tenant. Returns how many were created.
     */
    ensure(tenantIds: string[] | null, throughMonth: string): Promise<number>;
  };
  payments: {
    findByTokenHash(tokenHash: string): Promise<Payment | null>;
    /** For an adjustment receipt: the receipt number it corrects. */
    get(id: string): Promise<Payment | null>;
    listAllocations(paymentId: string): Promise<PaymentAllocation[]>;
    /** Proof files, appended to the tenant-signed receipt. */
    listProofs(paymentIds: string[]): Promise<PaymentProof[]>;
    /**
     * Records the tenant's signature, OTP time and signed receipt. Moves no
     * money (the payment counted when it was recorded). False if it was
     * already acknowledged (a racing acknowledgement won).
     */
    acknowledge(id: string, patch: AcknowledgementPatch): Promise<boolean>;
  };
  adjustments: {
    findByTokenHash(tokenHash: string): Promise<Adjustment | null>;
    /** For the tenant portal's receipt download, after the tenant's own read found it (A32). */
    get(id: string): Promise<Adjustment | null>;
    listAllocations(adjustmentId: string): Promise<AdjustmentAllocation[]>;
    acknowledge(id: string, patch: AcknowledgementPatch): Promise<boolean>;
  };
  /** An SMS code's provider reference between sending and checking it (0035, A34). `key`: a keyed hash of the phone. */
  otpSessions: {
    /** Saves the reference, replacing an earlier one for the same key. */
    save(key: string, reference: string, expiresAt: string): Promise<void>;
    /** The unexpired reference, or null. */
    get(key: string): Promise<string | null>;
    remove(key: string): Promise<void>;
    /** Drops expired ones; returns how many. */
    prune(): Promise<number>;
  };
  rateLimits: {
    /** Records one hit for `key`; false once it's over `limit` hits per `windowSeconds`. */
    hit(key: string, limit: number, windowSeconds: number): Promise<boolean>;
    /** Drops expired counters; returns how many. */
    prune(): Promise<number>;
  };
}

// ---- Auth (the owner's login session) ----

export interface AuthGateway {
  /** The signed-in account for the current request (and whether it is the app owner), or null. */
  getSession(): Promise<Session | null>;
  /**
   * Emails a one-time sign-in link that lands on `redirectTo`. Creates the
   * account only when `allowSignUp`; otherwise an unknown email gets nothing.
   */
  sendMagicLink(email: string, redirectTo: string, options: { allowSignUp: boolean }): Promise<void>;
  /** Dev only: creates the sign-in link without sending email. */
  generateMagicLink(email: string, redirectTo: string): Promise<string>;
  /** Signs in and sets the session cookies; false for a wrong email or password. */
  signInWithPassword(email: string, password: string): Promise<boolean>;
  /** Sets the signed-in account's password. */
  updatePassword(password: string): Promise<void>;
  /**
   * When the current session signed in (epoch seconds), from the verified
   * token, which keeps it across refreshes; null if it can't be told.
   */
  signedInAt(): Promise<number | null>;
  /**
   * For receipts, which the tenant's confirm flow renders without a session:
   * the owner's name (owner_profile, else the account's name or email) and
   * the name under the signature (signature_name, else the owner's name).
   */
  ownerNames(): Promise<{ owner: string; signature: string } | null>;
  /** Completes a PKCE sign-in and sets the session cookies. */
  exchangeCode(code: string): Promise<void>;
  /** Completes an implicit-flow sign-in and sets the session cookies. */
  setSession(accessToken: string, refreshToken: string): Promise<void>;
  signOut(): Promise<void>;
}

// ---- Private file storage (signatures, receipts) ----

export interface FileStorage {
  /** Fails if `path` already exists. */
  upload(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  download(path: string): Promise<Uint8Array>;
  signedUrl(path: string, expiresInSeconds: number): Promise<string>;
  /** Best-effort delete, for files whose ledger write didn't happen. Never throws. */
  remove(paths: string[]): Promise<void>;
}

// ---- SMS one-time codes (tenant sign-in, acknowledging a payment; A34) ----

/**
 * The provider that sends and checks SMS codes: Twilio Verify or 2Factor,
 * picked by OTP_PROVIDER. It generates and checks the code itself; the app
 * never sees or stores one.
 */
export interface OtpGateway {
  /**
   * Sends a code to the phone. Returns the provider's reference to check it
   * against (2Factor's session id), or null when it checks by phone alone
   * (Twilio Verify).
   */
  sendOtp(phoneE164: string): Promise<string | null>;
  /**
   * True only for the correct, unexpired code - false (not a throw) for a
   * wrong, expired or unknown one; throws only when the provider can't be
   * reached or refuses the request.
   */
  checkOtp(phoneE164: string, code: string, reference: string | null): Promise<boolean>;
}

// ---- Messaging (confirm links over WhatsApp / SMS) ----

export type NotifyChannel = PreferredChannel;

export interface Messaging {
  /** Sends on the preferred channel(s); `delivered` if at least one channel accepted it. */
  send(params: { toPhoneE164: string; channel: NotifyChannel; message: string }): Promise<{ delivered: boolean }>;
}
