// @ts-nocheck — JavaScript fixture helpers intentionally model the shared wire contract.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

async function loadSource(entryPoint) {
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
  );
}

const flow = await loadSource('ui/src/components/conversation/inference-flow/transforms.ts');
const debug = await loadSource('ui/src/lib/debug-bundle.ts');
const graph = await loadSource('ui/src/components/conversation/inference-flow/graph/buildGraph.ts');
const layout = await loadSource(
  'ui/src/components/conversation/inference-flow/graph/layoutGraph.ts',
);
const overview = await loadSource('ui/src/components/conversation/ConversationOverview.tsx');

function span(spanId, name, attributes = {}, children = []) {
  return {
    spanId,
    parentSpanId: null,
    name,
    startMs: 1,
    endMs: 2,
    durationMs: 1,
    attributes,
    events: [],
    children,
  };
}

function inference(id, input, model = 'gpt-test', effort = 'high') {
  return span(id, 'inference', {
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.output_tokens': 2,
    'gen_ai.request.model': model,
    'agent_trace.codex.reasoning_effort': effort,
  });
}

function thread(id, role, children) {
  return span(
    id,
    `subagent:${role}`,
    {
      'agent_trace.event_type': 'subagent',
      'agent_trace.codex.thread_id': id,
      'agent_trace.subagent.role': role,
    },
    children,
  );
}

function conversation({ turns = [], unattached = [] } = {}) {
  return {
    harness: 'codex',
    sessionId: 'root-thread',
    turns,
    unattached,
    startMs: 1,
    endMs: 10,
    durationMs: 9,
    turnCount: turns.length,
    toolCount: 0,
    errorCount: 0,
    isRunning: false,
    cwd: null,
  };
}

function turn() {
  const child = thread('child', 'reviewer', [inference('child-inf', 10)]);
  const root = span(
    'turn-root',
    'turn:1',
    { 'agent_trace.event_type': 'turn', 'agent_trace.turn.request_count': 1 },
    [
      inference('root-inf', 5),
      span('group', 'subagent_group', { 'agent_trace.event_type': 'subagent_group' }, [child]),
    ],
  );
  return {
    kind: 'turn',
    traceId: 'root:turn:1',
    sessionId: 'root-thread',
    turnNumber: 1,
    userPrompt: 'review',
    startMs: 1,
    endMs: 10,
    durationMs: 9,
    toolCount: 0,
    errorCount: 0,
    isMeta: false,
    isRunning: false,
    model: 'gpt-test',
    finalMode: null,
    cwd: null,
    contextTokens: { input: 5, output: 2, cacheRead: 0, cacheCreation: 0 },
    attachmentCount: 0,
    attachmentBytes: 0,
    root,
  };
}

test('Codex child inference is shown as a branch and counted once in conversation totals', () => {
  const model = flow.buildInferenceFlowModel(conversation({ turns: [turn()] }));
  assert.equal(model.conversationTotals.input, 15);
  assert.equal(model.conversationTotals.output, 4);
  assert.equal(model.branches.get('main').at(-1).dispatches[0].subagentType, 'reviewer');
  assert.equal(model.branches.get('main').at(-1).dispatches[0].subagentTokens.input, 10);
  assert.equal(model.branches.get('main').at(-1).dispatches[0].requestCount, 1);
  const childBranch = model.branches.get('main').at(-1).dispatches[0].childBranchId;
  assert.equal(model.branches.get(childBranch).length, 1);
  assert.equal(model.branches.get(childBranch)[0].reasoningEffort, 'high');
});

test('Codex nested and unattached child threads stay visible and contribute disjoint usage', () => {
  const rootTurn = turn();
  const childThread = rootTurn.root.children[1].children[0];
  const grandchild = thread('grandchild', 'explorer', [inference('grandchild-inf', 3)]);
  childThread.children.push(
    span('nested-group', 'subagent_group', { 'agent_trace.event_type': 'subagent_group' }, [
      grandchild,
    ]),
  );
  const orphan = thread('orphan', 'worker', [inference('orphan-inf', 7)]);
  const model = flow.buildInferenceFlowModel(
    conversation({
      turns: [rootTurn],
      unattached: [
        {
          kind: 'unattached',
          traceId: 'orphan-trace',
          sessionId: 'root-thread',
          startMs: 1,
          endMs: 2,
          durationMs: 1,
          toolCount: 0,
          errorCount: 0,
          isRunning: false,
          cwd: null,
          root: span(
            'orphan-root',
            'subagent_group',
            { 'agent_trace.event_type': 'subagent_group' },
            [orphan],
          ),
        },
      ],
    }),
  );
  assert.equal(model.conversationTotals.input, 25);
  assert.equal(model.branches.size, 5);
  assert.equal(model.unattachedBranchIds.length, 1);
});

test('Codex debug bundle renders each child rollout as a separate group', () => {
  const groups = debug.bundleToGroups('codex', {
    rows: [{ type: 'session_meta' }],
    children: [
      {
        sessionId: 'child-id',
        role: 'reviewer',
        rows: [{ type: 'event_msg' }],
        children: [
          { sessionId: 'grandchild-id', role: 'explorer', rows: [{ type: 'turn_context' }] },
        ],
      },
    ],
  });
  assert.equal(groups.length, 3);
  assert.equal(groups[1].title, 'Subagent · reviewer');
  assert.equal(groups[1].records.length, 1);
  assert.equal(groups[2].title, 'Subagent · explorer');
});

test('nested agents with the same role do not count descendant tokens twice', () => {
  const rootTurn = turn();
  const child = rootTurn.root.children[1].children[0];
  child.children.push(
    span('nested', 'subagent_group', { 'agent_trace.event_type': 'subagent_group' }, [
      thread('nested-child', 'reviewer', [inference('nested-inf', 3)]),
    ]),
  );
  const model = flow.buildInferenceFlowModel(conversation({ turns: [rootTurn] }));
  assert.equal(model.perSubagentTotals.find((row) => row.type === 'reviewer').tokens.input, 13);
});

test('parallel Codex children do not form a sequential graph chain', () => {
  const rootTurn = turn();
  rootTurn.root.children[1].children.push(thread('second', 'worker', [inference('second-inf', 4)]));
  const conv = conversation({ turns: [rootTurn] });
  const model = flow.buildInferenceFlowModel(conv);
  const result = graph.buildGraph(model, conv);
  const branches = result.nodes.filter((node) => node.type === 'subagentSegment');
  assert.equal(branches.length, 2);
  assert.equal(
    result.edges.some(
      (edge) =>
        branches.some((node) => node.id === edge.source) &&
        branches.some((node) => node.id === edge.target),
    ),
    false,
  );
});

test('turn-level Codex child branches are laid out beside the turn inference chain', () => {
  const rootTurn = turn();
  const firstChild = rootTurn.root.children[1].children[0];
  firstChild.children[0].children.push(
    span('nested-dispatch', 'tool', { 'agent_trace.tool.name': 'spawn_agent' }, [
      thread('nested', 'reviewer', [inference('nested-inf', 2)]),
    ]),
  );
  rootTurn.root.children[1].children.push(thread('second', 'worker', [inference('second-inf', 4)]));
  const conv = conversation({ turns: [rootTurn] });
  const model = flow.buildInferenceFlowModel(conv);
  const built = graph.buildGraph(model, conv);
  const laid = layout.layoutGraph(built.nodes, built.edges, model, conv, new Set());
  const turnNode = laid.nodes.find((node) => node.type === 'turnSegment');
  const turnDispatches = model.branches
    .get('main')
    .find((node) => node.id.startsWith('codex-children:')).dispatches;
  const firstChildNode = laid.nodes.find(
    (node) => node.id === `${turnDispatches[0].childBranchId}::seg:0`,
  );
  const secondChildNode = laid.nodes.find(
    (node) => node.id === `${turnDispatches[1].childBranchId}::seg:0`,
  );
  const nestedChildNode = laid.nodes.find(
    (node) =>
      node.type === 'subagentSegment' &&
      node.data.dispatch?.childBranchId === 'child-inf:nested-dispatch',
  );

  assert.ok(turnNode);
  assert.ok(firstChildNode);
  assert.ok(secondChildNode);
  assert.ok(nestedChildNode);
  assert.ok(firstChildNode.position.x > turnNode.position.x);
  assert.ok(secondChildNode.position.x > turnNode.position.x);
  assert.ok(nestedChildNode.position.x > firstChildNode.position.x);
  // Each test branch contains one expanded, tool-free inference (122px high);
  // keep the second sibling below the first branch's full vertical bounds.
  assert.ok(secondChildNode.position.y >= firstChildNode.position.y + 122 + 32);
});

test('overview includes Codex child usage in input and output totals', () => {
  const aggregates = overview.deriveAggregates(conversation({ turns: [turn()] }));
  assert.equal(aggregates.totalInput, 15);
  assert.equal(aggregates.totalOutput, 4);
  assert.equal(aggregates.inferenceCount, 2);
});

test('Claude unattached subagents retain their original inference branch', () => {
  const child = thread('claude-child', 'reviewer', [inference('claude-inf', 8)]);
  child.attributes['agent_trace.codex.thread_id'] = undefined;
  const conv = conversation({
    unattached: [
      {
        kind: 'unattached',
        traceId: 'claude-group',
        sessionId: 'root-thread',
        root: span('group-root', 'subagent_group', { 'agent_trace.event_type': 'subagent_group' }, [
          child,
        ]),
      },
    ],
  });
  conv.harness = 'claude-code';
  const model = flow.buildInferenceFlowModel(conv);
  const nodes = model.branches.get(model.unattachedBranchIds[0]);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].isSynthetic, false);
  assert.equal(nodes[0].dispatches.length, 0);
});

test('nested Codex siblings do not form a sequential graph chain', () => {
  const rootTurn = turn();
  const child = rootTurn.root.children[1].children[0];
  child.children.push(
    span('nested', 'subagent_group', { 'agent_trace.event_type': 'subagent_group' }, [
      thread('nested-one', 'one', [inference('one-inf', 3)]),
      thread('nested-two', 'two', [inference('two-inf', 4)]),
    ]),
  );
  const conv = conversation({ turns: [rootTurn] });
  const result = graph.buildGraph(flow.buildInferenceFlowModel(conv), conv);
  const nodes = result.nodes.filter(
    (node) => node.id.includes('nested-one') || node.id.includes('nested-two'),
  );
  assert.equal(nodes.length, 2);
  const reachable = (source, target) => {
    const seen = new Set([source]);
    const pending = [source];
    while (pending.length) {
      const current = pending.shift();
      for (const edge of result.edges.filter((edge) => edge.source === current)) {
        if (edge.target === target) return true;
        if (!seen.has(edge.target)) {
          seen.add(edge.target);
          pending.push(edge.target);
        }
      }
    }
    return false;
  };
  assert.equal(reachable(nodes[0].id, nodes[1].id) || reachable(nodes[1].id, nodes[0].id), false);
});

test('active child without an inference is visible but is not counted as a request', () => {
  const rootTurn = turn();
  const placeholder = inference('pending', 0);
  placeholder.attributes['agent_trace.codex.zero_inference_turn'] = true;
  rootTurn.root.children[1].children = [thread('pending-child', 'worker', [placeholder])];
  const conv = conversation({ turns: [rootTurn] });
  const model = flow.buildInferenceFlowModel(conv);
  const dispatch = model.branches.get('main').at(-1).dispatches[0];
  assert.equal(dispatch.requestCount, 0);
  assert.equal(model.branches.get(dispatch.childBranchId).length, 1);
  assert.equal(model.branches.get(dispatch.childBranchId)[0].isSynthetic, true);
  assert.equal(overview.deriveAggregates(conv).inferenceCount, 1);
});

test('Codex thread label shows both nickname and role when present', () => {
  const rootTurn = turn();
  rootTurn.root.children[1].children[0].attributes['agent_trace.subagent.nickname'] = 'Sage';
  const model = flow.buildInferenceFlowModel(conversation({ turns: [rootTurn] }));
  assert.equal(model.branches.get('main').at(-1).dispatches[0].subagentType, 'Sage · reviewer');
});
