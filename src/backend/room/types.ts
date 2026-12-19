import type { ChaCha20State, GameCommand } from "../serverSdk/core";
import type {
  PlayingCard,
  HandStatus,
  SideBets,
  SeatResult,
  TableSettings,
  TournamentSettings,
  TournamentRecord,
} from "../../store/gameStore";
import type { SettlementUnitEnvelope } from "../platformContract";
import type { HoldemActionTag, HoldemTableState } from "../texasHoldemEngine";

export const DEFAULT_GAME_COINS = 1000;
export const DAILY_FREE_COINS = 1000;
export const MAX_ACTIVE_CUSTOM_TABLES_PER_ROOM = 15;
export const MAX_ACTIVE_CUSTOM_TABLES_PER_HOST = 3;
export const DEFAULT_CUSTOM_TABLE_MAX_HOSTING_TIME_MS = 5 * 60 * 1000;
export const DEFAULT_PLAYER_LAG_DISCONNECT_WAIT_SEC = 10;

export type BlackjackPlayerInput = (
  | {
      action: "join_seat";
      tableId?: string;
      seatIndex: number;
      playerName?: string;
      playerAvatar?: string;
      tableCode?: string;
      buyInAmount?: number;
    }
  | { action: "table_buy_in"; tableId: string; amount: number }
  | { action: "leave_seat"; tableId?: string; seatIndex?: number; seatIndices?: number[] }
  | {
      action: "place_bet";
      tableId?: string;
      seatIndex?: number;
      seatIndices?: number[];
      amount: number;
      sideBets?: SideBets;
      pairBet?: number;
      plus3Bet?: number;
    }
  | {
      action: "place_bets";
      tableId?: string;
      seatIndices: number[];
      amount: number;
      sideBets?: SideBets;
      pairBet?: number;
      plus3Bet?: number;
    }
  | { action: "start_game"; tableId?: string }
  | { action: "fold"; tableId?: string; seatIndex?: number }
  | { action: "check"; tableId?: string; seatIndex?: number }
  | { action: "call"; tableId?: string; seatIndex?: number }
  | { action: "raise"; tableId?: string; seatIndex?: number; amount: number }
  | { action: "all_in"; tableId?: string; seatIndex?: number }
  | { action: "hit"; tableId?: string; seatIndex: number }
  | { action: "stand"; tableId?: string; seatIndex: number }
  | { action: "double_down"; tableId?: string; seatIndex: number }
  | { action: "split"; tableId?: string; seatIndex: number }
  | { action: "buy_insurance"; tableId?: string; seatIndex: number }
  | { action: "claim_refill"; tableId?: string }
  | { action: "tip_player"; tableId?: string; toPlayerId: string; seatIndex?: number; amount: number }
  | { action: "buy_coins"; usdAmount: number }
  | { action: "ready_next"; tableId?: string }
  | {
      action: "sync_profile";
      name?: string;
      avatar?: string;
    }
  | {
      action: "create_table";
      tableId?: string;
      settings: TableSettings;
      liquidity: number;
      playerName?: string;
      playerAvatar?: string;
    }
  | { action: "verify_table_code"; tableId: string; tableCode: string }
  | { action: "update_table_settings"; tableId: string; settings: Partial<TableSettings> }
  | { action: "deposit_liquidity"; tableId: string; amount: number }
  | { action: "withdraw_liquidity"; tableId: string; amount: number }
  | { action: "pause_table"; tableId: string }
  | { action: "resume_table"; tableId: string }
  | { action: "close_table"; tableId: string }
  | { action: "unlock_table_balance"; tableId: string }
  | { action: "record_visit"; tableId: string }
) & { actionGuard?: string };

export type BlackjackHostCommand =
  | { action: "force_deal"; tableId?: string }
  | { action: "update_stakes"; tableId?: string; minBet: number; maxBet: number }
  | { action: "close_table"; tableId?: string };

export interface RoomHandState {
  cards: PlayingCard[];
  bet: number;
  streetBet?: number;
  totalCommitted?: number;
  folded?: boolean;
  allIn?: boolean;
  lastAction?: HoldemActionTag;
  handRankLabel?: string;
  bestFiveKeys?: string[];
  insuranceBet: number;
  sideBets: SideBets;
  sideBetPairWon: number;
  sideBetPlus3Won: number;
  isDoubled?: boolean;
  status: HandStatus;
  score: number;
}

export interface RoomSeatState {
  seatIndex: number;
  playerId: string | null;
  isReady: boolean;
  seatedAtElapsedSec?: number;
  hand: RoomHandState | null;
  isSplitHand?: boolean;
  originalSeatIndex?: number;
}

export interface RoomRoundSummary {
  roundId: string;
  timestamp: number;
  winnings: Record<string, number>;
  seatResults: SeatResult[];
  dealerScore: number;
}

export interface ArchivedRoundPayload {
  roundId: string;
  tableId: string;
  tableName: string;
  tableMode: "regular" | "tournament";
  tableMinBet: number;
  timestamp: number;
  dealerScore: number;
  winnings: Record<string, number>;
  seatResults: Array<SeatResult & { isDouble?: boolean }>;
  settlementUnit?: SettlementUnitEnvelope | null;
}

export interface ArchivedTournamentPayload {
  tableId: string;
  tableName: string;
  record: TournamentRecord;
  participantIds: string[];
}

export interface PrivateSessionSettlement {
  id: string;
  tableId: string;
  tableName: string;
  role: "player" | "host";
  buyIn: number;
  cashOut: number;
  net: number;
  reason: "leave_table" | "table_closed" | "timeout" | "disconnect_timeout";
  timestamp: number;
}

export interface TipEventRecord {
  id: string;
  fromPlayerId: string;
  fromName: string;
  toPlayerId: string;
  toName: string;
  fromSeatIndex: number;
  toSeatIndex: number;
  amount: number;
  timestamp: number;
}

export interface OnlineSubTableState {
  id: string;
  name: string;
  description?: string;
  houseId: string;
  houseName?: string;
  houseAvatar?: string;
  createdAt: number;
  visits: number;
  liquidity: number;
  initialLiquidity: number;
  stakedFromWallet?: number;
  status: "waiting" | "playing" | "paused" | "closed" | "closing";
  tableCode?: string;
  hasTableCode?: boolean;
  isPublic: boolean;
  emptySince?: number | null;
  maxHostingTimeMs?: number;
  expiresAt?: number | null;
  rngState: ChaCha20State;
  mode: "regular" | "tournament";
  winningRule: "standard" | "dealer_wins_ties";
  order: "sequential" | "random";
  minBet: number;
  maxBet: number;
  actionTimeLimitSec: number;
  phase: "betting" | "playing" | "dealer_turn" | "settled";
  balances: Record<string, number>;
  buyInsByPlayer?: Record<string, number>;
  prizePoolCoins: number;
  tournament?: TournamentSettings;
  tournamentParticipants?: string[];
  tournamentHistory: TournamentRecord[];
  seats: RoomSeatState[];
  dealerHand: {
    cards: PlayingCard[];
    score: number;
    status: HandStatus;
  } | null;
  holdem?: HoldemTableState | null;
  dealerButtonSeatIndex?: number;
  deck: PlayingCard[];
  discardCount: number;
  shuffleSeq?: number;
  turnOrder: number[];
  currentTurnSeatIndex: number;
  phaseStartElapsedSec: number;
  roundsPlayed: number;
  handSeq?: number;
  lastSettlementUnit: SettlementUnitEnvelope | null;
  lastRoundSummary?: RoomRoundSummary | null;
  roundHistory?: RoomRoundSummary[];
  lastTipEvent?: TipEventRecord | null;
}

export interface BlackjackCarryover {
  balances: Record<string, number>;
  walletCoins: Record<string, number>;
  roundsPlayed: number;
  prizePoolCoins: number;
  tournamentHistory: TournamentRecord[];
  deck: PlayingCard[];
  discardCount: number;
  seatedPlayers?: Array<string | null>;
  playerNames?: Record<string, string>;
  playerAvatars?: Record<string, string>;
  lastRoundSummary?: RoomRoundSummary | null;
  roundHistory?: RoomRoundSummary[];
  customTables?: Record<string, OnlineSubTableState>;
  unlockedTablesByPlayer?: Record<string, string[]>;
  visits?: number;
  totalTokensIssued?: number;
  totalTokensPaidOut?: number;
  totalRefillsCount?: number;
  settledPhase?: "betting" | "settled";
  settledDealerHand?: {
    cards: PlayingCard[];
    score: number;
    status: HandStatus;
  } | null;
  settledSeats?: RoomSeatState[];
  ownerPlayerIds?: string[];
}

export interface WalletStanding {
  season: number;
  netProfit: number;
  handsPlayed: number;
  handsWon: number;
  blackjacks: number;
  walletCoins: number;
  updatedAtMs: number;
  lastDailyClaimDay?: string;
  reservedByMatch?: string;
}

export interface WalletAccount {
  revision: number;
  standing: WalletStanding | null;
}

export interface RoyalBlackjackRoomState {
  matchId: string;
  matchSeq: number;
  randomSeed: string;
  randomSeedIndex?: number;
  rngState: ChaCha20State;
  mode: "regular" | "tournament";
  winningRule: "standard" | "dealer_wins_ties";
  order: "sequential" | "random";
  minBet: number;
  maxBet: number;
  actionTimeLimitSec: number;
  disconnectGraceSec?: number;
  lagGraceSec?: number;
  disconnectedAtElapsedSec?: Record<string, number>;
  phase: "betting" | "playing" | "dealer_turn" | "settled";
  players: string[];
  playerNames?: Record<string, string>;
  playerAvatars?: Record<string, string>;
  balances: Record<string, number>;
  walletCoins: Record<string, number>;
  walletLedger?: {
    revision: number;
    accounts: Record<string, WalletAccount>;
    scopeUnavailable?: true;
    joinedPlayers?: string[];
    commands?: GameCommand<BlackjackHostCommand>[];
  };
  prizePoolCoins: number;
  tournament?: TournamentSettings;
  tournamentParticipants?: string[];
  tournamentHistory: TournamentRecord[];
  seats: RoomSeatState[];
  dealerHand: {
    cards: PlayingCard[];
    score: number;
    status: HandStatus;
  } | null;
  holdem?: HoldemTableState | null;
  dealerButtonSeatIndex?: number;
  deck: PlayingCard[];
  discardCount: number;
  shuffleSeq?: number;
  turnOrder: number[];
  currentTurnSeatIndex: number;
  phaseStartElapsedSec: number;
  elapsedSeconds: number;
  roundsPlayed: number;
  handSeq?: number;
  lastSettlementUnit: SettlementUnitEnvelope | null;
  lastRoundSummary?: RoomRoundSummary | null;
  roundHistory?: RoomRoundSummary[];
  matchSettledRounds?: ArchivedRoundPayload[];
  matchTournamentResults?: ArchivedTournamentPayload[];
  customTables?: Record<string, OnlineSubTableState>;
  unlockedTablesByPlayer?: Record<string, string[]>;
  visits?: number;
  totalTokensIssued?: number;
  totalTokensPaidOut?: number;
  totalRefillsCount?: number;
  ownerPlayerIds?: string[];
  recentClientActionOutcomes?: Record<
    string,
    Array<{ reqId: string; status: "applied" | "rejected"; code?: string }>
  >;
  recentPrivateSettlements?: Record<string, PrivateSessionSettlement[]>;
  durableWalletLoadedByPlayer?: Record<string, boolean>;
  lastDailyClaimDayByPlayer?: Record<string, string>;
  lastTipEvent?: TipEventRecord | null;
  tipSeq?: number;
  viewRev?: number;
  forceClose: boolean;
}

export type TableExecutionTarget = RoyalBlackjackRoomState | OnlineSubTableState;

export type InputApplyOutcome =
  | { status: "applied" }
  | { status: "rejected"; code: string };

export interface PerPlayerRoundStat {
  handsPlayed: number;
  handsWon: number;
  handsLost: number;
  handsPushed: number;
  blackjackCount: number;
  doubleCount: number;
  splitCount: number;
  sideBetHands: number;
  sideBetWins: number;
  sideBetNet: number;
  sideBetGrossWin: number;
  pairWins: number;
  plus3Wins: number;
  bestSingleWin: number;
  netCoinsDelta: number;
  grossWager: number;
  grossPayout: number;
}

export interface AgentLegalActionDescriptor {
  action:
    | "join_seat"
    | "place_bet"
    | "start_game"
    | "fold"
    | "check"
    | "call"
    | "raise"
    | "all_in"
    | "hit"
    | "stand"
    | "double_down"
    | "split"
    | "buy_insurance"
    | "claim_refill";
  tableId: string;
  seatIndex?: number;
  minAmount?: number;
  maxAmount?: number;
}

export * from "./roomUtils";
