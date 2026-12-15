export function SettingsSection({ title, copy, children }: { title: string; copy?: string; children: React.ReactNode }) {
  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <div className="settings-section-title">{title}</div>
        {copy && <div className="settings-section-copy">{copy}</div>}
      </div>
      {children}
    </section>
  );
}

export function SettingsRow({ label, copy, children }: { label: string; copy?: string; children: React.ReactNode }) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <div className="settings-row-label">{label}</div>
        {copy && <div className="settings-row-copy">{copy}</div>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}
