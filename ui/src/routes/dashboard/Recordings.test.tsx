import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';

// --- ui-components mock (must be hoisted before importing Recordings) ----
//
// The real `@connorhoehn/ui-components/video` chunk dynamic-imports hls.js
// via TranscriptOverlay, which vitest can't resolve from the dist bundle.
// We stub the two components Recordings actually uses with simple
// passthroughs that preserve the contract surfaces (header/footer slots,
// onClick, data attributes the tests assert against).
import type { ReactNode } from 'react';
vi.mock('@connorhoehn/ui-components/video', () => ({
  RecordingRow: ({ id, label, onClick }: { id: string; label?: string; onClick?: (id: string) => void }) => (
    <div
      data-testid="recording-row"
      data-recording-id={id}
      onClick={() => onClick?.(id)}
    >
      {label}
    </div>
  ),
  VideoPlayerModal: ({
    title, header, footer, sources, onClose,
  }: {
    title?: string;
    header?: ReactNode;
    footer?: ReactNode;
    sources: Array<{ url: string; label?: string }>;
    onClose: () => void;
  }) => (
    <div data-testid="video-modal" role="dialog" aria-label={title}>
      <div data-testid="modal-header">{header}</div>
      <ul data-testid="modal-sources">
        {sources.map((s, i) => (
          <li key={`${i}:${s.url}`} data-source-label={s.label || ''}>{s.label}</li>
        ))}
      </ul>
      <div data-testid="modal-footer">{footer}</div>
      <button onClick={onClose}>close</button>
    </div>
  ),
}));
vi.mock('@connorhoehn/ui-components/shared', () => ({
  Button: ({ children, onClick, disabled, title }: { children: ReactNode; onClick?: () => void; disabled?: boolean; title?: string }) => (
    <button onClick={onClick} disabled={disabled} title={title}>{children}</button>
  ),
  Chip: ({ children, title, icon }: { children: ReactNode; title?: string; icon?: ReactNode; [k: string]: unknown }) => (
    <span title={title}>{icon}{children}</span>
  ),
}));

import { Recordings, type RecordingWithChannel } from './Recordings';
import { api, ApiError, type ComposeJobStatus, type ComposeJobAccepted } from '../../lib/api';
import type { UseChannelsResult } from '../../hooks/useChannels';

// --- api mock ------------------------------------------------------------
//
// We mock the full surface that Recordings reaches into:
//   - listRecordings: feeds the items grid
//   - composeRecording: POST /compose entry
//   - getComposeJob: poll status endpoint
//   - mintPlaybackToken: media URLs carry a playback token
//
// Tests override per-test via vi.mocked().
vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return {
    ...actual,
    api: {
      listRecordings: vi.fn(),
      composeRecording: vi.fn(),
      getComposeJob: vi.fn(),
      mintPlaybackToken: vi.fn(async () => ({ token: 'playback-tok', expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
    },
  };
});

// --- UIProvider mock ----------------------------------------------------
//
// Recordings calls useUI().notify in the modal. We capture every call so
// the success/failure messages can be asserted.
const mockNotify = vi.fn();
vi.mock('../../components/UIProvider', () => ({
  useUI: () => ({
    notify: mockNotify,
    showError: vi.fn(),
    clearError: vi.fn(),
    confirmAction: vi.fn(() => Promise.resolve(true)),
  }),
}));

// --- ui-components stubs ------------------------------------------------
//
// VideoPlayerModal renders an internal <video> — happy-dom can handle it
// thanks to test-setup, but we still want to assert against header slot
// contents (the Compose button + progress bar). Pass through the slot so
// the real component's behavior is preserved.

function makeChannels(): UseChannelsResult {
  return {
    channels: [{ arn: 'arn:test:ch1', name: 'Channel One' }],
    producers: [],
    lastPolledAt: null,
    error: null,
    refresh: vi.fn(async () => {}),
    setOptimistic: vi.fn(),
    removeChannel: vi.fn(),
    upsertChannel: vi.fn(),
  };
}

function makeRecording(overrides: Partial<RecordingWithChannel> = {}): RecordingWithChannel {
  return {
    recordingId: 'rec-1',
    startedAt: '2026-06-01T12:00:00Z',
    durationMs: 60_000,
    arn: 'arn:test:ch1',
    channelName: 'Channel One',
    tracks: [
      { participantId: 'aaaaaa11', file: 'arn_test_ch1/rec-1/peer_leg-001.mp4', sizeBytes: 1024 },
      { participantId: 'bbbbbb22', file: 'arn_test_ch1/rec-1/peer_leg-002.mp4', sizeBytes: 2048 },
    ],
    ...overrides,
  };
}

async function openModal(rec: RecordingWithChannel) {
  vi.mocked(api.listRecordings).mockResolvedValue([rec]);
  const channels = makeChannels();
  render(<Recordings channels={channels} />);
  await waitFor(() => expect(screen.getByText('Channel One')).toBeTruthy());
  // Click the card to open the modal.
  fireEvent.click(screen.getByText('Channel One'));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Recordings — card badges', () => {
  it('renders Grid badge when composedSegment is present', async () => {
    const rec = makeRecording({
      composedSegment: { url: 'file:///x/composed.mp4', size: 5000, legCount: 2 },
    });
    vi.mocked(api.listRecordings).mockResolvedValue([rec]);
    render(<Recordings channels={makeChannels()} />);

    await waitFor(() => expect(screen.getByText('Channel One')).toBeTruthy());
    const badge = screen.getByTestId('card-badge');
    expect(badge.getAttribute('data-variant')).toBe('grid');
  });

  it('renders Speakers badge when only one non-empty leg', async () => {
    const rec = makeRecording({
      tracks: [
        { participantId: 'p1', file: 'x/peer_leg-001.mp4', sizeBytes: 100 },
        { participantId: 'p2', file: 'x/peer_leg-002.mp4', sizeBytes: 0 },
      ],
    });
    vi.mocked(api.listRecordings).mockResolvedValue([rec]);
    render(<Recordings channels={makeChannels()} />);

    await waitFor(() => expect(screen.getByText('Channel One')).toBeTruthy());
    const badge = screen.getByTestId('card-badge');
    expect(badge.getAttribute('data-variant')).toBe('speakers');
  });

  it('renders Needs-compose badge when ≥2 non-empty legs and no composedSegment', async () => {
    const rec = makeRecording();
    vi.mocked(api.listRecordings).mockResolvedValue([rec]);
    render(<Recordings channels={makeChannels()} />);

    await waitFor(() => expect(screen.getByText('Channel One')).toBeTruthy());
    const badge = screen.getByTestId('card-badge');
    expect(badge.getAttribute('data-variant')).toBe('needs-compose');
  });
});

describe('Recordings — needs-compose filter chip', () => {
  it('renders chip with count when ≥1 recording needs compose', async () => {
    vi.mocked(api.listRecordings).mockResolvedValue([
      makeRecording({ recordingId: 'rec-1' }),
      makeRecording({ recordingId: 'rec-2' }),
      makeRecording({
        recordingId: 'rec-3',
        composedSegment: { url: 'file:///composed.mp4', size: 1 },
      }),
    ]);
    render(<Recordings channels={makeChannels()} />);

    await waitFor(() => expect(screen.getByTestId('needs-compose-chip')).toBeTruthy());
    const chip = screen.getByTestId('needs-compose-chip');
    expect(chip.textContent).toContain('2 recordings need composing');
  });

  it('clicking the chip filters the grid to only needs-compose items', async () => {
    vi.mocked(api.listRecordings).mockResolvedValue([
      makeRecording({ recordingId: 'rec-1' }),
      makeRecording({
        recordingId: 'rec-2',
        composedSegment: { url: 'file:///composed.mp4', size: 1 },
      }),
    ]);
    render(<Recordings channels={makeChannels()} />);

    await waitFor(() => expect(screen.getByTestId('needs-compose-chip')).toBeTruthy());
    // Before click: both cards shown.
    expect(screen.getAllByTestId('card-badge')).toHaveLength(2);

    fireEvent.click(screen.getByText(/recording.*need.*composing/i));
    // After click: only the one with needs-compose badge survives.
    const badges = screen.getAllByTestId('card-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0].getAttribute('data-variant')).toBe('needs-compose');
  });
});

describe('Recordings — Compose grid button', () => {
  it('renders Compose grid when missing composedSegment + ≥2 non-empty tracks', async () => {
    await openModal(makeRecording());
    const btn = await screen.findByTestId('compose-button');
    expect(btn.textContent).toContain('Compose grid');
  });

  it('does NOT render Compose grid when <2 non-empty tracks', async () => {
    await openModal(makeRecording({
      tracks: [
        { participantId: 'p1', file: 'x/peer_leg-001.mp4', sizeBytes: 100 },
        { participantId: 'p2', file: 'x/peer_leg-002.mp4', sizeBytes: 0 },
      ],
    }));
    expect(screen.queryByTestId('compose-button')).toBeNull();
  });

  it('does NOT render Compose grid when composedSegment already present', async () => {
    await openModal(makeRecording({
      composedSegment: { url: 'file:///composed.mp4', size: 1 },
    }));
    expect(screen.queryByTestId('compose-button')).toBeNull();
  });
});

describe('Recordings — compose flow', () => {
  it('happy path: POST then poll until status=ok', async () => {
    const accepted: ComposeJobAccepted = { composeJobId: 'job-1', status: 'queued' };
    vi.mocked(api.composeRecording).mockResolvedValue(accepted);

    // First poll: running 50%. Second poll: ok.
    const running: ComposeJobStatus = { composeJobId: 'job-1', status: 'running', progressPct: 50 };
    const okResult: ComposeJobStatus = {
      composeJobId: 'job-1',
      status: 'ok',
      composedSegment: { url: 'file:///x/composed.mp4', size: 5000, legCount: 2 },
    };
    vi.mocked(api.getComposeJob)
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(okResult);

    await openModal(makeRecording());
    fireEvent.click(await screen.findByTestId('compose-button'));

    // First poll fires immediately after POST resolves.
    await waitFor(() => expect(api.composeRecording).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.getComposeJob).toHaveBeenCalledTimes(1));

    // Advance the 1.5s interval to trigger the next poll → 'ok'.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });

    await waitFor(() => expect(api.getComposeJob).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockNotify).toHaveBeenCalledWith(
      'Grid composed',
      'success',
    ));
  });

  it('409 in-progress: skips POST-retry and polls the returned jobId', async () => {
    const conflict = new ApiError('409 Conflict', 409, '/compose', {
      composeJobId: 'job-existing',
      status: 'running',
    });
    vi.mocked(api.composeRecording).mockRejectedValue(conflict);

    const okResult: ComposeJobStatus = {
      composeJobId: 'job-existing',
      status: 'ok',
      composedSegment: { url: 'file:///x/composed.mp4', size: 5000 },
    };
    vi.mocked(api.getComposeJob).mockResolvedValue(okResult);

    await openModal(makeRecording());
    fireEvent.click(await screen.findByTestId('compose-button'));

    // Exactly one POST call (no retry), and the poll target is the
    // jobId from the 409 body (not a fresh one).
    await waitFor(() => expect(api.composeRecording).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.getComposeJob).toHaveBeenCalledWith(
      'arn:test:ch1', 'rec-1', 'job-existing',
    ));
    // Ensure no second POST was issued.
    expect(api.composeRecording).toHaveBeenCalledTimes(1);
  });

  it('failed job: surfaces error via notify + footer error slot', async () => {
    vi.mocked(api.composeRecording).mockResolvedValue({ composeJobId: 'job-1', status: 'queued' });
    vi.mocked(api.getComposeJob).mockResolvedValue({
      composeJobId: 'job-1',
      status: 'failed',
      error: 'ffmpeg crashed',
    });

    await openModal(makeRecording());
    fireEvent.click(await screen.findByTestId('compose-button'));

    await waitFor(() => expect(mockNotify).toHaveBeenCalledWith(
      'Compose failed: ffmpeg crashed',
      'error',
    ));
    await waitFor(() => {
      const err = screen.getByTestId('compose-error');
      expect(err.textContent).toContain('ffmpeg crashed');
    });
  });
});
