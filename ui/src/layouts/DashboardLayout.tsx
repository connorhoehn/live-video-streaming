import { Outlet, NavLink, useLocation, useNavigate } from 'react-router';
import {
  AppShell,
  AppBrand,
  NavRail,
  Chip,
  Inline,
  ThemeModeToggle,
  useRailFold,
  PlayCircleIcon,
  VideoCallIcon,
  DesktopIcon,
  GraphIcon,
  HistoryIcon,
  ChartIcon,
  type NavRailItem,
} from '@connorhoehn/ui-components/shared';
import { useThemeMode } from '../hooks/useThemeMode';
import { useErrorBanner } from '../components/UIProvider';
import { TokenGate } from '../components/TokenGate';

/**
 * Local-dev only: derive which SFU pod this tab is bound to from the
 * host port. The Tiltfile fans out staggered port-forwards
 * (sfu-0 → :3901, sfu-1 → :3911, sfu-2 → :3921), so the port we
 * connected on uniquely identifies the pod handling our requests.
 * Returns null in production / cloud where ports aren't staggered.
 */
function currentSfuLabel(): string | null {
  if (typeof window === 'undefined') return null;
  const h = window.location.hostname;
  if (h !== 'localhost' && h !== '127.0.0.1') return null;
  const port = parseInt(window.location.port || '0', 10);
  if (!port || port < 3901 || port > 3990) return null;
  const ordinal = Math.floor((port - 3901) / 10);
  return `sfu-${ordinal}`;
}

const NAV_ITEMS: NavRailItem[] = [
  { to: '/channels', label: 'Channels', icon: <PlayCircleIcon /> },
  { to: '/hangout', label: 'Hangouts', icon: <VideoCallIcon /> },
  { to: '/nodes', label: 'Nodes', icon: <DesktopIcon /> },
  { to: '/cluster', label: 'Cluster', icon: <GraphIcon /> },
  { to: '/recordings', label: 'Recordings', icon: <HistoryIcon /> },
  { to: '/metrics', label: 'Metrics', icon: <ChartIcon /> },
];

export function DashboardLayout() {
  const sfu = currentSfuLabel();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [mode, setMode] = useThemeMode();
  const fold = useRailFold({ storageKey: 'sfu-ops.nav-rail' });
  const errorBanner = useErrorBanner();

  return (
    <AppShell
      layout="fill"
      toastRegion={null}
      sidebarWidth={200}
      sidebarFold={fold}
      sidebarLabel="Primary"
      apiDegraded={errorBanner}
      header={
        <>
          <AppBrand
            name="SFU Ops"
            size="sm"
            href="/ui/channels"
            onClick={(e) => { e.preventDefault(); navigate('/channels'); }}
          />
          {sfu ? (
            <Chip size="sm" tone="info" title="The SFU pod this tab's API calls reach">
              Bound to {sfu}
            </Chip>
          ) : null}
          <Inline className="ml-auto">
            <ThemeModeToggle mode={mode} onModeChange={setMode} />
          </Inline>
        </>
      }
      sidebar={
        <NavRail
          aria-label="Primary"
          items={NAV_ITEMS}
          activeHref={pathname}
          renderLink={(item, { href: _href, ...props }) => (
            <NavLink to={item.to ?? '/'} {...props} />
          )}
        />
      }
    >
      <TokenGate>
        <Outlet />
      </TokenGate>
    </AppShell>
  );
}
