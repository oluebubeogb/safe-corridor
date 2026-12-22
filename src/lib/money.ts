/** Fares and payments are stored as integer kobo (100 kobo = ₦1). Forms and CSVs accept naira. */

export function nairaToKobo(input: string | number | null | undefined): number | null {
  if (input == null || input === "") return null;
  const s = String(input).trim().replace(/[₦N,\s]/gi, "");
  if (!s) return null;
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000) return null;
  return Math.round(n * 100);
}

/** Parse a fare from a form or CSV. Values of 1_000 and above are treated as naira (₦45,000 → 4_500_000 kobo). */
export function parseFareNaira(input: string | number | null | undefined): number | null {
  return nairaToKobo(input);
}

export function koboToNairaNumber(kobo: number): number {
  return Math.round(kobo) / 100;
}

/** "₦45,000" or "₦19,500.50" */
export function formatNaira(kobo: number | null | undefined): string {
  if (kobo == null || !Number.isFinite(kobo)) return "—";
  const n = koboToNairaNumber(kobo);
  const formatted = new Intl.NumberFormat("en-NG", { minimumFractionDigits: n % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 }).format(n);
  return `₦${formatted}`;
}

const COMPACT = new Intl.NumberFormat("en-NG", { notation: "compact", maximumFractionDigits: 1 });
const COMPACT_NGN = new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", notation: "compact", maximumFractionDigits: 1 });

/** Counts for cards and tiles: 9,999 stays exact; 10,000 becomes "10K", 288,214 becomes "288.2K". */
export function formatCompact(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return Math.abs(n) < 10_000 ? new Intl.NumberFormat("en-NG").format(n) : COMPACT.format(n);
}

/** Naira for cards and tiles: under ₦1M stays exact; ₦648,481,500 becomes "₦648.5M". */
export function formatNairaCompact(kobo: number | null | undefined): string {
  if (kobo == null || !Number.isFinite(kobo)) return "—";
  const n = koboToNairaNumber(kobo);
  return Math.abs(n) < 1_000_000 ? formatNaira(kobo) : COMPACT_NGN.format(n);
}

export const PAYMENT_METHODS = ["cash", "transfer", "card"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export function parsePaymentMethod(s: string | null | undefined): PaymentMethod | null {
  const v = String(s ?? "").trim().toLowerCase();
  return (PAYMENT_METHODS as readonly string[]).includes(v) ? (v as PaymentMethod) : null;
}
