import type { DeskStore } from "./desk.js";
import type { Booking, CallRecord } from "./types.js";

/** In-memory store for the CLI, tests and KV-less local dev. */
export class MemoryStore implements DeskStore {
  private bookings = new Map<string, Booking[]>();
  private calls = new Map<string, CallRecord>();

  async getBookings(dateKey: string): Promise<Booking[]> {
    return [...(this.bookings.get(dateKey) ?? [])];
  }

  async addBooking(booking: Booking): Promise<void> {
    const list = this.bookings.get(booking.dateKey) ?? [];
    list.push(booking);
    this.bookings.set(booking.dateKey, list);
  }

  async addCall(call: CallRecord): Promise<void> {
    this.calls.set(call.id, call);
  }

  async listCalls(): Promise<CallRecord[]> {
    return [...this.calls.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
}
