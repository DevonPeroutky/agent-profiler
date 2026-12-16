// @ts-check
// Codex rollout JSONL reader. Pure I/O — the transformer does all shaping.
//
// Each rollout row is { timestamp, type, payload } where type is one of
// session_meta, turn_context, event_msg, response_item. Read tolerance
// (CLAUDE.md §3) is the same shape as the Claude reader: drop torn final
// line, per-record try/catch, silent on skipped lines.
//
// Read-boundary filters (per plan v5):
//   - Drop session_meta.payload.base_instructions.text  (~10 KB system
//     prompt; surfacing it would inflate prompt previews to noise).
//   - Drop response_item type=message with role ∈ {user, developer}: these
//     are harness-injected replay (<environment_context>, system message,
//     duplicated user prompt). The real user prompt source is
//     event_msg.user_message.message.

import fs from 'node:fs';

/** @typedef {import('../adapters/types.d.ts').SessionFile} SessionFile */
/** @typedef {Record<string, any>} RolloutRow */
/** @typedef {{ sessionId: string, rows: RolloutRow[], parentSessionId: string | null, role: string | null, nickname: string | null, agentPath: string | null, metadataIncomplete: boolean, children: CodexChildBundle[] }} CodexChildBundle */
/** @typedef {{ rows: RolloutRow[], children?: CodexChildBundle[], thread?: { sessionId: string, parentSessionId: string | null, role: string | null, nickname: string | null, agentPath: string | null, metadataIncomplete: boolean } }} CodexBundle */

/**
 * Read one rollout file. Same torn-line / per-row tolerance pattern as the
 * Claude reader.
 *
 * @param {string} filePath
 * @returns {RolloutRow[]}
 */
export function readJsonl(filePath) {
  /** @type {RolloutRow[]} */
  const out = [];
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return out;
  }
  const complete = raw.endsWith('\n') ? raw : raw.slice(0, raw.lastIndexOf('\n') + 1);
  for (const text of complete.split('\n')) {
    if (!text) continue;
    try {
      const parsed = JSON.parse(text);
      parsed._rowIndex = out.length;
      out.push(parsed);
    } catch {
      // Silent skip — torn writes or corrupt rows shouldn't fail the session.
    }
  }
  return out;
}

/**
 * True iff this row should be filtered before the transformer sees it.
 * Centralised so the rule is the same whether the bundle is built from disk
 * or constructed in a test fixture (the transformer assumes filtered input).
 *
 * @param {RolloutRow} row
 * @returns {boolean}
 */
function shouldFilterRow(row) {
  if (!row || typeof row !== 'object') return true;
  if (row.type === 'response_item') {
    const p = row.payload;
    if (p && p.type === 'message') {
      const role = p.role;
      if (role === 'user' || role === 'developer') return true;
    }
  }
  return false;
}

/**
 * Sanitise session_meta in place by dropping the giant base_instructions text.
 * Keeps the rest of the payload (id, cwd, originator, cli_version, git, …).
 *
 * @param {RolloutRow} row
 */
function sanitizeSessionMeta(row) {
  if (row?.type !== 'session_meta') return;
  const bi = row.payload?.base_instructions;
  if (bi && typeof bi === 'object' && 'text' in bi) {
    // Replace the text with a marker; keep the wrapper so downstream code
    // can still spot that the session shipped a system prompt.
    row.payload.base_instructions = {
      ...bi,
      text: '[filtered: base_instructions.text]',
    };
  }
}

/**
 * Child rollouts may begin with copied parent history. Only accept events
 * after an ownership marker for the child thread; an explicit owner mismatch
 * drops the row and suspends the local window. Parent threads retain their
 * historical behavior unless a foreign owner is explicitly present.
 * @param {RolloutRow[]} rows
 * @param {string} sessionId
 * @param {boolean} isSubagent
 */
function filterThreadOwnership(rows, sessionId, isSubagent) {
  const ownMetadata = rows.find(
    (row) => row?.type === 'session_meta' && row.payload?.id === sessionId,
  )?.payload;
  const hasForkHistory = Boolean(
    ownMetadata?.forked_from_id || ownMetadata?.subagent_history_start_ordinal != null,
  );
  const hasForeignMetadata = rows.some(
    (row) =>
      row?.type === 'session_meta' &&
      typeof row.payload?.id === 'string' &&
      row.payload.id !== sessionId,
  );
  let local = !isSubagent || (!hasForkHistory && !hasForeignMetadata);
  /** @type {RolloutRow[]} */
  const kept = [];
  for (const row of rows) {
    const p = row?.payload;
    if (row?.type === 'session_meta') {
      const owner = typeof p?.id === 'string' ? p.id : null;
      if (owner && owner !== sessionId) {
        local = false;
        continue;
      }
      if (
        owner === sessionId &&
        (!isSubagent || (!p?.forked_from_id && p?.subagent_history_start_ordinal == null))
      )
        local = true;
      if (owner === sessionId && isSubagent) {
        // Keep the child identity row for diagnostics, but only an owned
        // settings/context/usage marker opens the child's event window.
        kept.push(row);
        continue;
      }
    } else if (row?.type === 'event_msg' && p?.type === 'thread_settings_applied') {
      if (typeof p.thread_id === 'string') {
        local = p.thread_id === sessionId;
        if (!local) continue;
      }
    } else if (row?.type === 'event_msg' && p?.type === 'turn_context') {
      if (typeof p.thread_id === 'string') {
        local = p.thread_id === sessionId;
        if (!local) continue;
      }
    } else if (row?.type === 'token_usage_record') {
      if (typeof p?.thread_id === 'string') {
        local = p.thread_id === sessionId;
        if (!local) continue;
      }
    }
    if (local) kept.push(row);
  }
  return kept;
}

/**
 * @param {SessionFile} file
 * @param {string} [requestedSessionId]
 * @returns {CodexBundle}
 */
export function readTranscript(file, requestedSessionId = file.sessionId) {
  /** @typedef {{ sessionId: string, parentSessionId: string | null, role: string | null, nickname: string | null, agentPath: string | null, metadataIncomplete: boolean, rows: RolloutRow[], children: CodexChildBundle[] }} ReadNode */
  /**
   * @param {{ sessionId: string, mainPath: string, extras?: Record<string, any> }} node
   * @returns {ReadNode}
   */
  const readNode = (node) => {
    const raw = readJsonl(node.mainPath);
    const meta = raw.find((r) => r?.type === 'session_meta')?.payload ?? {};
    const extras = node.extras ?? {};
    const parentSessionId =
      typeof extras.parentSessionId === 'string'
        ? extras.parentSessionId
        : typeof meta.parent_thread_id === 'string'
          ? meta.parent_thread_id
          : null;
    const owned = filterThreadOwnership(raw, node.sessionId, Boolean(parentSessionId));
    const kept = [];
    for (const r of owned) {
      if (r.type === 'session_meta') sanitizeSessionMeta(r);
      if (!shouldFilterRow(r)) kept.push(r);
    }
    for (let i = 0; i < kept.length; i++) kept[i]._rowIndex = i;
    return {
      sessionId: node.sessionId,
      parentSessionId,
      role: typeof extras.role === 'string' ? extras.role : null,
      nickname: typeof extras.nickname === 'string' ? extras.nickname : null,
      agentPath: typeof extras.agentPath === 'string' ? extras.agentPath : null,
      metadataIncomplete: Boolean(extras.metadataIncomplete),
      rows: kept,
      children: (Array.isArray(extras.children)
        ? extras.children
        : Array.isArray(extras.descendants)
          ? extras.descendants
          : []
      ).map(readNode),
    };
  };
  const root = readNode(file);
  /** @param {ReadNode} current @returns {ReadNode | null} */
  const findNode = (current) => {
    if (current.sessionId === requestedSessionId) return current;
    for (const child of current.children) {
      const match = findNode(child);
      if (match) return match;
    }
    return null;
  };
  const selected = findNode(root) ?? root;
  return {
    rows: selected.rows,
    thread: {
      sessionId: selected.sessionId,
      parentSessionId: selected.parentSessionId,
      role: selected.role,
      nickname: selected.nickname,
      agentPath: selected.agentPath,
      metadataIncomplete: selected.metadataIncomplete,
    },
    children: selected.children,
  };
}
