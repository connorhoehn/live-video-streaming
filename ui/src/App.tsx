import { Routes, Route, Navigate } from 'react-router';
import { UIProvider } from './components/UIProvider';
import { DashboardLayout } from './layouts/DashboardLayout';
import { ChannelList } from './routes/channels/ChannelList';
import { ChannelDetail } from './routes/channels/ChannelDetail';
import { ChannelStudio } from './routes/channels/ChannelStudio';
import { ChannelWatch } from './routes/channels/ChannelWatch';
import { ChannelHls } from './routes/channels/ChannelHls';
import { NodeList } from './routes/nodes/NodeList';
import { NodeDetail } from './routes/nodes/NodeDetail';
import { ClusterOverview } from './routes/cluster/ClusterOverview';
import { RecordingList } from './routes/recordings/RecordingList';
import { MetricsOverview } from './routes/metrics/MetricsOverview';
import { TestClient } from './routes/TestClient';
import { DashboardRedirect, StudioRedirect, WatchRedirect, HlsRedirect } from './routes/redirects';

export function App() {
  return (
    <UIProvider>
      <Routes>
        {/* Main layout with sidebar */}
        <Route element={<DashboardLayout />}>
          <Route index element={<Navigate to="/channels" replace />} />
          <Route path="/channels" element={<ChannelList />} handle={{ crumb: 'Channels' }} />
          <Route path="/channels/:arn" element={<ChannelDetail />} handle={{ crumb: 'Detail' }} />
          <Route path="/channels/:arn/studio" element={<ChannelStudio />} handle={{ crumb: 'Studio' }} />
          <Route path="/channels/:arn/watch" element={<ChannelWatch />} handle={{ crumb: 'Watch' }} />
          <Route path="/channels/:arn/hls" element={<ChannelHls />} handle={{ crumb: 'HLS' }} />
          <Route path="/nodes" element={<NodeList />} handle={{ crumb: 'Nodes' }} />
          <Route path="/nodes/:nodeId" element={<NodeDetail />} handle={{ crumb: 'Detail' }} />
          <Route path="/cluster" element={<ClusterOverview />} handle={{ crumb: 'Cluster' }} />
          <Route path="/recordings" element={<RecordingList />} handle={{ crumb: 'Recordings' }} />
          <Route path="/metrics" element={<MetricsOverview />} handle={{ crumb: 'Metrics' }} />
          <Route path="/test" element={<TestClient />} handle={{ crumb: 'Test' }} />
        </Route>

        {/* Legacy redirects */}
        <Route path="/dashboard" element={<DashboardRedirect />} />
        <Route path="/studio" element={<StudioRedirect />} />
        <Route path="/watch" element={<WatchRedirect />} />
        <Route path="/hls" element={<HlsRedirect />} />

        {/* Catch-all */}
        <Route path="*" element={<Navigate to="/channels" replace />} />
      </Routes>
    </UIProvider>
  );
}
