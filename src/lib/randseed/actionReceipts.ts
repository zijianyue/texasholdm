export interface RoomActionOutcome {
  reqId: string;
  status: "applied" | "rejected";
  code?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function readPrivateActionOutcomes(state: unknown, playerId: string): RoomActionOutcome[] {
  const self = asRecord(asRecord(state)?.self);
  const privateState = asRecord(self?.privateState);
  if (self?.playerId !== playerId || privateState?.playerId !== playerId ||
      !Array.isArray(privateState.recentActionOutcomes)) return [];

  return privateState.recentActionOutcomes.flatMap((value): RoomActionOutcome[] => {
    const item = asRecord(value);
    if (typeof item?.reqId !== "string" || (item.status !== "applied" && item.status !== "rejected")) return [];
    return [{
      reqId: item.reqId,
      status: item.status,
      ...(typeof item.code === "string" ? { code: item.code } : {}),
    }];
  });
}
