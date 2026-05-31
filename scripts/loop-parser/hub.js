'use strict';

// scripts/loop-parser/hub.js — sqlite3 wrappers for the agent-hub.
// Writes directly to hub.db using node:sqlite (Node ≥22.5). The MCP
// server is per-Claude-session and not callable from a long-running
// shell script, so the parser uses the same SQLite file that MCP
// writes to (WAL mode handles concurrent access).
//
// Surface mirrors the MCP tool semantics: appendLog → INSERT logs +
// mirror to ~/.agent-hub/logs/<agent>.log; createTask → INSERT tasks
// + activity row of kind=task.create.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function isoNow() {
  return new Date().toISOString().replace(/\.\d+Z$/, '+00:00');
}

function open(dbPath = process.env.AGENT_HUB_DB || path.join(process.env.HOME, '.agent-hub', 'hub.db')) {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
  const hubDir = path.dirname(dbPath);
  const logsDir = path.join(hubDir, 'logs');

  return {
    findOpenTask(titleStub) {
      return db
        .prepare(
          "SELECT id, title, owner_agent, status FROM tasks WHERE title LIKE ? AND status IN ('open','claimed','blocked') ORDER BY id DESC LIMIT 1"
        )
        .get(`%${titleStub}%`);
    },
    findDoneTask(titleStub) {
      return db
        .prepare(
          "SELECT id, summary FROM tasks WHERE title LIKE ? AND status = 'done' ORDER BY id DESC LIMIT 1"
        )
        .get(`%${titleStub}%`);
    },
    appendLog(agentName, message) {
      const now = isoNow();
      db.prepare("INSERT INTO logs(agent_name, message, created_at) VALUES (?, ?, ?)").run(
        agentName, message, now
      );
      try {
        fs.mkdirSync(logsDir, { recursive: true });
        fs.appendFileSync(path.join(logsDir, `${agentName}.log`), `[${now}] ${message}\n`);
      } catch (_) { /* best-effort mirror */ }
    },
    findOpenBlocker(taskId) {
      return db
        .prepare("SELECT id, reason FROM blockers WHERE task_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1")
        .get(taskId);
    },
    raiseBlocker(agentName, taskId, reason) {
      const now = isoNow();
      const info = db
        .prepare("INSERT INTO blockers(agent_name, task_id, reason, status, created_at) VALUES (?, ?, ?, 'open', ?)")
        .run(agentName, taskId, reason, now);
      if (taskId) {
        db.prepare("UPDATE tasks SET status = 'blocked' WHERE id = ?").run(taskId);
      }
      db.prepare("INSERT INTO activity(agent_name, kind, detail, created_at) VALUES (?, 'blocker.raise', ?, ?)")
        .run(agentName, `task=${taskId || 'global'} reason=${reason.split('\n')[0].slice(0, 160)}`, now);
      return Number(info.lastInsertRowid);
    },
    createTask({ title, description = '', owner = null, priority = 3 }) {
      const now = isoNow();
      const info = db
        .prepare(
          "INSERT INTO tasks(title, description, owner_agent, priority, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)"
        )
        .run(title, description, owner, priority, now);
      const taskId = Number(info.lastInsertRowid);
      db.prepare(
        "INSERT INTO activity(agent_name, kind, detail, created_at) VALUES (?, 'task.create', ?, ?)"
      ).run(owner || 'unknown', `#${taskId} ${title}`, now);
      return taskId;
    },
    close() { db.close(); },
  };
}

module.exports = { open, isoNow };
