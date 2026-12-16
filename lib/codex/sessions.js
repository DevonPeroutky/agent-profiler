// @ts-check
// Locate Codex rollout JSONL files and build explicit thread-parent groups.
// Metadata is read from the first session_meta row; transcript contents stay
// inside the adapter and are re-read by readTranscript().

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const ROLLOUT_RE = /^rollout-.+-([0-9a-fA-F-]{36})\.jsonl$/;

/** @typedef {import('../adapters/types.d.ts').SessionFile} SessionFile */

/** @typedef {{ sessionId: string, parentSessionId: string | null, role: string | null, nickname: string | null, agentPath: string | null, metadataIncomplete: boolean, mainPath: string, mtimeMs: number, ctimeMs: number, inode: number, sizeBytes: number }} ThreadFile */

/**
 * Read only the metadata row needed to index this rollout. Stop after the
 * first session_meta row and bound the read so malformed files stay cheap.
 * @param {string} filePath
 */
function readThreadMetadata(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(65536);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const first = buffer.toString('utf8', 0, bytes).split('\n').find(Boolean);
    if (!first) return null;
    const row = JSON.parse(first);
    if (row?.type !== 'session_meta' || !row.payload || typeof row.payload !== 'object')
      return null;
    const p = row.payload;
    const source = p.source?.subagent?.thread_spawn ?? p.source?.subagent ?? {};
    const topParent =
      typeof p.parent_thread_id === 'string' && p.parent_thread_id ? p.parent_thread_id : null;
    const sourceParent =
      typeof source.parent_thread_id === 'string' && source.parent_thread_id
        ? source.parent_thread_id
        : null;
    return {
      sessionId: typeof p.id === 'string' ? p.id : '',
      // Conflicting explicit sources do not justify attaching the thread.
      parentSessionId:
        topParent && sourceParent && topParent !== sourceParent
          ? null
          : (topParent ?? sourceParent),
      role:
        (typeof p.agent_role === 'string' && p.agent_role) ||
        (typeof source.agent_role === 'string' && source.agent_role) ||
        null,
      nickname:
        (typeof p.agent_nickname === 'string' && p.agent_nickname) ||
        (typeof source.agent_nickname === 'string' && source.agent_nickname) ||
        null,
      agentPath:
        (typeof p.agent_path === 'string' && p.agent_path) ||
        (typeof source.agent_path === 'string' && source.agent_path) ||
        null,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** @param {string} root @param {string[]} names @returns {string[]} */
function rolloutPaths(root, names) {
  /** @type {string[]} */
  const out = [];
  for (const name of names) {
    const base = path.join(root, name);
    if (!fs.existsSync(base)) continue;
    /** @param {string} dir */
    const walk = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && ROLLOUT_RE.test(entry.name)) out.push(full);
      }
    };
    walk(base);
  }
  return out;
}

/**
 * Build a deterministic thread forest. Unknown parents are retained as
 * standalone sessions. Cycles are broken by promoting the lexicographically
 * smallest thread id in the cycle to a root.
 * @param {string} codexHome
 * @returns {SessionFile[]}
 */
export function discoverSessions(codexHome) {
  /** @type {Map<string, ThreadFile>} */
  const byId = new Map();
  for (const mainPath of rolloutPaths(codexHome, ['sessions', 'archived_sessions'])) {
    const match = path.basename(mainPath).match(ROLLOUT_RE);
    const foundMeta = readThreadMetadata(mainPath);
    const metadataIncomplete = Boolean(
      foundMeta?.sessionId && match?.[1] && foundMeta.sessionId !== match[1],
    );
    const fileMeta = metadataIncomplete ? null : foundMeta;
    const sessionId = metadataIncomplete ? match?.[1] : fileMeta?.sessionId || match?.[1];
    if (!sessionId) continue;
    let stat;
    try {
      stat = fs.statSync(mainPath);
    } catch {
      continue;
    }
    const next = {
      sessionId,
      parentSessionId: fileMeta?.parentSessionId ?? null,
      role: fileMeta?.role ?? null,
      nickname: fileMeta?.nickname ?? null,
      agentPath: fileMeta?.agentPath ?? null,
      metadataIncomplete,
      mainPath,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      inode: Number(stat.ino ?? 0),
      sizeBytes: stat.size,
    };
    const prior = byId.get(sessionId);
    // Prefer the active location when a thread is present in both trees.
    if (
      !prior ||
      (prior.mainPath.includes(`${path.sep}archived_sessions${path.sep}`) &&
        !mainPath.includes(`${path.sep}archived_sessions${path.sep}`))
    ) {
      byId.set(sessionId, next);
    }
  }

  const parentOf = new Map();
  for (const [id, file] of byId) {
    const parent = file.parentSessionId;
    parentOf.set(id, parent && parent !== id && byId.has(parent) ? parent : null);
  }
  // Break parent cycles deterministically so no rollout disappears.
  for (const id of byId.keys()) {
    const seen = new Map();
    let cursor = id;
    while (cursor && parentOf.get(cursor)) {
      if (seen.has(cursor)) {
        const cycle = [...seen.keys()].slice(seen.get(cursor));
        const promoted = cycle.sort()[0];
        parentOf.set(promoted, null);
        break;
      }
      seen.set(cursor, seen.size);
      cursor = parentOf.get(cursor);
    }
  }

  /** @type {Map<string, ThreadFile[]>} */
  const children = new Map();
  for (const [id, parent] of parentOf) {
    if (!parent) continue;
    const child = byId.get(id);
    if (!child) continue;
    const list = children.get(parent) ?? [];
    list.push(child);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.sessionId.localeCompare(b.sessionId));

  /** @param {string} id @param {Set<string>} seen @returns {ThreadFile[]} */
  const descendants = (id, seen = new Set()) => {
    if (seen.has(id)) return [];
    seen.add(id);
    const out = [];
    for (const child of children.get(id) ?? []) {
      out.push(child, ...descendants(child.sessionId, seen));
    }
    return out;
  };

  /** @param {ThreadFile} member @returns {Record<string, any>} */
  const childDescriptor = (member) => ({
    sessionId: member.sessionId,
    mainPath: member.mainPath,
    mtimeMs: member.mtimeMs,
    ctimeMs: member.ctimeMs,
    inode: member.inode,
    sizeBytes: member.sizeBytes,
    extras: {
      parentSessionId: member.parentSessionId,
      role: member.role,
      nickname: member.nickname,
      agentPath: member.agentPath,
      metadataIncomplete: member.metadataIncomplete,
      children: (children.get(member.sessionId) ?? []).map(childDescriptor),
    },
  });

  /** @type {SessionFile[]} */
  const out = [];
  for (const [sessionId, file] of byId) {
    if (parentOf.get(sessionId)) continue;
    const tree = descendants(sessionId);
    const members = [file, ...tree];
    const latest = Math.max(...members.map((m) => m.mtimeMs));
    const fingerprint = members
      .map(
        (m) => `${m.sessionId}:${m.mainPath}:${m.mtimeMs}:${m.ctimeMs}:${m.inode}:${m.sizeBytes}`,
      )
      .sort()
      .join('|');
    out.push({
      harness: 'codex',
      sessionId,
      mainPath: file.mainPath,
      mtimeMs: latest,
      sizeBytes: members.reduce((sum, member) => sum + member.sizeBytes, 0),
      fingerprint,
      aliases: tree.map((member) => member.sessionId),
      extras: {
        parentSessionId: file.parentSessionId,
        role: file.role,
        nickname: file.nickname,
        agentPath: file.agentPath,
        metadataIncomplete: file.metadataIncomplete,
        children: (children.get(sessionId) ?? []).map(childDescriptor),
      },
    });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.sessionId.localeCompare(b.sessionId));
  return out;
}

export function listSessions() {
  return discoverSessions(CODEX_HOME);
}

export { CODEX_HOME };
