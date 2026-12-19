export const ACTION_PRECONDITION_FAILED_CODE = "ACTION_PRECONDITION_FAILED";
export const ACTION_GUARD_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const ALL_GUARDED_HUMAN_ACTIONS = [
  "load_wallet",
  "join_seat",
  "table_buy_in",
  "leave_seat",
  "place_bet",
  "place_bets",
  "start_game",
  "fold",
  "check",
  "call",
  "raise",
  "all_in",
  "hit",
  "stand",
  "double_down",
  "split",
  "buy_insurance",
  "claim_refill",
  "tip_player",
  "buy_coins",
  "ready_next",
  "sync_profile",
  "create_table",
  "verify_table_code",
  "update_table_settings",
  "deposit_liquidity",
  "withdraw_liquidity",
  "pause_table",
  "resume_table",
  "close_table",
  "unlock_table_balance",
  "record_visit",
] as const;

export type GuardedHumanActionName = (typeof ALL_GUARDED_HUMAN_ACTIONS)[number];

export const GUARDED_HUMAN_ACTION_SET = new Set<string>(ALL_GUARDED_HUMAN_ACTIONS);

export const TURN_ACTION_SET = new Set<string>([
  "fold",
  "check",
  "call",
  "raise",
  "all_in",
  "hit",
  "stand",
  "double_down",
  "split",
  "buy_insurance",
]);

const HOST_SHORT_TAG: Record<string, string> = {
  update_table_settings: "upd",
  deposit_liquidity: "dep",
  withdraw_liquidity: "wdr",
  pause_table: "pau",
  resume_table: "res",
  close_table: "cls",
};

export interface GuardableSeatLike {
  seatIndex?: number;
  playerId?: string | null;
  userId?: string | null;
  isSplitHand?: boolean;
  hand?: { status?: string | null } | null;
}

export interface GuardableTableLike {
  id?: string;
  mode?: string;
  phase?: string;
  status?: string;
  forceClose?: boolean;
  houseId?: string;
  hasTableCode?: boolean;
  tableCode?: string;
  liquidity?: number;
  roundsPlayed?: number;
  currentTurnSeatIndex?: number;
  seats?: GuardableSeatLike[];
  balances?: Record<string, number>;
  holdem?: {
    street?: string;
    currentBet?: number;
    actedThisStreet?: unknown[];
  } | null;
}

export interface GuardableRoomStateLike extends GuardableTableLike {
  matchId?: string;
  matchSeq?: number;
  walletCoins?: Record<string, number>;
  lastDailyClaimDayByPlayer?: Record<string, string>;
  customTables?: Record<string, GuardableTableLike | undefined>;
}

export function isValidActionGuardFormat(value: unknown): value is string {
  return typeof value === "string" && ACTION_GUARD_PATTERN.test(value);
}

export function normalizeActionResultCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (ACTION_GUARD_PATTERN.test(trimmed)) return trimmed;
  const sanitized = trimmed
    .replace(/[^A-Za-z0-9._:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 128);
  return sanitized && ACTION_GUARD_PATTERN.test(sanitized) ? sanitized : "ACTION_REJECTED";
}

export function sanitizeGuardSegment(value: string, maxLen = 48): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : "x";
}

function getSeatPlayerId(seat: GuardableSeatLike | undefined | null): string | null {
  if (!seat) return null;
  if (typeof seat.playerId === "string" && seat.playerId) return seat.playerId;
  if (typeof seat.userId === "string" && seat.userId) return seat.userId;
  return null;
}

export function mapBaseSeatIndex(seats: GuardableSeatLike[], idx: number): number {
  if (!Number.isSafeInteger(idx) || idx < 0) return -1;
  const seatObj = seats[idx];
  if (!seatObj) return idx;
  if (!seatObj.isSplitHand) {
    return seats.slice(0, idx).filter((s) => !s?.isSplitHand).length;
  }
  const seatPid = getSeatPlayerId(seatObj);
  for (let i = idx - 1; i >= 0; i--) {
    const prev = seats[i];
    if (prev && !prev.isSplitHand && getSeatPlayerId(prev) === seatPid) {
      return seats.slice(0, i).filter((s) => !s?.isSplitHand).length;
    }
  }
  return -1;
}

function getPlayerBaseSeats(seats: GuardableSeatLike[], playerId: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i];
    if (!seat || seat.isSplitHand) continue;
    if (getSeatPlayerId(seat) === playerId) {
      const baseIdx = mapBaseSeatIndex(seats, i);
      if (baseIdx >= 0 && !out.includes(baseIdx)) out.push(baseIdx);
    }
  }
  out.sort((a, b) => a - b);
  return out;
}

function isTargetSubTable(target: GuardableTableLike, tableId: string): boolean {
  return tableId !== "table_1" && typeof target.id === "string" && target.id.length > 0;
}

function isTargetOpen(target: GuardableTableLike, tableId: string): boolean {
  if (isTargetSubTable(target, tableId)) {
    return target.status !== "closed" && target.status !== "paused";
  }
  return target.forceClose !== true && target.status !== "closed" && target.status !== "paused";
}

function isPrivateRegularSubTable(target: GuardableTableLike, tableId: string): boolean {
  return (
    isTargetSubTable(target, tableId) &&
    target.mode === "regular" &&
    target.houseId !== "system" &&
    Boolean(target.hasTableCode || target.tableCode)
  );
}

function resolveGuardTarget(
  roomState: GuardableRoomStateLike,
  rawTableId: unknown
): { tableId: string; target: GuardableTableLike | null } {
  const requested = typeof rawTableId === "string" ? rawTableId.trim() : "";
  if (!requested || requested === "table_1" || (roomState.matchId && requested === roomState.matchId)) {
    return { tableId: "table_1", target: roomState };
  }
  const sub = roomState.customTables?.[requested] ?? null;
  return { tableId: requested, target: sub };
}

function sanitizeDay(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
}

function formatValidToken(token: string): string | null {
  return isValidActionGuardFormat(token) ? token : null;
}

/**
 * Pure deterministic actionGuard builder shared between client (at send instant from
 * latest SDK snapshot) and server (in pre-mutation precondition validation).
 * Returns null whenever the action's precondition does not hold on the given state.
 */
export function computeActionGuardFromNormalizedState(
  roomState: GuardableRoomStateLike | null | undefined,
  playerId: string | undefined,
  actionData: Record<string, unknown>
): string | null {
  if (!roomState || !playerId) return null;
  const actionName = typeof actionData.action === "string" ? actionData.action : "";
  if (!GUARDED_HUMAN_ACTION_SET.has(actionName)) return null;

  const matchSeq = Math.max(1, Math.trunc(Number(roomState.matchSeq) || 1));

  if (actionName === "load_wallet") {
    if (roomState.forceClose === true) return null;
    return formatValidToken(`wallet:v1:m${matchSeq}`);
  }

  if (actionName === "sync_profile") {
    if (roomState.forceClose === true) return null;
    return formatValidToken(`prof:v1:m${matchSeq}`);
  }

  if (actionName === "buy_coins") {
    if (roomState.forceClose === true) return null;
    const wallet = Math.max(
      0,
      Math.floor(Number(roomState.walletCoins?.[playerId] ?? roomState.balances?.[playerId] ?? 0))
    );
    return formatValidToken(`buy:v1:m${matchSeq}:w${wallet}`);
  }

  if (actionName === "claim_refill") {
    if (roomState.forceClose === true) return null;
    const reqDay = sanitizeDay(actionData.claimDay) || "auto";
    const lastDay = sanitizeDay(roomState.lastDailyClaimDayByPlayer?.[playerId]) || "none";
    return formatValidToken(`refill:v1:m${matchSeq}:d${reqDay}:l${lastDay}`);
  }

  if (actionName === "create_table") {
    if (roomState.forceClose === true) return null;
    let activeCustomCount = 0;
    for (const ct of Object.values(roomState.customTables || {})) {
      if (!ct || ct.houseId === "system" || ct.status === "closed") continue;
      activeCustomCount += 1;
    }
    const reqTid =
      typeof actionData.tableId === "string" && actionData.tableId.trim()
        ? sanitizeGuardSegment(actionData.tableId.trim(), 32)
        : "auto";
    return formatValidToken(`create:v1:m${matchSeq}:t${reqTid}:c${activeCustomCount}`);
  }

  const { tableId, target } = resolveGuardTarget(roomState, actionData.tableId);
  if (!target) return null;
  const tid = sanitizeGuardSegment(tableId, 48);
  const phase = sanitizeGuardSegment(String(target.phase || "betting"), 16);
  const mode = sanitizeGuardSegment(String(target.mode || "regular"), 16);
  const round = Math.max(0, Math.trunc(Number(target.roundsPlayed) || 0));
  const seats = Array.isArray(target.seats) ? target.seats : [];

  if (actionName === "record_visit") {
    if (target.status === "closed" || target.forceClose === true) return null;
    return formatValidToken(`visit:v1:${tid}`);
  }

  if (actionName === "verify_table_code") {
    if (!isTargetSubTable(target, tableId) || target.status === "closed") return null;
    const st = sanitizeGuardSegment(String(target.status || "waiting"), 12);
    return formatValidToken(`code:v1:${tid}:s${st}`);
  }

  const hostTag = HOST_SHORT_TAG[actionName];
  if (hostTag) {
    if (!isTargetSubTable(target, tableId) || target.status === "closed") return null;
    if (target.houseId !== playerId) return null;
    if (actionName === "withdraw_liquidity" && (target.phase === "playing" || target.phase === "dealer_turn")) {
      return null;
    }
    const st = sanitizeGuardSegment(String(target.status || "waiting"), 12);
    const liq = Math.max(0, Math.round(Number(target.liquidity) || 0));
    return formatValidToken(`host:v1:${hostTag}:${tid}:s${st}:p${phase}:l${liq}`);
  }

  if (!isTargetOpen(target, tableId)) return null;

  if (actionName === "join_seat") {
    const phaseSittable =
      target.phase === "betting" ||
      target.phase === "settled" ||
      (target.mode === "regular" && (target.phase === "playing" || target.phase === "dealer_turn"));
    if (!phaseSittable) return null;
    const rawSeatIdx = typeof actionData.seatIndex === "number" ? actionData.seatIndex : -1;
    const mappedIdx = mapBaseSeatIndex(seats, rawSeatIdx);
    const baseSeats = seats.filter((s) => !s?.isSplitHand);
    const seat = mappedIdx >= 0 ? baseSeats[mappedIdx] : undefined;
    if (!seat || getSeatPlayerId(seat) !== null) return null;
    if (seats.some((s) => getSeatPlayerId(s) === playerId)) return null;
    return formatValidToken(`sit:v1:${tid}:s${mappedIdx}:m${mode}`);
  }

  if (actionName === "place_bets" || actionName === "place_bet" || actionName === "start_game") {
    if (target.phase !== "betting" && target.phase !== "settled") return null;
    const currentSeatIndices = getPlayerBaseSeats(seats, playerId);
    if (currentSeatIndices.length === 0) return null;
    if (Array.isArray(actionData.seatIndices) && actionData.seatIndices.length > 0) {
      const requested = Array.from(
        new Set(
          actionData.seatIndices
            .filter((idx): idx is number => typeof idx === "number")
            .map((idx) => mapBaseSeatIndex(seats, idx))
        )
      ).sort((a, b) => a - b);
      if (
        requested.some((idx) => idx < 0) ||
        requested.length !== currentSeatIndices.length ||
        requested.some((idx, i) => idx !== currentSeatIndices[i])
      ) {
        return null;
      }
    } else if (typeof actionData.seatIndex === "number") {
      const mapped = mapBaseSeatIndex(seats, actionData.seatIndex);
      if (mapped < 0 || !currentSeatIndices.includes(mapped)) return null;
    }
    return formatValidToken(`deal:v1:${tid}:r${round}:p${phase}:s${currentSeatIndices.join(".")}`);
  }

  if (TURN_ACTION_SET.has(actionName)) {
    if (target.phase !== "playing" || !target.holdem) return null;
    const turnIdx =
      typeof target.currentTurnSeatIndex === "number" ? target.currentTurnSeatIndex : -1;
    if (turnIdx < 0) return null;
    if (typeof actionData.seatIndex === "number" && actionData.seatIndex !== turnIdx) return null;
    const activeSeat = seats[turnIdx];
    if (!activeSeat || getSeatPlayerId(activeSeat) !== playerId || activeSeat.hand?.status !== "playing") {
      return null;
    }
    const street = sanitizeGuardSegment(String(target.holdem.street || "preflop"), 10);
    const curBet = Math.max(0, Math.round(Number(target.holdem.currentBet) || 0));
    const actedCount = Array.isArray(target.holdem.actedThisStreet)
      ? target.holdem.actedThisStreet.length
      : 0;
    return formatValidToken(
      `turn:v1:${tid}:r${round}:st${street}:s${turnIdx}:b${curBet}:a${actedCount}`
    );
  }

  if (actionName === "leave_seat") {
    if (target.mode === "tournament") return null;
    const myBaseSeats = getPlayerBaseSeats(seats, playerId);
    const isPriv = isPrivateRegularSubTable(target, tableId);
    const hasPrivateBal = isPriv && (Number(target.balances?.[playerId]) || 0) > 0;
    if (myBaseSeats.length === 0 && !hasPrivateBal) return null;
    const isMidHand = target.phase === "playing" || target.phase === "dealer_turn";
    if (isMidHand) {
      const targetIndices =
        Array.isArray(actionData.seatIndices) && actionData.seatIndices.length > 0
          ? actionData.seatIndices
              .filter((idx): idx is number => typeof idx === "number")
              .map((idx) => mapBaseSeatIndex(seats, idx))
          : typeof actionData.seatIndex === "number"
          ? [mapBaseSeatIndex(seats, actionData.seatIndex)]
          : myBaseSeats;
      const baseSeats = seats.filter((s) => !s?.isSplitHand);
      const hasActiveHand = targetIndices.some((idx) => {
        const s = idx >= 0 ? baseSeats[idx] : undefined;
        return Boolean(s && getSeatPlayerId(s) === playerId && s.hand !== null && s.hand !== undefined);
      });
      if (hasActiveHand) return null;
    }
    const seatSeg = myBaseSeats.length > 0 ? myBaseSeats.join(".") : "none";
    return formatValidToken(`leave:v1:${tid}:r${round}:p${phase}:s${seatSeg}`);
  }

  if (actionName === "table_buy_in") {
    if (!isPrivateRegularSubTable(target, tableId)) return null;
    if (target.phase !== "betting" && target.phase !== "settled") return null;
    const tableBal = Math.max(0, Math.floor(Number(target.balances?.[playerId] ?? 0)));
    return formatValidToken(`buyin:v1:${tid}:r${round}:p${phase}:b${tableBal}`);
  }

  if (actionName === "ready_next") {
    return formatValidToken(`next:v1:${tid}:r${round}:p${phase}`);
  }

  if (actionName === "unlock_table_balance") {
    return formatValidToken(`unlock:v1:${tid}:r${round}:p${phase}`);
  }

  if (actionName === "tip_player") {
    const reqPid = typeof actionData.toPlayerId === "string" ? actionData.toPlayerId.trim() : "";
    const reqSeatIdx =
      typeof actionData.seatIndex === "number" && Number.isInteger(actionData.seatIndex)
        ? actionData.seatIndex
        : -1;
    let recipIdx = -1;
    let recipPid: string | null = null;
    if (reqSeatIdx >= 0 && reqSeatIdx < seats.length && getSeatPlayerId(seats[reqSeatIdx])) {
      recipIdx = reqSeatIdx;
      recipPid = getSeatPlayerId(seats[reqSeatIdx]);
    } else if (reqPid) {
      recipIdx = seats.findIndex((s) => getSeatPlayerId(s) === reqPid);
      recipPid = recipIdx >= 0 ? getSeatPlayerId(seats[recipIdx]) : null;
    }
    if (recipIdx < 0 || !recipPid || recipPid === playerId) return null;
    const senderWallet = Math.max(
      0,
      Math.floor(Number(roomState.walletCoins?.[playerId] ?? roomState.balances?.[playerId] ?? 0))
    );
    const shortTid = sanitizeGuardSegment(tableId, 32);
    const shortRecip = sanitizeGuardSegment(recipPid, 24);
    return formatValidToken(
      `tip:v1:${shortTid}:r${round}:s${recipIdx}:u${shortRecip}:w${senderWallet}`
    );
  }

  return null;
}
