import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const result = await build({
  entryPoints: ['ui/src/components/conversation/inference-flow/graph/InferenceGraph.tsx'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const graph = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

test('relayout keeps the interacted node at its original graph position', () => {
  assert.equal(typeof graph.anchorLayout, 'function');
  const previous = [{ id: 'target', position: { x: 100, y: 180 } }];
  const next = [
    { id: 'target', position: { x: 300, y: 250 } },
    { id: 'other', position: { x: 600, y: 400 } },
  ];
  const anchored = graph.anchorLayout(next, previous, 'target');
  assert.deepEqual(
    anchored.map((/** @type {{ position: { x: number, y: number } }} */ node) => node.position),
    [
      { x: 100, y: 180 },
      { x: 400, y: 330 },
    ],
  );
});

test('relayout tolerates an anchor removed by a live graph update', () => {
  const next = [{ id: 'other', position: { x: 25, y: 30 } }];
  const anchored = graph.anchorLayout(
    next,
    [{ id: 'removed', position: { x: 1, y: 2 } }],
    'removed',
  );
  assert.deepEqual(anchored, next);
});
