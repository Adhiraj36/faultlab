export default function Panel({ title, right, children, className = '', bodyClass = 'p-4' }) {
  return (
    <section className={`rounded-lg border border-line bg-panel shadow-[0_1px_0_rgba(255,255,255,0.03)_inset] ${className}`}>
      <header className="flex min-h-11 items-center justify-between gap-3 border-b border-line px-4 py-2">
        <h2 className="label">{title}</h2>
        {right && <div className="text-xs text-ink-2">{right}</div>}
      </header>
      <div className={bodyClass}>{children}</div>
    </section>
  );
}
