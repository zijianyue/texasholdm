import {
  ChaCha20Rng,
  deriveSeedHex,
  isValidSeedHex,
  SdkProtocolError,
  type InitResult,
  type MatchConfig,
} from "../serverSdk/core";
import type { PlayingCard, TournamentSettings } from "../../store/gameStore";
import { gameRules } from "../../config/gameRules";
import { LEGACY_FALLBACK_ROOT_SEED_HEX, shuffleShoeWithVrfRng } from "./deckAndVrf";
import { syncPlatformPlayerProfilesIntoState } from "./platformSync";
import { buildCachedRoomPlayerViews } from "./walletAndPrivate";
import {
  DEFAULT_GAME_COINS,
  DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC,
  computeRoomJoinable,
  formatDefaultOpaquePlayerName,
  resolveConfiguredOwnerPlayerIds,
  sanitizeJson,
  type BlackjackCarryover,
  type OnlineSubTableState,
  type RoomSeatState,
  type RoyalBlackjackRoomState,
} from "./types";

export async function initializeRoyalBlackjackRoom(
  config: MatchConfig,
  { hostedWallets = false } = {},
): Promise<InitResult<RoyalBlackjackRoomState>> {
  if (
    config.options !== undefined &&
    (typeof config.options !== "object" || config.options === null || Array.isArray(config.options))
  ) {
    throw new SdkProtocolError("INVALID_OPTIONS", "options must be a JSON object.");
  }
  const opts = config.options || {};
  if (Object.hasOwn(opts, "randomSeed") && !isValidSeedHex(opts.randomSeed)) {
    throw new SdkProtocolError(
      "INVALID_OPTIONS",
      "options.randomSeed must be a 64-character lowercase hex string."
    );
  }
  if (
    Object.hasOwn(opts, "randomSeedIndex") &&
    (typeof opts.randomSeedIndex !== "number" ||
      !Number.isSafeInteger(opts.randomSeedIndex) ||
      opts.randomSeedIndex < 0)
  ) {
    throw new SdkProtocolError(
      "INVALID_OPTIONS",
      "options.randomSeedIndex must be a non-negative safe integer."
    );
  }
  if (Object.hasOwn(opts, "seed") && (typeof opts.seed !== "number" || !Number.isFinite(opts.seed))) {
    throw new SdkProtocolError("INVALID_OPTIONS", "options.seed must be a finite number.");
  }

  const randomSeed = isValidSeedHex(opts.randomSeed)
    ? opts.randomSeed
    : deriveSeedHex(
        LEGACY_FALLBACK_ROOT_SEED_HEX,
        "legacy-options-seed",
        config.gameId || "royal-blackjack",
        config.matchId,
        String(config.matchSeq),
        String(typeof opts.seed === "number" ? opts.seed : 1)
      );
  const randomSeedIndex =
    typeof opts.randomSeedIndex === "number" &&
    Number.isSafeInteger(opts.randomSeedIndex) &&
    opts.randomSeedIndex >= 0
      ? opts.randomSeedIndex
      : undefined;

  const maxSeats = Math.min(7, Math.max(1, Number(opts.maxSeats) || 7));
  const mode = opts.mode === "tournament" ? "tournament" : "regular";
  const minBet = Math.max(1, Number(opts.minBet) || 10);
  const maxBet = Math.max(minBet, Number(opts.maxBet) || 500);
  const actionTimeLimitSec = Math.max(5, Number(opts.actionTimeLimitSec) || 20);
  const disconnectGraceSec = Math.max(
    0,
    Number(opts.disconnectGraceSec ?? DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC)
  );
  const lagGraceSec = Math.max(0, Number(opts.lagGraceSec ?? DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC));
  const winningRule = opts.winningRule === "dealer_wins_ties" ? "dealer_wins_ties" : "standard";
  const order = opts.order === "random" ? "random" : "sequential";

  const carryover = hostedWallets ? null : (config.carryover as unknown as BlackjackCarryover | null) || null;
  const tournamentOpts = (opts.tournament as TournamentSettings | undefined) || undefined;
  const initialWallets =
    !hostedWallets && opts.initialWalletCoins && typeof opts.initialWalletCoins === "object"
      ? (opts.initialWalletCoins as Record<string, number>)
      : {};

  const balances: Record<string, number> = { ...(carryover?.balances || {}) };
  const walletCoins: Record<string, number> = { ...initialWallets, ...(carryover?.walletCoins || {}) };
  const durableWalletLoadedByPlayer: Record<string, boolean> = {};
  const lastDailyClaimDayByPlayer: Record<string, string> = {};
  for (const [pid, val] of Object.entries(walletCoins)) {
    if (typeof val === "number" && val >= 0) durableWalletLoadedByPlayer[pid] = true;
  }
  const playerNames: Record<string, string> = { ...(carryover?.playerNames || {}) };
  const playerAvatars: Record<string, string> = { ...(carryover?.playerAvatars || {}) };
  let totalTokensIssued = carryover?.totalTokensIssued || 0;

  for (const pid of config.players) {
    if (!hostedWallets && typeof walletCoins[pid] !== "number") {
      walletCoins[pid] = DEFAULT_GAME_COINS;
      durableWalletLoadedByPlayer[pid] = false;
      totalTokensIssued += DEFAULT_GAME_COINS;
    }
    if (!hostedWallets && mode === "regular" && typeof balances[pid] !== "number") {
      balances[pid] = walletCoins[pid];
    }
    if (!playerNames[pid] || playerNames[pid] === pid) {
      playerNames[pid] = formatDefaultOpaquePlayerName(pid);
    }
  }

  const totalShoeCards = gameRules.deckCount * 52;
  const minRemainingBeforeCutCard = Math.floor(totalShoeCards * (1 - gameRules.shufflePenetration));
  const primaryRng = ChaCha20Rng.fromDerived(randomSeed, "table_1", String(config.matchSeq));
  let deck: PlayingCard[];
  let discardCount: number;

  if (carryover?.deck && carryover.deck.length >= minRemainingBeforeCutCard) {
    deck = carryover.deck.map((c) => ({ suit: c.suit, value: c.value }));
    primaryRng.shuffle(deck);
    discardCount = carryover.discardCount || totalShoeCards - deck.length;
  } else {
    deck = shuffleShoeWithVrfRng(primaryRng, gameRules.deckCount);
    discardCount = 0;
  }

  const restoreSettled = carryover?.settledPhase === "settled" && Array.isArray(carryover.settledSeats);
  const seats: RoomSeatState[] = restoreSettled
    ? JSON.parse(JSON.stringify(carryover!.settledSeats))
    : Array.from({ length: maxSeats }, (_, idx) => ({
        seatIndex: idx,
        playerId:
          carryover?.seatedPlayers && idx < carryover.seatedPlayers.length
            ? carryover.seatedPlayers[idx]
            : null,
        isReady: false,
        hand: null,
      }));

  const state: RoyalBlackjackRoomState = {
    matchId: config.matchId,
    matchSeq: config.matchSeq,
    randomSeed,
    ...(randomSeedIndex !== undefined ? { randomSeedIndex } : {}),
    rngState: primaryRng.getState(),
    mode,
    winningRule,
    order,
    minBet,
    maxBet,
    actionTimeLimitSec,
    disconnectGraceSec,
    lagGraceSec,
    disconnectedAtElapsedSec: {},
    phase: restoreSettled ? "settled" : "betting",
    players: [...config.players],
    playerNames,
    playerAvatars,
    balances,
    walletCoins,
    ...(hostedWallets ? { walletLedger: { revision: 0, accounts: {} } } : {}),
    prizePoolCoins: carryover?.prizePoolCoins || 0,
    ...(tournamentOpts ? { tournament: tournamentOpts } : {}),
    tournamentHistory: carryover?.tournamentHistory || [],
    seats,
    dealerHand:
      restoreSettled && carryover?.settledDealerHand
        ? JSON.parse(JSON.stringify(carryover.settledDealerHand))
        : null,
    deck,
    discardCount,
    shuffleSeq: 0,
    turnOrder: Array.from({ length: maxSeats }, (_, i) => maxSeats - 1 - i),
    currentTurnSeatIndex: -1,
    phaseStartElapsedSec: 0,
    elapsedSeconds: 0,
    roundsPlayed: carryover?.roundsPlayed || 0,
    lastSettlementUnit: null,
    lastRoundSummary: carryover?.lastRoundSummary || null,
    roundHistory:
      Array.isArray(carryover?.roundHistory) && carryover.roundHistory.length > 0
        ? carryover.roundHistory.slice(0, 50)
        : [],
    matchSettledRounds: [],
    matchTournamentResults: [],
    durableWalletLoadedByPlayer,
    lastDailyClaimDayByPlayer,
    customTables: (() => {
      if (!carryover?.customTables) return {};
      const next: Record<string, OnlineSubTableState> = {};
      for (const [tid, ct] of Object.entries(carryover.customTables)) {
        if (!ct || ct.status === "closed") continue;
        const clonedCt = JSON.parse(JSON.stringify(ct)) as OnlineSubTableState & {
          seed?: unknown;
          prngCalls?: unknown;
        };
        delete clonedCt.seed;
        delete clonedCt.prngCalls;
        const subRng = ChaCha20Rng.fromDerived(
          randomSeed,
          "custom_table_match",
          tid,
          String(config.matchSeq)
        );
        if (Array.isArray(clonedCt.deck) && clonedCt.deck.length > 1) {
          clonedCt.deck = clonedCt.deck.map((c) => ({ suit: c.suit, value: c.value }));
          subRng.shuffle(clonedCt.deck);
        } else if (!Array.isArray(clonedCt.deck) || clonedCt.deck.length === 0) {
          clonedCt.deck = shuffleShoeWithVrfRng(subRng, gameRules.deckCount);
          clonedCt.discardCount = 0;
        }
        clonedCt.rngState = subRng.getState();
        next[tid] = clonedCt;
      }
      return next;
    })(),
    unlockedTablesByPlayer: carryover?.unlockedTablesByPlayer
      ? JSON.parse(JSON.stringify(carryover.unlockedTablesByPlayer))
      : {},
    visits: carryover?.visits ?? 1,
    totalTokensIssued,
    totalTokensPaidOut: carryover?.totalTokensPaidOut || 0,
    totalRefillsCount: carryover?.totalRefillsCount || 0,
    ownerPlayerIds: resolveConfiguredOwnerPlayerIds(opts, carryover?.ownerPlayerIds),
    viewRev: 1,
    forceClose: false,
  };

  await syncPlatformPlayerProfilesIntoState(state);
  const sanitizedState = sanitizeJson(state);
  return {
    state: sanitizedState,
    joinable: computeRoomJoinable(sanitizedState, config.players),
    playerViews: buildCachedRoomPlayerViews(sanitizedState, config.players) as any,
    broadcasts: [{ type: "match:initialized", matchId: config.matchId, matchSeq: config.matchSeq }],
  };
}
