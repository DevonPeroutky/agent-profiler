import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import '@xyflow/react/dist/style.css';
import '../src/index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { InferenceGraph } from '../src/components/conversation/inference-flow/graph/InferenceGraph';
import { buildInferenceFlowModel } from '../src/components/conversation/inference-flow/transforms';
import { TooltipProvider } from '../src/components/ui/tooltip';
import type { ConversationSummary, SpanNode, Turn } from '../src/types';

type Viewport = { x: number; y: number; zoom: number };
type Rect = { left: number; top: number; width: number; height: number };

const status = document.querySelector<HTMLElement>('#test-status')!;
const log = document.querySelector<HTMLElement>('#test-log')!;
const graphHost = document.querySelector<HTMLElement>('#graph')!;

interface DeferredFitTimer {
  handle: number;
  callback: () => void;
  cancelled: boolean;
}

const deferredFitTimers: DeferredFitTimer[] = [];
const nativeSetTimeout = window.setTimeout.bind(window);
const nativeClearTimeout = window.clearTimeout.bind(window);
let captureDeferredFits = true;
let nextDeferredTimerId = 1_000_000;

// Hold only the 80 ms callback used by FitOnGraphChange. StrictMode's first
// mount is canceled during its development remount; clearTimeout records that
// cancellation so the harness can replay the active callback deterministically.
window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
  if (captureDeferredFits && timeout === 80 && typeof handler === 'function') {
    const timer: DeferredFitTimer = {
      handle: nextDeferredTimerId++,
      callback: () => handler(...args),
      cancelled: false,
    };
    deferredFitTimers.push(timer);
    return timer.handle;
  }
  return nativeSetTimeout(handler, timeout, ...args);
}) as typeof window.setTimeout;

window.clearTimeout = ((handle?: number) => {
  const timer = deferredFitTimers.find((candidate) => candidate.handle === handle);
  if (timer) timer.cancelled = true;
  else nativeClearTimeout(handle);
}) as typeof window.clearTimeout;

function restoreTimerCapture(): void {
  captureDeferredFits = false;
  window.setTimeout = nativeSetTimeout;
  window.clearTimeout = nativeClearTimeout;
}

document.body.style.cssText =
  'margin:0;padding:16px;font:14px Inter,sans-serif;background:#f4f4f5;color:#18181b';
status.style.cssText =
  'position:sticky;top:0;z-index:10;padding:10px;background:white;border:1px solid #d4d4d8;font-weight:600';
log.style.cssText = 'padding:8px 0;white-space:pre-wrap;font:12px ui-monospace,monospace';
graphHost.style.cssText = 'height:760px;width:100%;border:1px solid #a1a1aa;background:white';

function span(
  spanId: string,
  name: string,
  attributes: Record<string, unknown> = {},
  children: SpanNode[] = [],
): SpanNode {
  return {
    spanId,
    parentSpanId: null,
    name,
    startMs: 1,
    endMs: 2,
    durationMs: 1000,
    attributes,
    events: [],
    children,
  };
}

function inference(id: string, children: SpanNode[] = []): SpanNode {
  return span(
    id,
    'inference',
    {
      'gen_ai.usage.input_tokens': 1400,
      'gen_ai.usage.output_tokens': 120,
      'gen_ai.request.model': 'gpt-test',
      'agent_trace.codex.reasoning_effort': 'medium',
      'agent_trace.inference.has_text': true,
    },
    children,
  );
}

function subagentThread(id: string, role: string, requestCount: number): SpanNode {
  return span(
    id,
    `subagent:${role}`,
    {
      'agent_trace.event_type': 'subagent',
      'agent_trace.codex.thread_id': id,
      'agent_trace.subagent.role': role,
      'agent_trace.subagent.request_count': requestCount,
    },
    [inference(`${id}-inf-1`), inference(`${id}-inf-2`)],
  );
}

function dispatch(toolId: string, thread: SpanNode): SpanNode {
  return span(
    toolId,
    'spawn_agent',
    {
      'agent_trace.tool.name': 'spawn_agent',
      'agent_trace.tool.input_summary': JSON.stringify({
        role: thread.attributes['agent_trace.subagent.role'],
      }),
    },
    [thread],
  );
}

function makeTurn(turnNumber: number, withDispatches: boolean): Turn {
  const children: SpanNode[] = [];
  if (withDispatches) {
    const first = subagentThread('child-alpha', 'reviewer', 2);
    const second = subagentThread('child-beta', 'worker', 2);
    children.push(
      inference('main-inf-1', [dispatch('spawn-alpha', first), dispatch('spawn-beta', second)]),
    );
    children.push(inference('main-inf-2'));
  } else {
    children.push(inference('second-turn-inf'));
  }
  const root = span(
    `turn-root-${turnNumber}`,
    `turn:${turnNumber}`,
    {
      'agent_trace.event_type': 'turn',
      'agent_trace.turn.request_count': children.filter((child) => child.name === 'inference')
        .length,
    },
    children,
  );
  return {
    kind: 'turn',
    traceId: `fixture:turn:${turnNumber}`,
    sessionId: 'viewport-fixture',
    turnNumber,
    userPrompt: `Synthetic Codex turn ${turnNumber}: expand and collapse graph nodes while keeping the viewport steady.`,
    startMs: turnNumber * 1000,
    endMs: turnNumber * 1000 + 1000,
    durationMs: 1000,
    toolCount: withDispatches ? 2 : 0,
    errorCount: 0,
    isMeta: false,
    isRunning: false,
    model: 'gpt-test',
    finalMode: null,
    cwd: null,
    contextTokens: { input: 1400, output: 120, cacheRead: 0, cacheCreation: 0 },
    attachmentCount: 0,
    attachmentBytes: 0,
    root,
  };
}

const conversation: ConversationSummary = {
  harness: 'codex',
  sessionId: 'viewport-fixture',
  turns: [makeTurn(1, true), makeTurn(2, false)],
  unattached: [],
  startMs: 1000,
  endMs: 3000,
  durationMs: 2000,
  turnCount: 2,
  toolCount: 2,
  errorCount: 0,
  isRunning: false,
  cwd: '/synthetic/viewport-test',
};

const root = createRoot(graphHost);
function renderConversation(nextConversation: ConversationSummary): void {
  root.render(
    <StrictMode>
      <TooltipProvider delayDuration={150}>
        <InferenceGraph
          model={buildInferenceFlowModel(nextConversation)}
          conversation={nextConversation}
        />
      </TooltipProvider>
    </StrictMode>,
  );
}
renderConversation(conversation);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function record(message: string): void {
  const line = document.createElement('div');
  line.textContent = message;
  log.append(line);
}

function readViewport(): Viewport {
  const viewport = document.querySelector<HTMLElement>('.react-flow__viewport');
  assert(viewport, 'React Flow viewport was not mounted');
  const matrix = new DOMMatrixReadOnly(getComputedStyle(viewport).transform);
  return { x: matrix.e, y: matrix.f, zoom: matrix.a };
}

function readRect(nodeId: string): Rect {
  const node = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeId}"]`);
  assert(node, `Node ${nodeId} is missing`);
  const rect = node.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function assertInitialGraphFit(): void {
  const graph = graphHost.getBoundingClientRect();
  const nodes = [...document.querySelectorAll<HTMLElement>('.react-flow__node')];
  assert(nodes.length > 0, 'Initial fit check found no rendered graph nodes');
  const rects = nodes.map((node) => node.getBoundingClientRect());
  const bounds = {
    left: Math.min(...rects.map((rect) => rect.left)),
    top: Math.min(...rects.map((rect) => rect.top)),
    right: Math.max(...rects.map((rect) => rect.right)),
    bottom: Math.max(...rects.map((rect) => rect.bottom)),
  };
  const graphCenterX = graph.left + graph.width / 2;
  const graphCenterY = graph.top + graph.height / 2;
  const nodesCenterX = (bounds.left + bounds.right) / 2;
  const nodesCenterY = (bounds.top + bounds.bottom) / 2;
  assert(
    Math.abs(nodesCenterX - graphCenterX) < 8 && Math.abs(nodesCenterY - graphCenterY) < 8,
    `Initial fit did not center graph nodes: center (${nodesCenterX.toFixed(1)}, ${nodesCenterY.toFixed(1)}) vs viewport (${graphCenterX.toFixed(1)}, ${graphCenterY.toFixed(1)})`,
  );
  record(
    `PASS initial fit centered rendered nodes at (${nodesCenterX.toFixed(1)}, ${nodesCenterY.toFixed(1)}) in viewport (${graphCenterX.toFixed(1)}, ${graphCenterY.toFixed(1)})`,
  );
}

function toggleButton(nodeId: string): HTMLButtonElement {
  const node = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${nodeId}"]`);
  assert(node, `Node ${nodeId} is missing`);
  const button = node.querySelector<HTMLButtonElement>('button[aria-expanded]');
  assert(button, `Node ${nodeId} has no expand/collapse button`);
  return button;
}

function frame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settleMeasurements(): Promise<void> {
  let previous = '';
  let stableFrames = 0;
  for (let i = 0; i < 120; i++) {
    await frame();
    const dimensions = [...document.querySelectorAll<HTMLElement>('.react-flow__node')]
      .map(
        (node) =>
          `${node.dataset.id}:${node.getBoundingClientRect().width.toFixed(1)}x${node.getBoundingClientRect().height.toFixed(1)}`,
      )
      .join('|');
    if (dimensions === previous) stableFrames++;
    else stableFrames = 0;
    previous = dimensions;
    if (stableFrames >= 3) return;
  }
  throw new Error('Node dimensions did not settle within 2 seconds');
}

function compareViewport(before: Viewport, after: Viewport): void {
  assert(
    Math.abs(before.zoom - after.zoom) < 0.001,
    `zoom changed ${before.zoom.toFixed(3)} → ${after.zoom.toFixed(3)}`,
  );
  assert(
    Math.abs(before.x - after.x) < 1.5,
    `viewport x changed ${before.x.toFixed(1)} → ${after.x.toFixed(1)}`,
  );
  assert(
    Math.abs(before.y - after.y) < 1.5,
    `viewport y changed ${before.y.toFixed(1)} → ${after.y.toFixed(1)}`,
  );
}

async function toggleAndCheck(
  nodeId: string,
  expectedExpanded: boolean,
): Promise<{ before: Rect; after: Rect }> {
  const beforeViewport = readViewport();
  const before = readRect(nodeId);
  const button = toggleButton(nodeId);
  button.click();
  await settleMeasurements();
  const afterViewport = readViewport();
  const after = readRect(nodeId);
  assert(
    toggleButton(nodeId).getAttribute('aria-expanded') === String(expectedExpanded),
    `${nodeId} did not ${expectedExpanded ? 'expand' : 'collapse'}`,
  );
  compareViewport(beforeViewport, afterViewport);
  assert(
    Math.abs(before.left - after.left) < 1.5 && Math.abs(before.top - after.top) < 1.5,
    `${nodeId} moved on screen (${before.left.toFixed(1)},${before.top.toFixed(1)}) → (${after.left.toFixed(1)},${after.top.toFixed(1)})`,
  );
  record(
    `PASS ${nodeId} ${expectedExpanded ? 'expand' : 'collapse'} | zoom ${beforeViewport.zoom.toFixed(3)} → ${afterViewport.zoom.toFixed(3)} | viewport (${beforeViewport.x.toFixed(1)}, ${beforeViewport.y.toFixed(1)}) → (${afterViewport.x.toFixed(1)}, ${afterViewport.y.toFixed(1)}) | anchor (${before.left.toFixed(1)}, ${before.top.toFixed(1)}) → (${after.left.toFixed(1)}, ${after.top.toFixed(1)})`,
  );
  return { before, after };
}

async function run(): Promise<void> {
  const failures: string[] = [];
  const earlyTurnNodeId = 'turn:1::seg:0';
  try {
    // Replay the real deferred callback directly after user input. This makes
    // the race deterministic without assuming how quickly a browser mounts.
    await settleMeasurements();
    let earlyNode: HTMLElement | null = null;
    for (let frameNumber = 0; frameNumber < 30 && !earlyNode; frameNumber++) {
      await frame();
      earlyNode = document.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${earlyTurnNodeId}"]`,
      );
    }
    assert(earlyNode, 'Initial graph did not mount for the deferred-fit test');
    let deferredFit: DeferredFitTimer | undefined;
    for (let frameNumber = 0; frameNumber < 120 && !deferredFit; frameNumber++) {
      deferredFit = [...deferredFitTimers].reverse().find((timer) => !timer.cancelled);
      if (!deferredFit) await frame();
    }
    assert(
      deferredFit,
      'No active delayed 80 ms fit callback was scheduled after nodes initialized',
    );
    // The active timeout proves the fit effect was scheduled; centered node
    // bounds prove its first animation-frame fit actually reached the viewport.
    await settleMeasurements();
    assertInitialGraphFit();
    {
      const zoomIn = document.querySelectorAll<HTMLButtonElement>(
        '.react-flow__controls-button',
      )[0];
      assert(zoomIn, 'React Flow zoom control is missing');
      // React Flow attaches its d3 zoom handler after the node store and
      // measurements initialize. Wait for the controls to become actionable
      // while the captured 80 ms fit callback remains suspended.
      for (let frameNumber = 0; frameNumber < 30; frameNumber++) {
        await frame();
      }
      const beforeEarlyZoom = readViewport();
      zoomIn.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
        }),
      );
      zoomIn.click();
      await settleMeasurements();
      let afterEarlyZoom = readViewport();
      if (afterEarlyZoom.zoom <= beforeEarlyZoom.zoom + 0.1) {
        zoomIn.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
          }),
        );
        zoomIn.click();
        await settleMeasurements();
        afterEarlyZoom = readViewport();
      }
      assert(
        afterEarlyZoom.zoom > beforeEarlyZoom.zoom + 0.1,
        `Early zoom controls did not change zoom (${beforeEarlyZoom.zoom.toFixed(3)} → ${afterEarlyZoom.zoom.toFixed(3)})`,
      );
      assert(deferredFit.cancelled, 'User zoom did not cancel the captured 80 ms fit callback');
      const earlyTurn = toggleButton(earlyTurnNodeId);
      earlyTurn.click();
      await settleMeasurements();
      const earlyImmediateViewport = readViewport();
      assert(
        earlyTurn.getAttribute('aria-expanded') === 'true',
        'Early turn toggle was not applied',
      );
      record(
        `SIMULATED deferred-fit race: active 80 ms callback captured after node initialization; user zoom ${beforeEarlyZoom.zoom.toFixed(3)} → ${earlyImmediateViewport.zoom.toFixed(3)}`,
      );
      restoreTimerCapture();
      if (deferredFit.cancelled) {
        record('PASS deferred-fit callback was cancelled by user interaction');
      } else {
        deferredFit.callback();
        await settleMeasurements();
        const afterDeferredFit = readViewport();
        compareViewport(earlyImmediateViewport, afterDeferredFit);
        record(
          `PASS uncancelled deferred-fit callback preserved user viewport | zoom ${earlyImmediateViewport.zoom.toFixed(3)} → ${afterDeferredFit.zoom.toFixed(3)} | viewport (${earlyImmediateViewport.x.toFixed(1)}, ${earlyImmediateViewport.y.toFixed(1)}) → (${afterDeferredFit.x.toFixed(1)}, ${afterDeferredFit.y.toFixed(1)})`,
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`deferred-fit interaction: ${message}`);
    record(`FAIL deferred-fit interaction: ${message}`);
  } finally {
    restoreTimerCapture();
    const earlyToggle = document.querySelector<HTMLElement>(
      `.react-flow__node[data-id="${earlyTurnNodeId}"] button[aria-expanded="true"]`,
    );
    earlyToggle?.click();
    await settleMeasurements().catch(() => undefined);
  }

  await settleMeasurements();
  // Allow the initial fit and its deferred measurement pass to finish before
  // introducing a known, user-selected zoom that the toggles must preserve.
  await new Promise((resolve) => window.setTimeout(resolve, 180));
  const stableZoomIn = document.querySelectorAll<HTMLButtonElement>(
    '.react-flow__controls-button',
  )[0];
  assert(stableZoomIn, 'React Flow zoom control is missing');
  stableZoomIn.click();
  stableZoomIn.click();
  stableZoomIn.click();
  await frame();

  const turnSegmentId = 'turn:1::seg:0';
  const followingSegmentId = 'turn:1::seg:1';
  const alphaSegmentId = 'main-inf-1:spawn-alpha::seg:0';
  const betaSegmentId = 'main-inf-1:spawn-beta::seg:0';

  const followingBefore = readRect(followingSegmentId);
  const turn = await toggleAndCheck(turnSegmentId, true);
  assert(
    turn.after.height > turn.before.height + 30,
    'turn expansion did not increase node height',
  );
  const followingAfter = readRect(followingSegmentId);
  assert(
    followingAfter.top > followingBefore.top + 30,
    'expanded turn did not relayout the following segment',
  );
  record(
    `PASS relayout following segment y ${followingBefore.top.toFixed(1)} → ${followingAfter.top.toFixed(1)}`,
  );

  const alphaBefore = readRect(alphaSegmentId);
  const betaBefore = readRect(betaSegmentId);
  await toggleAndCheck(alphaSegmentId, true);
  const alphaAfter = readRect(alphaSegmentId);
  const betaAfter = readRect(betaSegmentId);
  assert(
    alphaAfter.height > alphaBefore.height + 30,
    'subagent expansion did not increase node height',
  );
  assert(
    betaAfter.top > betaBefore.top + 30,
    'expanding one subagent did not relayout its sibling',
  );
  record(`PASS sibling relayout beta y ${betaBefore.top.toFixed(1)} → ${betaAfter.top.toFixed(1)}`);

  await toggleAndCheck(alphaSegmentId, false);
  await toggleAndCheck(turnSegmentId, false);

  const zoomOut = document.querySelectorAll<HTMLButtonElement>('.react-flow__controls-button')[1];
  assert(zoomOut, 'React Flow zoom-out control is missing');
  for (let click = 0; click < 7; click++) zoomOut.click();
  await settleMeasurements();
  const previousSessionViewport = readViewport();
  assert(
    previousSessionViewport.zoom < 0.8,
    'Could not move previous session viewport away from fit',
  );
  const nextSessionId = 'viewport-fixture-next-session';
  const nextConversation: ConversationSummary = {
    ...conversation,
    sessionId: nextSessionId,
    turns: conversation.turns.map((turn) => ({
      ...turn,
      sessionId: nextSessionId,
      traceId: `${turn.traceId}:next`,
      userPrompt: `Next synthetic session: ${turn.userPrompt}`,
    })),
    startMs: 4000,
    endMs: 6000,
  };
  renderConversation(nextConversation);
  await settleMeasurements();
  await new Promise((resolve) => window.setTimeout(resolve, 180));
  const nextSessionViewport = readViewport();
  assert(
    nextSessionViewport.zoom > previousSessionViewport.zoom + 0.2,
    `New session did not refit after prior interaction (${previousSessionViewport.zoom.toFixed(3)} → ${nextSessionViewport.zoom.toFixed(3)})`,
  );
  assertInitialGraphFit();
  record(
    `PASS session change refit after prior user interaction | zoom ${previousSessionViewport.zoom.toFixed(3)} → ${nextSessionViewport.zoom.toFixed(3)}`,
  );

  const current = readViewport();
  if (failures.length > 0) {
    status.textContent = `FAIL — ${failures.join('; ')} | stable checks completed; final zoom ${current.zoom.toFixed(3)}`;
    status.style.color = '#b91c1c';
  } else {
    status.textContent = `PASS — synthetic Codex fixture, real React Flow DOM | zoom ${current.zoom.toFixed(3)} | viewport ${current.x.toFixed(1)}, ${current.y.toFixed(1)} | turn, subagent, relayout, collapse and session-change checks passed`;
    status.style.color = '#166534';
  }
}

run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  status.textContent = `FAIL — ${message}`;
  status.style.color = '#b91c1c';
  record(`FAIL ${message}`);
  console.error(error);
});
