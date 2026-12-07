export type PendingDelegationRequest = {
  from: string;
  name: string;
  task?: string;
  position?: { x: number; y: number };
  purpose?: "handoff";
  expiresAt: number;
};

export type LegacyDelegationRequestMatch = PendingDelegationRequest & { requestId: string };

const requests = new Map<string, PendingDelegationRequest>();
export const DELEGATION_REQUEST_TTL_MS = 120_000;

export function rememberDelegationRequest(
  requestId: string,
  request: Omit<PendingDelegationRequest, "expiresAt">,
  now = Date.now(),
) {
  for (const [id, pending] of requests) {
    if (pending.expiresAt <= now) requests.delete(id);
  }
  requests.set(requestId, { ...request, expiresAt: now + DELEGATION_REQUEST_TTL_MS });
}

export function takeDelegationRequest(requestId?: string, now = Date.now()) {
  if (!requestId) return undefined;
  const pending = requests.get(requestId);
  requests.delete(requestId);
  return pending && pending.expiresAt > now ? pending : undefined;
}

/** A pre-correlation daemon omits request_id on success; recover a pending
 * placement by the stable parent/name pair when that legacy event arrives. */
export function takeLegacyDelegationRequest(from: string, name: string, now = Date.now()): LegacyDelegationRequestMatch | undefined {
  let match: [string, PendingDelegationRequest] | undefined;
  for (const [requestId, pending] of requests) {
    if (pending.expiresAt <= now) {
      requests.delete(requestId);
      continue;
    }
    if (pending.from === from && pending.name.toLowerCase() === name.toLowerCase()) {
      if (match) return undefined;
      match = [requestId, pending];
    }
  }
  if (!match) return undefined;
  requests.delete(match[0]);
  return { ...match[1], requestId: match[0] };
}

