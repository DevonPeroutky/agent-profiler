// @ts-nocheck — minimal HTTP fixtures implement only the methods under test.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ADAPTERS } from '../lib/adapters/registry.js';
import { transcriptHandler } from '../lib/traces/api-handler.js';
import { _cache, getAllTraces, getTracesForFile } from '../lib/traces/store.js';

test('cache and response version change when a grouped session fingerprint changes', () => {
  let fingerprint = 'root:one';
  let reads = 0;
  const adapter = {
    id: 'fixture',
    discover: () => [
      {
        harness: 'fixture',
        sessionId: 'root',
        mainPath: '',
        mtimeMs: 10,
        sizeBytes: 20,
        fingerprint,
      },
    ],
    read: () => {
      reads++;
      return {};
    },
    transform: () => [],
  };
  const previous = ADAPTERS.splice(0, ADAPTERS.length, adapter);
  _cache.clear();
  try {
    const first = getAllTraces(1);
    getTracesForFile(adapter, adapter.discover()[0]);
    assert.equal(reads, 1);
    fingerprint = 'root:two';
    const second = getAllTraces(1);
    assert.equal(reads, 2);
    assert.notEqual(first.version, second.version);
  } finally {
    ADAPTERS.splice(0, ADAPTERS.length, ...previous);
    _cache.clear();
  }
});

test('transcript endpoint resolves a child alias while selecting its own rows', () => {
  const adapter = {
    id: 'fixture',
    discover: () => [
      {
        harness: 'fixture',
        sessionId: 'root',
        aliases: ['child'],
        mainPath: '',
        mtimeMs: 1,
        sizeBytes: 1,
      },
    ],
    read: (_file, requestedId) => ({ rows: [{ id: requestedId }], children: [] }),
    transform: () => [],
  };
  const previous = ADAPTERS.splice(0, ADAPTERS.length, adapter);
  let status;
  let body;
  try {
    transcriptHandler(
      { url: '/api/transcript?harness=fixture&sessionId=child' },
      {
        writeHead: (code) => {
          status = code;
        },
        end: (value) => {
          body = value;
        },
      },
    );
    assert.equal(status, 200);
    assert.equal(JSON.parse(body).rows[0].id, 'child');
  } finally {
    ADAPTERS.splice(0, ADAPTERS.length, ...previous);
  }
});

test('response version changes when selected sessions change with equal aggregate stats', () => {
  let sessionId = 'one';
  const adapter = {
    id: 'fixture',
    discover: () => [{ harness: 'fixture', sessionId, mainPath: '', mtimeMs: 10, sizeBytes: 20 }],
    read: () => ({}),
    transform: () => [],
  };
  const previous = ADAPTERS.splice(0, ADAPTERS.length, adapter);
  _cache.clear();
  try {
    const first = getAllTraces(1);
    sessionId = 'two';
    const second = getAllTraces(1);
    assert.notEqual(first.version, second.version);
  } finally {
    ADAPTERS.splice(0, ADAPTERS.length, ...previous);
    _cache.clear();
  }
});
