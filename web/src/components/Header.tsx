import type { Health } from "../types";

export function RingLogo() {
  return (
    <svg className="ring-logo" viewBox="0 0 40 40" width="30" height="30" aria-hidden="true">
      <circle cx="20" cy="20" r="15" fill="none" stroke="currentColor" strokeWidth="2.4" opacity="0.28" />
      <path d="M20 5 A15 15 0 0 1 35 20" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
      <circle cx="20" cy="20" r="4.6" fill="currentColor" />
    </svg>
  );
}

export function Header({ health, onOpenCheckout }: { health: Health | null; onOpenCheckout: () => void }) {
  const nexus = health ? (health.hasNexusKey ? "pill-live" : "pill-warn") : "pill-idle";
  const voice = health ? (health.hasVoiceKey ? "pill-live" : "pill-warn") : "pill-idle";
  return (
    <header className="topbar">
      <div className="brand">
        <RingLogo />
        <span className="brand-name">RingZero</span>
        <span className="brand-tag">AI front desk</span>
      </div>
      <div className="status-row">
        <span className={"pill " + nexus}>
          <span className="dot" />
          {health ? (health.hasNexusKey ? "Nexus Auto live" : "Nexus key missing") : "connecting…"}
        </span>
        <span className={"pill " + voice}>
          <span className="dot" />
          {health ? (health.hasVoiceKey ? "Cartesia sonic-3 live" : "Voice key missing") : "voice…"}
        </span>
        <button type="button" className="cta-header" onClick={onOpenCheckout} data-testid="header-get-ringzero">
          Get RingZero · $299/mo
        </button>
      </div>
    </header>
  );
}
