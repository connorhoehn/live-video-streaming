interface AgentTileProps {
  displayName?: string;
  isPinned?: boolean;
  onPin?: () => void;
}

export function AgentTile({ displayName = 'AI Assistant', isPinned, onPin }: AgentTileProps) {
  return (
    <div
      className={['participant-tile', 'agent-tile', isPinned ? 'pinned' : ''].filter(Boolean).join(' ')}
      onClick={onPin}
      role={onPin ? 'button' : undefined}
      tabIndex={onPin ? 0 : undefined}
      aria-label={`${displayName}${isPinned ? ' (pinned)' : ''}`}
    >
      <div className="agent-avatar" aria-hidden="true">🤖</div>
      <div className="tile-footer">
        <span className="tile-role" aria-label="AI agent">🤖</span>
        <span className="tile-name">{displayName}</span>
      </div>
    </div>
  );
}
