'use strict';

// RFC 5545 ICS builder — minimal VEVENT for session calendar export (hub#1199).

function foldLine(line) {
  // RFC 5545 §3.1: lines >75 octets must be folded at 75 with CRLF + SPACE.
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let pos = 0;
  while (pos < bytes.length) {
    parts.push(bytes.slice(pos, pos + (parts.length === 0 ? 75 : 74)).toString('utf8'));
    pos += parts.length === 1 ? 75 : 74;
  }
  return parts.join('\r\n ');
}

function escapeText(s) {
  return (s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

function toIcsDate(iso) {
  // Convert ISO 8601 to ICS YYYYMMDDTHHMMSSZ
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function buildIcs({ sessionId, title, description, ownerId, startIso, endIso, publicUrl }) {
  const dtstart = toIcsDate(startIso);
  const dtend = toIcsDate(endIso);
  const now = toIcsDate(new Date().toISOString());
  const uid = `${sessionId}@lvs`;

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//LVS//Live Video Streaming//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${now}`,
    dtstart ? `DTSTART:${dtstart}` : null,
    dtend ? `DTEND:${dtend}` : null,
    `SUMMARY:${escapeText(title || 'Live Session')}`,
    description ? `DESCRIPTION:${escapeText(description)}` : null,
    ownerId ? `ORGANIZER;CN=${escapeText(ownerId)}:mailto:noreply@lvs.local` : null,
    publicUrl ? `URL:${publicUrl}` : null,
    'END:VEVENT',
    'END:VCALENDAR',
  ].filter(Boolean);

  return lines.map(foldLine).join('\r\n') + '\r\n';
}

module.exports = { buildIcs };
