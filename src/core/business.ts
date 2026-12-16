export interface BusinessProfile {
  name: string;
  city: string;
  phone: string;
  timeZone: string;
  slots: string[];
  services: string[];
  monthlyPrice: number;
  avgJobValue: number;
  avgJobValueNote: string;
}

export const BUSINESS: BusinessProfile = {
  name: "Apex Air & Heat",
  city: "Austin, TX",
  phone: "(512) 555-0148",
  timeZone: "America/Chicago",
  slots: ["10:00 AM – 12:00 PM", "2:00 PM – 4:00 PM", "4:00 PM – 6:00 PM"],
  services: ["AC repair", "Heating repair", "Maintenance plans"],
  monthlyPrice: 299,
  avgJobValue: 8000,
  avgJobValueNote: "assumes a $8,000 average HVAC job (configurable)",
};

/** Date key (YYYY-MM-DD) and short label (e.g. "Wed, Dec 16") in the business timezone. */
export function dateParts(now: Date, timeZone: string = BUSINESS.timeZone): { dateKey: string; dateLabel: string } {
  const dateKey = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(now);
  return { dateKey, dateLabel };
}

export function smsConfirmation(args: {
  name?: string;
  dateLabel: string;
  slot: string;
  businessName?: string;
}): string {
  const biz = args.businessName ?? BUSINESS.name;
  const who = args.name && args.name.trim().length > 0 ? args.name.trim() : "there";
  return "Hi " + who + " — " + biz + " has you booked " + args.dateLabel + ", " + args.slot + ". We'll text when the tech is on the way.";
}
