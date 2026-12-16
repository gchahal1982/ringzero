import type { Booking } from "./types.js";

/** Slots still open: every configured window not already booked. */
export function availableSlots(allSlots: string[], bookings: Booking[]): string[] {
  const taken = new Set(bookings.map((b) => b.slot));
  return allSlots.filter((s) => !taken.has(s));
}
