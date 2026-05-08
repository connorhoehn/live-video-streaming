export function Metrics() {
  return (
    <div>
      <div className="flex gap-2 mb-3 items-center flex-wrap">
        <span className="text-[var(--muted)] text-xs">Grafana — sfu-overview dashboard (port-forwarded by Tilt to :3000).</span>
      </div>
      <iframe
        className="w-full h-[80vh] border border-[var(--border)] rounded-md bg-white"
        src="http://localhost:3000/d/sfu-overview/sfu-overview?orgId=1&kiosk"
        loading="lazy"
        title="Grafana sfu-overview"
      />
    </div>
  );
}
