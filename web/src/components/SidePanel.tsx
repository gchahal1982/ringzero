import { fmtClock, fmtUsd } from "../lib/format";
import type { CallRecord, StateResponse } from "../types";

function outcomeLabel(call: CallRecord): string {
  return call.outcome === "booked" ? "Booked" : "Answered";
}

export function SidePanel({ state, onOpenCheckout }: { state: StateResponse | null; onOpenCheckout: () => void }) {
  const stats = state?.stats ?? { bookedJobs: 0, recoveredRevenue: 0 };
  const calls = state?.calls ?? [];
  const price = state?.business.monthlyPrice ?? 299;
  const months = price > 0 ? Math.floor(stats.recoveredRevenue / price) : 0;

  return (
    <aside className="side">
      <section className="side-card revenue-card">
        <div className="section-label">Recovered revenue today</div>
        <div className="big-money" data-testid="recovered">
          {fmtUsd(stats.recoveredRevenue)}
        </div>
        <div className="revenue-meta">
          {stats.bookedJobs} job{stats.bookedJobs === 1 ? "" : "s"} booked &middot; {state?.business.avgJobValueNote ?? "assumes an $8,000 average HVAC job"}
        </div>
        <div className="revenue-foot">
          RingZero is {fmtUsd(price)}/mo &mdash; this pays for <b>{months}</b> months.
        </div>
        <button type="button" className="side-cta" onClick={onOpenCheckout}>
          Deploy on your business line &rarr;
        </button>
      </section>

      <section className="side-card">
        <div className="section-label">
          Today&rsquo;s calendar {state?.date.dateLabel ? <span className="label-dim">&middot; {state.date.dateLabel}</span> : null}
        </div>
        <ul className="slot-list">
          {(state?.slots ?? []).map((s) => (
            <li key={s.slot} className={s.available ? "slot" : "slot slot-booked"}>
              <span className="slot-mark">{s.available ? "○" : "●"}</span>
              <span className="slot-time">{s.slot}</span>
              <span className="slot-state">{s.available ? "open" : "booked"}</span>
            </li>
          ))}
          {!state && <li className="slot slot-empty">loading…</li>}
        </ul>
      </section>

      <section className="side-card">
        <div className="section-label">Call log</div>
        {calls.length === 0 ? (
          <div className="empty-log">No calls yet — press <b>Talk</b> or type a caller question.</div>
        ) : (
          <ul className="call-log" data-testid="call-log">
            {calls.map((c) => (
              <li key={c.id} className="log-item">
                <div className="log-top">
                  <span className="log-time">{fmtClock(c.startedAt)}</span>
                  <span className={"badge " + (c.outcome === "booked" ? "badge-booked" : "badge-info")}>{outcomeLabel(c)}</span>
                  <span className="log-model" title={c.servedModel}>
                    {c.servedModel}
                  </span>
                </div>
                <div className="log-line">&ldquo;{c.transcript}&rdquo;</div>
                <div className="log-reply">
                  → {c.booking ? c.booking.slot + " booked" : c.reply}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}
