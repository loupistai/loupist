/// <reference lib="webworker" />
import {
  computeLayoutPoints,
  type LayoutWorkerRequest,
  type LayoutWorkerResponse,
} from "./layoutCore";

self.onmessage = (event: MessageEvent<LayoutWorkerRequest>) => {
  const { token, nodes, edges, previous } = event.data;
  const previousMap = previous ? new Map(previous) : null;
  const positions = computeLayoutPoints(nodes, edges, previousMap);
  const response: LayoutWorkerResponse = {
    token,
    entries: [...positions.entries()],
  };
  self.postMessage(response);
};
