import type { JsonValue } from "@randseed/game-sdk";
import { useGameStore, type PlayingCard, type Table } from "@/store/gameStore";
import { isPublicHoldemHand } from "@/backend/room/handVisibility";

export function encodeCardCompact(card: PlayingCard): string {
  if (!card || card.isHidden) return "??";
  const suitChar =
    card.suit === "spades"
      ? "S"
      : card.suit === "hearts"
      ? "H"
      : card.suit === "diamonds"
      ? "D"
      : "C";
  return `${card.value}${suitChar}`;
}

export function resolveObservedTable(): Table | null {
  const store = useGameStore.getState();
  if (store.activeTableId && store.tables[store.activeTableId]) {
    return store.tables[store.activeTableId];
  }
  const uid = store.currentUser?.id;
  if (uid) {
    for (const table of Object.values(store.tables)) {
      if (table.status !== "closed" && table.seats.some((s) => s.userId === uid)) {
        return table;
      }
    }
  }
  return (
    store.tables["table_1"] ||
    Object.values(store.tables).find((t) => t.status !== "closed") ||
    null
  );
}

export function computeLegalActionsForPlayer(
  table: Table | null,
  playerId: string,
  walletCoins: number
): string[] {
  if (!table || table.status === "closed" || table.status === "paused") return [];
  const actions: string[] = [];
  const mySeatIndices: number[] = [];
  table.seats.forEach((s, idx) => {
    if (s.userId === playerId) mySeatIndices.push(idx);
  });
  const isPlaying = table.status === "playing";
  const isTournament = table.settings.mode === "tournament";

  if (!isPlaying) {
    if (mySeatIndices.length === 0 && table.seats.some((s) => s.userId === null)) {
      actions.push("join_seat");
    }
    if (mySeatIndices.length > 0) {
      if (!isTournament) {
        actions.push("leave_seat");
      }
      actions.push("start_game");
    }
    return actions;
  }

  // Regular tables allow mid-hand seating (waiting for next round) and standing up while waiting
  if (!isTournament && mySeatIndices.length === 0 && table.seats.some((s) => s.userId === null)) {
    actions.push("join_seat");
  }
  if (
    !isTournament &&
    mySeatIndices.length > 0 &&
    mySeatIndices.every((idx) => !table.seats[idx]?.hand)
  ) {
    actions.push("leave_seat");
  }

  const activeSeatIdx = table.currentTurnIndex;
  const activeSeat = activeSeatIdx >= 0 ? table.seats[activeSeatIdx] : null;
  if (
    !activeSeat ||
    activeSeat.userId !== playerId ||
    !activeSeat.hand ||
    activeSeat.hand.status !== "playing"
  ) {
    return actions;
  }

  actions.push("fold");
  const holdem = table.holdem;
  const toCall = Math.max(0, (holdem?.currentBet || 0) - (activeSeat.hand.streetBet || 0));
  const tableBal = table.userBalances?.[playerId]?.balance ?? walletCoins;
  if (toCall === 0) {
    actions.push("check");
  } else {
    actions.push("call");
  }
  if (tableBal > toCall) {
    actions.push("raise");
  }
  if (tableBal > 0) {
    actions.push("all_in");
  }

  return actions;
}

export function buildRoyalBlackjackAgentObservation(): {
  publicState: JsonValue;
  privateState: JsonValue;
} {
  const store = useGameStore.getState();
  const user = store.currentUser;
  const playerId = user?.id || "";
  const walletCoins = Math.floor(user?.balance || 0);
  const table = resolveObservedTable();

  if (!table) {
    return {
      publicState: {
        view: "lobby",
        activeTableCount: Object.values(store.tables).filter((t) => t.status !== "closed").length,
      },
      privateState: {
        playerId,
        walletCoins,
        isMyTurn: false,
        legalActions: [],
      },
    };
  }

  const hideSecretBets = table.settings.mode === "tournament" && table.status !== "playing";
  const mySeatIndices: number[] = [];
  const myHands: JsonValue[] = [];

  const publicSeats: JsonValue[] = table.seats.map((seat, idx) => {
    const showHand = isPublicHoldemHand(table.holdem, seat.hand?.folded);
    if (seat.userId === playerId) {
      mySeatIndices.push(idx);
      if (seat.hand) {
        myHands.push({
          seatIndex: idx,
          cards: seat.hand.cards.map(encodeCardCompact),
          score: seat.hand.score,
          bet: seat.hand.bet,
          insuranceBet: seat.hand.insuranceBet || 0,
          sidePair: seat.hand.sideBets?.pair || 0,
          sidePlus3: seat.hand.sideBets?.twentyOnePlusThree || 0,
          status: seat.hand.status,
        });
      }
    }
    return {
      seatIndex: idx,
      occupied: seat.userId !== null,
      playerId: seat.userId,
      isReady: seat.isReady,
      isSplit: Boolean(seat.isSplitHand),
      waitingNextRound: table.status === "playing" && seat.userId !== null && !seat.hand,
      hand: seat.hand
        ? {
            cards: seat.hand.cards.map((card) => showHand ? encodeCardCompact(card) : "??"),
            score: showHand ? seat.hand.score : 0,
            bet: hideSecretBets ? 0 : seat.hand.bet,
            status: seat.hand.status,
          }
        : null,
    };
  });

  const dealerCards = table.dealerHand ? table.dealerHand.cards.map(encodeCardCompact) : [];
  const legalActions = computeLegalActionsForPlayer(table, playerId, walletCoins);
  const isMyTurn =
    table.status === "playing" &&
    table.currentTurnIndex >= 0 &&
    table.seats[table.currentTurnIndex]?.userId === playerId;
  const tableBalance =
    table.userBalances?.[playerId]?.balance !== undefined
      ? Math.floor(table.userBalances[playerId].balance)
      : walletCoins;

  const publicState: JsonValue = {
    tableId: table.id,
    mode: table.settings.mode,
    status: table.status,
    minBet: table.settings.minBet,
    maxBet: table.settings.maxBet,
    roundsPlayed: table.roundsPlayed || 0,
    deckRemaining: Array.isArray(table.deck) ? table.deck.length : 0,
    activeSeatIndex: table.currentTurnIndex,
    holdem: table.holdem
      ? {
          street: table.holdem.street,
          pot: table.holdem.pot,
          currentBet: table.holdem.currentBet,
          minRaise: table.holdem.minRaise,
          smallBlind: table.holdem.smallBlind,
          bigBlind: table.holdem.bigBlind,
          dealerSeatIndex: table.holdem.dealerSeatIndex,
          communityCards: table.holdem.communityCards.map(encodeCardCompact),
        }
      : null,
    dealer: table.dealerHand
      ? {
          cards: dealerCards,
          score: table.dealerHand.score,
          status: table.dealerHand.status,
        }
      : null,
    seats: publicSeats,
  };

  const privateState: JsonValue = {
    playerId,
    walletCoins,
    tableBalance,
    mySeatIndices,
    isMyTurn,
    legalActions,
    myHands,
  };

  return { publicState, privateState };
}
