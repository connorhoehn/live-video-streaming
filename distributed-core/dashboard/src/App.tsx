import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthGate } from './components/AuthGate';
import { ErrorBoundary } from './components/ErrorBoundary';
import { DashboardLayout } from './layouts/DashboardLayout';
import { OverviewPage } from './pages/Overview';
import { TopologyPage } from './pages/Topology';
import { NodesPage } from './pages/Nodes';
import { MetricsPage } from './pages/Metrics';
import { AlertsPage } from './pages/Alerts';
import { ConsumersPage } from './pages/Consumers';
import { ServicesPage } from './pages/Services';
import { ScalingPage } from './pages/Scaling';
import { PoliciesPage } from './pages/Policies';
import { RunbooksPage } from './pages/Runbooks';
import { ResourcesPage } from './pages/Resources';
import { ResourceProvisionPage } from './pages/ResourceProvision';
import { ApplicationsPage } from './pages/Applications';
import { AuthProvider } from './hooks/useAuth';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: 1,
    },
  },
});

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ReactQueryDevtools initialIsOpen={false} />
      <BrowserRouter>
        <AuthProvider>
          <AuthGate>
            <Routes>
              <Route element={<DashboardLayout />}>
                <Route path="/" element={<ErrorBoundary><OverviewPage /></ErrorBoundary>} />
                <Route path="/topology" element={<ErrorBoundary><TopologyPage /></ErrorBoundary>} />
                <Route path="/nodes" element={<ErrorBoundary><NodesPage /></ErrorBoundary>} />
                <Route path="/metrics" element={<ErrorBoundary><MetricsPage /></ErrorBoundary>} />
                <Route path="/alerts" element={<ErrorBoundary><AlertsPage /></ErrorBoundary>} />
                <Route path="/consumers" element={<ErrorBoundary><ConsumersPage /></ErrorBoundary>} />
                <Route path="/services" element={<ErrorBoundary><ServicesPage /></ErrorBoundary>} />
                <Route path="/scaling" element={<ErrorBoundary><ScalingPage /></ErrorBoundary>} />
                <Route path="/policies" element={<ErrorBoundary><PoliciesPage /></ErrorBoundary>} />
                <Route path="/runbooks" element={<ErrorBoundary><RunbooksPage /></ErrorBoundary>} />
                <Route path="/resources" element={<ErrorBoundary><ResourcesPage /></ErrorBoundary>} />
                <Route path="/resources/provision" element={<ErrorBoundary><ResourceProvisionPage /></ErrorBoundary>} />
                <Route path="/applications" element={<ErrorBoundary><ApplicationsPage /></ErrorBoundary>} />
              </Route>
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </AuthGate>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
