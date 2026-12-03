/** Non-serializable origin for calls routed through the internal control gateway. */
const automationRequests = new WeakSet<object>();
const connectorRequests = new WeakSet<object>();
export function markAutomationRequest(request: unknown, connector = false): void {
  if (!request || typeof request !== "object") return;
  automationRequests.add(request);
  if (connector) connectorRequests.add(request);
}
export function isConnectorRequest(request: object): boolean {
  return connectorRequests.has(request);
}
export function isAutomationRequest(request: object): boolean {
  return automationRequests.has(request);
}

const connectorQueueRequests = new WeakMap<object, string>();
const connectorQueueRuns = new Map<string, string>();
export const connectorQueueKey = (id: string): string => `queue:${id}`;
export function markConnectorQueueRequest(request: object, id: string, background: boolean): void {
  if (background) markAutomationRequest(request, true);
  connectorQueueRequests.set(request, connectorQueueKey(id));
}
export function connectorQueueForRequest(request: object): string | undefined {
  return connectorQueueRequests.get(request);
}
export function associateConnectorQueueRun(sessionId: string, runId: string, queueItemId: string): void {
  if (connectorQueueRuns.size >= 4096) connectorQueueRuns.delete(connectorQueueRuns.keys().next().value!);
  connectorQueueRuns.set(`${sessionId}:${runId}`, queueItemId);
}
export function connectorQueueForRun(sessionId: string, runId: string): string | undefined {
  return connectorQueueRuns.get(`${sessionId}:${runId}`);
}
