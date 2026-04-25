// Metrics tab — Grafana iframe embed (sfu-overview dashboard).
// Tilt port-forwards Grafana to localhost:3000 by default. The dashboard's
// GF_SECURITY_ALLOW_EMBEDDING=true env var makes this load in an iframe.

export function Metrics() {
  return (
    <div className="dash">
      <div className="dash-toolbar">
        <span className="muted">Grafana — sfu-overview dashboard (port-forwarded by Tilt to :3000).</span>
      </div>
      <iframe
        src="http://localhost:3000/d/sfu-overview/sfu-overview?orgId=1&kiosk"
        loading="lazy"
        title="Grafana sfu-overview"
      />
    </div>
  );
}
