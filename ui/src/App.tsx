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
import { HangoutLobby } from './routes/hangout/HangoutLobby';
import { HangoutRoom } from './routes/hangout/HangoutRoom';
import { DashboardRedirect, StudioRedirect, WatchRedirect, HlsRedirect } from './routes/redirects';

export function App() {
  return (
    <UIProvider>
      <Routes>
        {/* Main layout with sidebar */}
        <Route element={<DashboardLayout />}>
          <Route index element={<Navigate to="/channels" replace />} />
          <Route path="/channels" element={<ChannelList />} />
          <Route path="/channels/:arn" element={<ChannelDetail />} />
          <Route path="/channels/:arn/studio" element={<ChannelStudio />} />
          <Route path="/channels/:arn/watch" element={<ChannelWatch />} />
          <Route path="/channels/:arn/hls" element={<ChannelHls />} />
          <Route path="/nodes" element={<NodeList />} />
          <Route path="/nodes/:nodeId" element={<NodeDetail />} />
          <Route path="/cluster" element={<ClusterOverview />} />
          <Route path="/recordings" element={<RecordingList />} />
          <Route path="/metrics" element={<MetricsOverview />} />
          <Route path="/hangout" element={<HangoutLobby />} />
          <Route path="/hangout/:arn" element={<HangoutRoom />} />
          <Route path="/test" element={<TestClient />} />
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
