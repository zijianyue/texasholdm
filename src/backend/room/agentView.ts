import {
  createAgentObservation,
  type AgentObservation,
  type AgentPlayerViewProjection,
  type AgentPlayerViewRequest,
} from "../serverSdk/core";
import type { HandStatus, PlayingCard } from "../../store/gameStore";
import type { HoldemTableState } from "../holdem/types";
import { projectBlackjackRoomState } from "../platformContract";
import { isPublicHoldemHand } from "./handVisibility";
import {
  buildPlayerRoomActionGuards,
  buildPlayerTableActionGuards,
} from "./actionGuard";
import type { RoomSeatState, RoyalBlackjackRoomState } from "./types";
import { walletBlockReason } from "./walletAndPrivate";

export function buildBlackjackAgentObservation(
  state: RoyalBlackjackRoomState,
  playerId: string,
  tick: number
): AgentObservation {
  const projection = projectBlackjackRoomState(state);
  const privateMap = new Map<string, any>();
  for (const [pid, priv] of Object.entries(projection.privateStates)) {
    privateMap.set(pid, priv as any);
  }
  if (!privateMap.has(playerId)) {
    privateMap.set(playerId, {
      playerId,
      balance: state.balances[playerId] || 0,
      walletCoins: state.walletCoins[playerId] || 0,
      mySeats: [],
      unlockedTableIds: state.unlockedTablesByPlayer?.[playerId] || [],
      ownedTableCodes: {},
      actionGuardsByTable: buildPlayerRoomActionGuards(state, playerId),
    });
  }
  return createAgentObservation(
    {
      matchId: state.matchId,
      sequence: state.matchSeq,
      tick,
      playerId,
    },
    projection.publicState as any,
    privateMap
  );
}

export const projectAgentPlayerView = buildBlackjackAgentObservation;

function encodeAgentCard(card: PlayingCard | undefined | null): string {
  if (!card || card.isHidden) return "??";
  const suitCode =
    card.suit === "spades"
      ? "S"
      : card.suit === "hearts"
      ? "H"
      : card.suit === "diamonds"
      ? "D"
      : "C";
  return `${card.value}${suitCode}`;
}

export function buildCompactServerAgentPlayerViewProjection(
  request: AgentPlayerViewRequest
): AgentPlayerViewProjection {
  const playerId = request.context.playerId;
  const rawState = request.state as unknown as Partial<RoyalBlackjackRoomState> | null;

  if (!rawState || typeof rawState !== "object") {
    return {
      publicState: { tableId: "table_1", phase: "betting", seats: [] },
      privateState: {
        playerId,
        walletCoins: 0,
        tableBalance: 0,
        mySeatIndices: [],
        legalActions: [],
      },
      visibleEvents: [],
      decision: { canAct: false, deadlineAt: null },
    };
  }

  let targetTableId = "table_1";
  let target: {
    mode: "regular" | "tournament";
    minBet: number;
    maxBet: number;
    phase: "betting" | "playing" | "dealer_turn" | "settled";
    balances: Record<string, number>;
    seats: RoomSeatState[];
    dealerHand: { cards: PlayingCard[]; score: number; status: HandStatus } | null;
    holdem?: HoldemTableState | null;
    deck: PlayingCard[];
    currentTurnSeatIndex: number;
    roundsPlayed: number;
    status?: string;
  } = {
    mode: rawState.mode === "tournament" ? "tournament" : "regular",
    minBet: Number(rawState.minBet) || 10,
    maxBet: Number(rawState.maxBet) || 500,
    phase: rawState.phase || "betting",
    balances: rawState.balances || {},
    seats: Array.isArray(rawState.seats) ? rawState.seats : [],
    dealerHand: rawState.dealerHand || null,
    holdem: rawState.holdem,
    deck: Array.isArray(rawState.deck) ? rawState.deck : [],
    currentTurnSeatIndex:
      typeof rawState.currentTurnSeatIndex === "number" ? rawState.currentTurnSeatIndex : -1,
    roundsPlayed: Number(rawState.roundsPlayed) || 0,
  };

  if (rawState.customTables && typeof rawState.customTables === "object") {
    for (const [subId, sub] of Object.entries(rawState.customTables)) {
      if (!sub || sub.status === "closed") continue;
      if (Array.isArray(sub.seats) && sub.seats.some((s) => s.playerId === playerId)) {
        targetTableId = subId;
        target = {
          mode: sub.mode === "tournament" ? "tournament" : "regular",
          minBet: Number(sub.minBet) || 10,
          maxBet: Number(sub.maxBet) || 500,
          phase: sub.phase || "betting",
          balances: sub.balances || {},
          seats: sub.seats,
          dealerHand: sub.dealerHand || null,
          holdem: sub.holdem,
          deck: Array.isArray(sub.deck) ? sub.deck : [],
          currentTurnSeatIndex:
            typeof sub.currentTurnSeatIndex === "number" ? sub.currentTurnSeatIndex : -1,
          roundsPlayed: Number(sub.roundsPlayed) || 0,
          status: sub.status,
        };
        break;
      }
    }
  }

  const walletCoins = Math.floor(Number(rawState.walletCoins?.[playerId]) || 0);
  const tableBalance =
    target.balances[playerId] !== undefined
      ? Math.floor(Number(target.balances[playerId]) || 0)
      : walletCoins;
  const mySeatIndices: number[] = [];
  const myHands: Array<{
    seatIndex: number;
    cards: string[];
    score: number;
    bet: number;
    ins: number;
    status: string;
  }> = [];

  const compactSeats = target.seats.map((seat, idx) => {
    const isMine = seat.playerId === playerId;
    if (isMine) {
      mySeatIndices.push(idx);
      if (seat.hand) {
        myHands.push({
          seatIndex: idx,
          cards: (seat.hand.cards || []).map((c) => encodeAgentCard(c)),
          score: seat.hand.score,
          bet: seat.hand.bet,
          ins: 0,
          status: seat.hand.status,
        });
      }
    }
    const canSeeSeatCards = isPublicHoldemHand(target.holdem, seat.hand?.folded);
    return {
      i: idx,
      p: seat.playerId || null,
      r: Boolean(seat.isReady),
      sp: false,
      h: seat.hand
        ? {
            c: (seat.hand.cards || []).map((c) => (canSeeSeatCards ? encodeAgentCard(c) : "??")),
            s: canSeeSeatCards ? seat.hand.score : 0,
            b: target.mode === "tournament" && target.phase === "betting" ? 0 : seat.hand.streetBet || 0,
            st: seat.hand.folded ? "folded" : seat.hand.allIn ? "all_in" : seat.hand.status,
          }
        : null,
    };
  });

  const dealerCards = target.dealerHand
    ? (target.dealerHand.cards || []).map((card) => encodeAgentCard(card))
    : [];
  const dealerVisibleScore = dealerCards.includes("??") ? 0 : target.dealerHand?.score || 0;

  const legalActions: string[] = [];
  const isPlaying = target.phase === "playing";
  const isTournament = target.mode === "tournament";

  if (!walletBlockReason(rawState, playerId) && target.status !== "closed" && target.status !== "paused") {
    if (target.phase === "betting" || target.phase === "settled") {
      if (mySeatIndices.length === 0 && target.seats.some((s) => !s.playerId)) {
        legalActions.push("join_seat");
      }
      if (mySeatIndices.length > 0) {
        if (!isTournament) legalActions.push("leave_seat");
        legalActions.push("start_game");
      }
      if (target.phase === "settled") {
        legalActions.push("ready_next");
      }
    } else if (isPlaying) {
      if (!isTournament && mySeatIndices.length === 0 && target.seats.some((s) => !s.playerId)) {
        legalActions.push("join_seat");
      }
      const activeSeat =
        target.currentTurnSeatIndex >= 0 ? target.seats[target.currentTurnSeatIndex] : null;
      if (activeSeat && activeSeat.playerId === playerId && activeSeat.hand?.status === "playing") {
        legalActions.push("fold");
        const toCall = Math.max(0, (target.holdem?.currentBet || 0) - (activeSeat.hand.streetBet || 0));
        if (toCall === 0) legalActions.push("check");
        else legalActions.push("call");
        if (tableBalance > toCall) legalActions.push("raise");
        if (tableBalance > 0) legalActions.push("all_in");
      }
    }
  }

  const isMyTurn =
    isPlaying &&
    target.currentTurnSeatIndex >= 0 &&
    target.seats[target.currentTurnSeatIndex]?.playerId === playerId;
  const visibleEvents = request.committedEvents.flatMap((event) => {
    if (!event || typeof event !== "object" || Array.isArray(event)) return [];
    const { type, tableId, roundId } = event;
    if (typeof tableId !== "string" || tableId !== targetTableId) return [];
    if (type === "round:settled" && typeof roundId === "string") return [{ type, tableId, roundId }];
    if (type === "round:dealt" || type === "holdem:street_advanced" || type === "holdem:showdown_reveal") {
      return [{ type, tableId }];
    }
    return [];
  }).slice(-4);

  return {
    publicState: {
      tableId: targetTableId,
      mode: target.mode,
      phase: target.phase,
      minBet: target.minBet,
      maxBet: target.maxBet,
      roundsPlayed: target.roundsPlayed,
      deckRemaining: target.deck.length,
      activeSeatIndex: target.currentTurnSeatIndex,
      dealer: target.dealerHand
        ? {
            cards: dealerCards,
            score: dealerVisibleScore,
            status: target.dealerHand.status,
          }
        : null,
      seats: compactSeats,
    },
    privateState: {
      playerId,
      walletCoins,
      tableBalance,
      mySeatIndices,
      isMyTurn,
      legalActions,
      myHands,
      actionGuards:
        targetTableId === "table_1"
          ? buildPlayerTableActionGuards(rawState as RoyalBlackjackRoomState, playerId)
          : rawState.customTables?.[targetTableId]
          ? buildPlayerTableActionGuards(rawState.customTables[targetTableId], playerId)
          : { joinSeatBySeat: {}, placeBets: null },
    },
    visibleEvents,
    decision: {
      canAct: legalActions.length > 0,
      deadlineAt: null,
    },
  };
}
