import type { ConversationSummary, SpanNode } from '@/types';
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  getNodesBounds,
  getViewportForBounds,
  useEdgesState,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InferenceFlowModel } from '../transforms';
import { buildGraph } from './buildGraph';
import { InferenceGraphContext } from './context';
import { styleEdges } from './edges';
import { layoutGraph } from './layoutGraph';
import { SubagentSegmentNode } from './nodes/SubagentSegmentNode';
import { TurnSegmentNode } from './nodes/TurnSegmentNode';
import { UserPromptNode } from './nodes/UserPromptNode';
import type { InferenceFlowEdge, InferenceFlowNode } from './types';

const nodeTypes = {
  turnSegment: TurnSegmentNode,
  subagentSegment: SubagentSegmentNode,
  userPromptNode: UserPromptNode,
};

interface Props {
  model: InferenceFlowModel;
  conversation: ConversationSummary;
  onSelectSpan?: (span: SpanNode) => void;
}

const FIT_VIEW_OPTIONS = { padding: 0.15, maxZoom: 1 } as const;

export function anchorLayout<T extends { id: string; position: { x: number; y: number } }>(
  next: T[],
  previous: T[],
  anchorId: string,
): T[] {
  const before = previous.find((node) => node.id === anchorId);
  const after = next.find((node) => node.id === anchorId);
  if (!before || !after) return next;
  const dx = before.position.x - after.position.x;
  const dy = before.position.y - after.position.y;
  if (dx === 0 && dy === 0) return next;
  return next.map((node) => ({
    ...node,
    position: { x: node.position.x + dx, y: node.position.y + dy },
  }));
}

type PendingFitRef = { current: (() => void) | null };

function FitOnGraphChange({
  depKey,
  hasUserInteracted,
  shouldFit,
  pendingFit,
  viewportElement,
  viewportInitialized,
}: {
  depKey: string;
  hasUserInteracted: { current: boolean };
  shouldFit: { current: boolean };
  pendingFit: PendingFitRef;
  viewportElement: { current: HTMLDivElement | null };
  viewportInitialized: boolean;
}) {
  const { getNodes, setViewport } = useReactFlow<InferenceFlowNode>();
  const nodesInitialized = useNodesInitialized();
  const previousDepKey = useRef(depKey);

  useEffect(() => {
    if (previousDepKey.current !== depKey) {
      previousDepKey.current = depKey;
      hasUserInteracted.current = false;
      shouldFit.current = true;
    }
    if (
      !nodesInitialized ||
      !viewportInitialized ||
      !shouldFit.current ||
      hasUserInteracted.current
    ) {
      return;
    }

    let cancelled = false;
    const fitOnce = () => {
      const element = viewportElement.current;
      if (cancelled || !shouldFit.current || hasUserInteracted.current || !element) {
        return false;
      }
      const { width, height } = element.getBoundingClientRect();
      if (width <= 0 || height <= 0) return false;
      const viewport = getViewportForBounds(
        getNodesBounds(getNodes()),
        width,
        height,
        0.2,
        FIT_VIEW_OPTIONS.maxZoom,
        FIT_VIEW_OPTIONS.padding,
      );
      void setViewport(viewport);
      return true;
    };
    const rafId = requestAnimationFrame(fitOnce);
    const timeoutId = window.setTimeout(() => {
      if (cancelled) return;
      fitOnce();
      if (!cancelled) shouldFit.current = false;
    }, 80);
    const cancel = () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      window.clearTimeout(timeoutId);
    };
    pendingFit.current = cancel;
    return () => {
      cancel();
      if (pendingFit.current === cancel) pendingFit.current = null;
    };
  }, [
    depKey,
    getNodes,
    hasUserInteracted,
    nodesInitialized,
    pendingFit,
    setViewport,
    shouldFit,
    viewportElement,
    viewportInitialized,
  ]);
  return null;
}

// Default-collapse every segment. A collapsed segment shows a one-line
// summary (count · tokens · duration), so the full conversation reads as a
// compact overview at default zoom. Users click any segment header to expand
// its inference cards.
function computeInitialCollapsed(nodes: InferenceFlowNode[]): Set<string> {
  const collapsed = new Set<string>();
  for (const node of nodes) {
    if (node.type === 'turnSegment' || node.type === 'subagentSegment') {
      collapsed.add(node.id);
    }
  }
  return collapsed;
}

export function InferenceGraph({ model, conversation, onSelectSpan }: Props) {
  const hasUserInteracted = useRef(false);
  const shouldFit = useRef(true);
  const pendingFit = useRef<(() => void) | null>(null);
  const viewportElement = useRef<HTMLDivElement | null>(null);
  const [viewportInitialized, setViewportInitialized] = useState(false);
  const pendingAnchor = useRef<string | null>(null);
  const previousSession = useRef(conversation.sessionId);
  const layoutOffset = useRef({ x: 0, y: 0 });
  const [collapsedSegmentIds, setCollapsedSegmentIds] = useState<Set<string>>(() =>
    computeInitialCollapsed(buildGraph(model, conversation).nodes),
  );

  // Reset to the default-collapsed shape when the user navigates to a different
  // conversation. Live updates within the same conversation (e.g. token polling)
  // preserve any manual expand/collapse the user has applied.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally keyed on sessionId only — re-running on every conversation update would discard manual expand/collapse state
  useEffect(() => {
    pendingAnchor.current = null;
    setCollapsedSegmentIds(computeInitialCollapsed(buildGraph(model, conversation).nodes));
  }, [conversation.sessionId]);

  const toggleSegmentCollapsed = useCallback((segmentId: string) => {
    hasUserInteracted.current = true;
    shouldFit.current = false;
    pendingFit.current?.();
    pendingAnchor.current = segmentId;
    setCollapsedSegmentIds((prev) => {
      const next = new Set(prev);
      if (next.has(segmentId)) next.delete(segmentId);
      else next.add(segmentId);
      return next;
    });
  }, []);

  const markUserInteraction = useCallback(() => {
    hasUserInteracted.current = true;
    shouldFit.current = false;
    pendingFit.current?.();
  }, []);

  const [nodes, setNodes, onNodesChange] = useNodesState<InferenceFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<InferenceFlowEdge>([]);
  const currentNodes = useRef(nodes);
  currentNodes.current = nodes;

  // Re-run layout whenever the underlying model, conversation, or collapse state
  // changes. Drag-induced position updates flow through onNodesChange and live in
  // local state until the next layout pass overwrites them.
  useEffect(() => {
    const built = buildGraph(model, conversation);
    const laid = layoutGraph(built.nodes, built.edges, model, conversation, collapsedSegmentIds);
    const sameSession = previousSession.current === conversation.sessionId;
    const anchorId = sameSession ? pendingAnchor.current : null;
    pendingAnchor.current = null;
    previousSession.current = conversation.sessionId;
    if (!sameSession) layoutOffset.current = { x: 0, y: 0 };
    const offsetNodes = laid.nodes.map((node) => ({
      ...node,
      position: {
        x: node.position.x + layoutOffset.current.x,
        y: node.position.y + layoutOffset.current.y,
      },
    }));
    const positioned = anchorId
      ? anchorLayout(offsetNodes, currentNodes.current, anchorId)
      : offsetNodes;
    if (laid.nodes.length > 0) {
      layoutOffset.current = {
        x: positioned[0].position.x - laid.nodes[0].position.x,
        y: positioned[0].position.y - laid.nodes[0].position.y,
      };
    }
    setNodes(positioned);
    setEdges(styleEdges(laid.edges));
  }, [model, conversation, collapsedSegmentIds, setNodes, setEdges]);

  const ctx = useMemo(
    () => ({ onSelectSpan, collapsedSegmentIds, toggleSegmentCollapsed }),
    [onSelectSpan, collapsedSegmentIds, toggleSegmentCollapsed],
  );

  return (
    <InferenceGraphContext.Provider value={ctx}>
      <div ref={viewportElement} className="h-full w-full">
        <ReactFlowProvider>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onInit={() => setViewportInitialized(true)}
            nodeTypes={nodeTypes}
            onPointerDownCapture={markUserInteraction}
            onTouchStartCapture={markUserInteraction}
            onWheelCapture={markUserInteraction}
            onKeyDownCapture={markUserInteraction}
            onClickCapture={markUserInteraction}
            nodesConnectable={false}
            elementsSelectable
            minZoom={0.2}
            maxZoom={1.5}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={16} size={1} />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable position="bottom-right" />
            <FitOnGraphChange
              depKey={conversation.sessionId}
              hasUserInteracted={hasUserInteracted}
              shouldFit={shouldFit}
              pendingFit={pendingFit}
              viewportElement={viewportElement}
              viewportInitialized={viewportInitialized}
            />
          </ReactFlow>
        </ReactFlowProvider>
      </div>
    </InferenceGraphContext.Provider>
  );
}
