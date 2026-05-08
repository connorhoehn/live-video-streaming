import { Navigate, useSearchParams } from 'react-router';

export function DashboardRedirect() {
  const [params] = useSearchParams();
  const tab = params.get('tab');
  const map: Record<string, string> = {
    channels: '/channels',
    nodes: '/nodes',
    cluster: '/cluster',
    recordings: '/recordings',
    metrics: '/metrics',
  };
  return <Navigate to={map[tab || ''] || '/channels'} replace />;
}

export function StudioRedirect() {
  const [params] = useSearchParams();
  const arn = params.get('arn');
  if (arn) return <Navigate to={`/channels/${encodeURIComponent(arn)}/studio`} replace />;
  return <Navigate to="/channels" replace />;
}

export function WatchRedirect() {
  const [params] = useSearchParams();
  const arn = params.get('arn');
  if (arn) return <Navigate to={`/channels/${encodeURIComponent(arn)}/watch`} replace />;
  return <Navigate to="/channels" replace />;
}

export function HlsRedirect() {
  const [params] = useSearchParams();
  const arn = params.get('arn');
  if (arn) return <Navigate to={`/channels/${encodeURIComponent(arn)}/hls`} replace />;
  return <Navigate to="/channels" replace />;
}
