import type { RoomConnectionStatus } from '../../lib/randseedRuntime';
import type { HoldemActionTag, HoldemTableState } from '../../backend/texasHoldemEngine';

export const DEFAULT_GAME_COINS = 1000;

export type User = {
  id: string;
  name: string;
  avatar?: string;
  balance: number;
  bonusBalance?: number;
  role: 'player' | 'creator' | 'publisher';
  isCreator?: boolean;
};

export type CardSuit = 'hearts' | 'diamonds' | 'clubs' | 'spades';
export type CardValue =
  | '2'
  | '3'
  | '4'
  | '5'
  | '6'
  | '7'
  | '8'
  | '9'
  | '10'
  | 'J'
  | 'Q'
  | 'K'
  | 'A';

export interface PlayingCard {
  suit: CardSuit;
  value: CardValue;
  isHidden?: boolean;
}

export interface SideBets {
  pair: number;
  twentyOnePlusThree: number;
}

export type HandStatus = 'playing' | 'stood' | 'busted' | 'blackjack' | 'won' | 'lost' | 'push';

export interface Hand {
  cards: PlayingCard[];
  bet: number;
  streetBet?: number;
  totalCommitted?: number;
  folded?: boolean;
  allIn?: boolean;
  lastAction?: HoldemActionTag;
  handRankLabel?: string;
  bestFiveKeys?: string[];
  insuranceBet?: number;
  sideBets?: SideBets;
  sideBetPairWon?: number;
  sideBetPlus3Won?: number;
  status: HandStatus;
  score: number;
}

export interface PlayerSeat {
  userId: string | null;
  name?: string;
  avatar?: string;
  isReady: boolean;
  hand: Hand | null;
  isSplitHand?: boolean;
  originalSeatIndex?: number;
}

export type WinningRule = 'standard' | 'dealer_wins_ties';
export type TableMode = 'regular' | 'tournament';

export interface TournamentSettings {
  ticketPrice: number;
  startingChips: number;
  hostFeePct: number;
  platformFeePct: number;
  minBetChips: number;
  minSideBetChips?: number;
  isForcedAnte?: boolean;
  isScheduledEscalation?: boolean;
  antePct?: number;
  escalationRounds?: number;
  isSurvivorCap?: boolean;
  targetSurvivors?: number;
  isHardCapRounds?: boolean;
  maxRounds?: number;
  prizeDistribution: 'survivorPaytable' | 'splitByChips';
  minSeats?: number;
  autoCloseAndRefundTimeHours?: number;
}

export interface TournamentRecord {
  id: string;
  timestamp: number;
  rounds: number;
  seatsFilled: number;
  maxSeats: number;
  ticketPrice: number;
  prizePool: number;
  reason: string;
  winners: {
    userId: string;
    name: string;
    chips: number;
    prizeCoins: number;
  }[];
}

export interface TableSettings {
  name?: string;
  description?: string;
  mode?: TableMode;
  tournament?: TournamentSettings;
  minBet: number;
  maxBet: number;
  minBuyIn: number;
  secretBets: boolean;
  actionTimeLimit: number;
  isPublic: boolean;
  tableCode?: string;
  tableCodeHash?: string;
  hasTableCode?: boolean;
  maxSeats: number;
  winningRule: WinningRule;
  order: 'seat' | 'random';
}

export interface PrivateSessionSettlement {
  id: string;
  tableId: string;
  tableName: string;
  role: 'player' | 'host';
  buyIn: number;
  cashOut: number;
  net: number;
  reason: 'leave_table' | 'table_closed' | 'timeout' | 'disconnect_timeout';
  timestamp: number;
}

export interface SeatResult {
  seatIndex: number;
  originalSeatIndex?: number;
  userId?: string;
  playerName?: string;
  playerAvatar?: string;
  bet: number;
  sideBet?: number;
  sideBetWin?: number;
  pairBet?: number;
  pairWin?: number;
  plus3Bet?: number;
  plus3Win?: number;
  insuranceBet?: number;
  insuranceWin?: number;
  isSplit?: boolean;
  isDouble?: boolean;
  win?: number;
  net: number;
  action: string;
  score?: number;
  handRankLabel?: string;
  cardsRevealed?: boolean;
}

export interface Table {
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
  safeAccountAddress: string;
  settings: TableSettings;
  seats: PlayerSeat[];
  userBalances: Record<string, { balance: number; initialBuyIn: number; currency?: 'Gcoin' | 'Bonus' }>;
  buyInsByPlayer?: Record<string, number>;
  inviteLink: string;
  status: 'waiting' | 'playing' | 'paused' | 'closed' | 'closing';
  dealerHand: Hand | null;
  holdem?: HoldemTableState | null;
  dealerButtonSeatIndex?: number;
  deck: PlayingCard[];
  discardCount: number;
  shuffleSeq?: number;
  discardedCards: PlayingCard[];
  currentTurnIndex: number;
  turnOrder?: number[];
  roundsPlayed: number;
  tournamentHistory?: TournamentRecord[];
  emptySince?: number | null;
  maxHostingTimeMs?: number;
  expiresAt?: number | null;
  lastRoundSummary?: {
    roundId: string;
    timestamp: number;
    winnings: Record<string, number>;
    seatResults: SeatResult[];
    dealerScore: number;
  };
  roundHistory?: Array<{
    roundId: string;
    timestamp: number;
    winnings: Record<string, number>;
    seatResults: SeatResult[];
    dealerScore: number;
  }>;
  lastTipEvent?: {
    id: string;
    fromPlayerId: string;
    fromName: string;
    toPlayerId: string;
    toName: string;
    fromSeatIndex: number;
    toSeatIndex: number;
    amount: number;
    timestamp: number;
  } | null;
  actionGuards?: {
    joinSeatBySeat: Record<string, string>;
    placeBets: string | null;
  };
}

export interface GameRecord {
  id: string;
  tableId: string;
  tableMode?: TableMode;
  tableName?: string;
  tableMinBet?: number;
  result: 'win' | 'lose' | 'push' | 'blackjack';
  amountWon: number;
  timestamp: number;
  seatResults: SeatResult[];
  dealerScore?: number;
  currency?: 'Gcoin' | 'Bonus';
}

export interface PersonalArchiveLegacyAggregates {
  regularRounds: number;
  regularWins: number;
  regularNet: number;
  regularBlackjacks: number;
  regularDoubles: number;
  regularSplits: number;
  regularSideBetHands: number;
  regularSideBetWins: number;
  regularSideBetNet: number;
  regularSideBetGrossWin: number;
  regularPairWins: number;
  regularPlus3Wins: number;
  tournamentRounds: number;
  tournamentWins: number;
  tournamentNet: number;
  tournamentBlackjacks: number;
  tournamentSideBetHands: number;
  tournamentSideBetWins: number;
  tournamentSideBetNet: number;
  tournamentSideBetGrossWin: number;
  tournamentPairWins: number;
  tournamentPlus3Wins: number;
  bestSingleWin: number;
}

export interface PersonalArchiveData {
  records: GameRecord[];
  legacyAggregates: PersonalArchiveLegacyAggregates;
  tournamentsEntered: number;
  tournamentsWon: number;
  tournamentPrizeCoinsWon: number;
  totalArchivedMatches: number;
}

export interface OnlinePlayerEntry {
  userId: string;
  name: string;
  avatar?: string;
  isGameCreator?: boolean;
  joinedAt?: number;
  tableId?: string;
  tableName?: string;
  isPlaying?: boolean;
  isDisconnected?: boolean;
}

export interface ActionOutcome {
  ok: boolean;
  code?: string;
  error?: string;
}

export interface GameStore {
  currentUser: User | null;
  isGameOwner: boolean;
  tables: Record<string, Table>;
  activeTableId: string | null;
  gameRecords: GameRecord[];
  onlinePlayers: OnlinePlayerEntry[];
  disconnectedPlayerIds: string[];
  unlockedTableIds: Record<string, boolean>;
  recentPrivateSettlements: PrivateSessionSettlement[];
  roomStatus: RoomConnectionStatus;
  roomError: string | null;
  hasReceivedRoomSnapshot: boolean;
  walletStatus: 'pending' | 'in_use' | 'ready';
  isWalletLoading: boolean;
  walletLoadError: string | null;
  sandboxWalletReadback: { processStartedAt: number; matchMarker: string; revision: number; coins: number } | null;
  isMatchTransitioning: boolean;
  isActionPending: boolean;
  personalArchive: PersonalArchiveData;
  personalArchiveStatus: 'idle' | 'loading' | 'loaded' | 'error';
  personalArchiveError: string | null;
  personalArchiveLastFetchedAt: number | null;
  lastDailyClaimDay: string | null;

  fetchPersonalArchive: (force?: boolean) => Promise<void>;
  fetchGameOwnerStatus: () => Promise<boolean>;
  login: (name: string, overrideUserId?: string, avatar?: string, isCreator?: boolean) => Promise<void>;
  reconnectRoom: () => Promise<void>;
  loadWallet: () => Promise<void>;
  syncStateFromServer: (pullRemote?: boolean) => Promise<void>;
  setCreatorIdentity: (isCreator: boolean, creatorName?: string) => Promise<void>;
  verifyPublisher: () => Promise<boolean>;
  exitPublisherMode: () => void;
  createTable: (settings: TableSettings, liquidity: number) => Promise<string>;
  verifyTableCode: (tableId: string, tableCode: string) => Promise<boolean>;
  updateTableSettings: (tableId: string, settings: Partial<TableSettings>) => Promise<void>;
  depositLiquidity: (tableId: string, amount: number) => Promise<ActionOutcome>;
  pauseTable: (tableId: string) => Promise<void>;
  resumeTable: (tableId: string) => Promise<void>;
  withdrawLiquidity: (tableId: string, amount: number) => Promise<ActionOutcome>;
  joinTable: (
    tableId: string,
    seatIndex: number,
    currency?: 'Gcoin' | 'Bonus',
    buyInAmount?: number
  ) => Promise<ActionOutcome>;
  buyInTableChips: (tableId: string, amount: number) => Promise<ActionOutcome>;
  observeTable: (tableId: string) => void;
  recordVisit: (tableId: string) => Promise<void>;
  leaveTable: (tableId: string, seatIndex?: number | number[], isTimeout?: boolean) => Promise<ActionOutcome>;
  unlockTableBalance: (tableId: string) => Promise<ActionOutcome>;
  refillGameCoins: (tableId?: string) => Promise<ActionOutcome>;
  tipPlayer: (
    tableId: string,
    toPlayerId: string,
    seatIndex: number,
    amount: number
  ) => Promise<ActionOutcome>;
  placeBet: (tableId: string, seatIndex: number, amount: number, sideBets?: SideBets) => Promise<ActionOutcome>;
  placeBets: (tableId: string, seatIndices: number[], amount: number, sideBets?: SideBets) => Promise<ActionOutcome>;
  closeTable: (tableId: string) => Promise<void>;
  startGame: (tableId: string) => Promise<ActionOutcome>;
  fold: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  check: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  call: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  raise: (tableId: string, seatIndex: number, amount: number) => Promise<ActionOutcome>;
  allIn: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  hit: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  stand: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  doubleDown: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  split: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  buyInsurance: (tableId: string, seatIndex: number) => Promise<ActionOutcome>;
  dealerPlay: (tableId: string) => Promise<ActionOutcome>;
  resolveGame: (tableId: string) => Promise<void>;
  addGameRecord: (record: GameRecord) => void;
}

export function isPrivateTableLockedForUser(
  table: Table | null | undefined,
  currentUserId: string | null | undefined,
  unlockedTableIds: Record<string, boolean>
): boolean {
  if (!table) return false;
  const hasPin = Boolean(
    table.settings.hasTableCode ||
      (typeof table.settings.tableCode === 'string' &&
        table.settings.tableCode.trim().length > 0)
  );
  if (!hasPin) return false;
  if (currentUserId && table.houseId === currentUserId) return false;
  if (unlockedTableIds[table.id]) return false;
  if (currentUserId && table.seats.some((s) => s.userId === currentUserId)) return false;
  return true;
}

export function isPrivateSessionRegularTable(table: Table | null | undefined): boolean {
  if (!table) return false;
  return (
    table.houseId !== 'system' &&
    table.settings.mode === 'regular' &&
    Boolean(
      table.settings.hasTableCode ||
        (typeof table.settings.tableCode === 'string' &&
          table.settings.tableCode.trim().length > 0)
    )
  );
}
