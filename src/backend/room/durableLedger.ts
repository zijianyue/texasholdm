import { createHash } from "node:crypto";
import {
  PlatformClient,
  PlatformDataError,
  SdkProtocolError,
  type GameDataPutMutation,
  type GameDataRecord,
  type GameDataSchema,
  type GameDataWriteRequest,
  type GameServer,
  type JsonValue,
  type TickContext,
  type TickResult,
} from "@randseed/server-sdk";
import { validateGuardedActionPrecondition } from "./actionGuard";
import { initializeRoyalBlackjackRoom } from "./roomInit";
import { recordRoomActionOutcome, royalBlackjackGameServer } from "./roomServer";
import {
  DEFAULT_GAME_COINS,
  computeRoomJoinable,
  deterministicTimestampMs,
  isPrivateBankrollRegularTable,
  resolveTableTarget,
  sanitizeDailyClaimDay,
  type BlackjackHostCommand,
  type BlackjackPlayerInput,
  type RoyalBlackjackRoomState,
  type TableExecutionTarget,
  type WalletAccount,
  type WalletStanding,
} from "./types";
import { buildCachedRoomPlayerViews, syncPlayerRegularBalanceAcrossTables, walletBlockReason } from "./walletAndPrivate";

const STANDINGS = "playerStandings";
const COMMITS = "walletCommits";
const MAX_WALLETS_IN_BATCH = 24; // The 25th mutation records the atomic wallet commit in Game Data.
const processStartedAt = Math.round(performance.timeOrigin);

const standingsSchema: GameDataSchema = {
  version: 3,
  fields: {
    season: "number",
    netProfit: "number",
    handsPlayed: "number",
    handsWon: "number",
    blackjacks: "number",
    walletCoins: "number",
    lastDailyClaimDay: "string",
    updatedAtMs: "number",
    reservedByMatch: "string",
  },
  indexes: ["netProfit", "handsWon", "updatedAtMs"],
  compoundIndexes: [["season", "netProfit"]],
};

const commitsSchema: GameDataSchema = {
  version: 1,
  fields: { operationId: "string" },
};

type Data = Pick<PlatformClient["data"], "registerSchema" | "get" | "mutate">;
type Step = TickContext<BlackjackPlayerInput, BlackjackHostCommand>;
type PlayerInput = Step["inputs"][number];
type WalletLoadInput = PlayerInput & { actionId: string };
type State = RoyalBlackjackRoomState;
type Transition = { state: State; playerViews?: Record<string, unknown> };
type WalletMutation = GameDataPutMutation<WalletStanding>;
type Commit = { operationId: string };
type CommitRecord = GameDataRecord<Commit> | null;

class WalletFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function isPlayer(id: string): boolean {
  return Boolean(id && id !== "system" && !id.startsWith("bot_"));
}

function digest(value: unknown): string {
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const fields = item as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]]));
  });
  return createHash("sha256").update(json).digest("hex");
}

function defaultStanding(): WalletStanding {
  return {
    season: 1,
    walletCoins: DEFAULT_GAME_COINS,
    netProfit: 0,
    handsPlayed: 0,
    handsWon: 0,
    blackjacks: 0,
    updatedAtMs: 0,
  };
}

function checkpoint(state: State) {
  if (!state.walletLedger) throw new WalletFailure("WALLET_CHECKPOINT_REQUIRED");
  return state.walletLedger;
}

function reservations(target: TableExecutionTarget): Set<string> {
  const ids = new Set<string>();
  if ("houseId" in target) {
    if (target.status === "closed") return ids;
    if ((target.stakedFromWallet ?? 0) > 0 || (isPrivateBankrollRegularTable(target) && target.liquidity > 0)) {
      ids.add(target.houseId);
    }
    if (isPrivateBankrollRegularTable(target)) {
      for (const [id, balance] of Object.entries(target.balances)) {
        if (balance > 0) ids.add(id);
      }
    }
    if (target.mode === "tournament" && target.prizePoolCoins > 0) ids.add(target.houseId);
  }
  if (target.mode === "tournament" && target.prizePoolCoins > 0) {
    for (const id of target.tournamentParticipants ?? Object.keys(target.balances)) ids.add(id);
  }
  if (target.phase !== "settled") {
    for (const seat of target.seats) {
      if (seat.playerId && seat.hand && (seat.hand.bet > 0 || seat.hand.cards.length > 0)) {
        ids.add(seat.playerId);
      }
    }
  }
  return new Set([...ids].filter(isPlayer));
}

function roomReservations(state: State): Set<string> {
  const ids = reservations(state);
  for (const table of Object.values(state.customTables ?? {})) {
    for (const id of reservations(table)) ids.add(id);
  }
  return ids;
}

function freshHandStats(previous: State, next: State) {
  const seenRounds = new Set(previous.matchSettledRounds?.map((round) => round.roundId));
  const changes = new Map<string, { handsPlayed: number; handsWon: number; blackjacks: number }>();
  for (const round of next.matchSettledRounds ?? []) {
    if (seenRounds.has(round.roundId)) continue;
    for (const player of round.settlementUnit?.participants ?? []) {
      const change = changes.get(player.playerId) ?? { handsPlayed: 0, handsWon: 0, blackjacks: 0 };
      change.handsPlayed += player.metrics.hands_played ?? 0;
      change.handsWon += player.metrics.hands_won ?? 0;
      change.blackjacks += player.metrics.blackjack_count ?? 0;
      changes.set(player.playerId, change);
    }
  }
  return changes;
}

function applyAccount(state: State, id: string, account: WalletAccount) {
  const accounts = checkpoint(state).accounts;
  if (account.standing === null && !Object.hasOwn(accounts, id)) {
    state.totalTokensIssued = (state.totalTokensIssued ?? 0) + DEFAULT_GAME_COINS;
  }
  accounts[id] = account;
  const foreignReservation = account.standing?.reservedByMatch && account.standing.reservedByMatch !== state.matchId;
  syncPlayerRegularBalanceAcrossTables(state, id, foreignReservation ? 0 : account.standing?.walletCoins ?? DEFAULT_GAME_COINS);
  (state.durableWalletLoadedByPlayer ??= {})[id] = account.standing !== null;
  const claims = state.lastDailyClaimDayByPlayer ??= {};
  const lastDay = sanitizeDailyClaimDay(account.standing?.lastDailyClaimDay);
  if (lastDay) claims[id] = lastDay;
  else delete claims[id];
}

function planMutations(previous: State, next: State): WalletMutation[] {
  const reserved = roomReservations(next);
  const stats = freshHandStats(previous, next);
  const accounts = checkpoint(previous).accounts;
  const ids = new Set([...Object.keys(next.walletCoins), ...reserved, ...stats.keys()]);
  const mutations: WalletMutation[] = [];

  for (const id of [...ids].filter(isPlayer).sort()) {
    const account = Object.hasOwn(accounts, id) ? accounts[id] : undefined;
    if (!account) throw new WalletFailure("WALLET_CHECKPOINT_REQUIRED");
    const standing = account.standing ?? defaultStanding();
    const neededReservation = reserved.has(id) ? next.matchId : "";
    const roundStats = stats.get(id);
    const walletCoins = next.walletCoins[id];
    const lastDailyClaimDay = next.lastDailyClaimDayByPlayer?.[id] ?? "";
    const walletChanged = walletCoins !== previous.walletCoins[id] ||
      lastDailyClaimDay !== (previous.lastDailyClaimDayByPlayer?.[id] ?? "");
    const heldHere = standing.reservedByMatch === next.matchId;
    if (!walletChanged && !roundStats && Boolean(neededReservation) === heldHere) continue;
    if (standing.reservedByMatch && !heldHere) throw new WalletFailure("WALLET_IN_USE");
    if (!Number.isFinite(walletCoins) || walletCoins < 0 || walletCoins > Number.MAX_SAFE_INTEGER) {
      throw new WalletFailure("WALLET_INVALID_BALANCE");
    }

    mutations.push({
      op: "put",
      collection: STANDINGS,
      id,
      expectedRevision: account.revision,
      value: {
        ...standing,
        walletCoins,
        netProfit: Math.round(walletCoins - DEFAULT_GAME_COINS) || 0,
        handsPlayed: standing.handsPlayed + (roundStats?.handsPlayed ?? 0),
        handsWon: standing.handsWon + (roundStats?.handsWon ?? 0),
        blackjacks: standing.blackjacks + (roundStats?.blackjacks ?? 0),
        updatedAtMs: Math.max(standing.updatedAtMs, deterministicTimestampMs(next)),
        lastDailyClaimDay,
        reservedByMatch: neededReservation,
      },
    });
  }

  if (mutations.length > MAX_WALLETS_IN_BATCH || reserved.size > MAX_WALLETS_IN_BATCH) {
    throw new WalletFailure("WALLET_BATCH_TOO_LARGE");
  }
  return mutations;
}

function rejectTick(previous: State, step: Step, code: string, players?: readonly string[]): TickResult<State> {
  const state = structuredClone(previous);
  state.elapsedSeconds = step.elapsedSeconds;
  state.viewRev = (state.viewRev ?? 0) + 1;
  if (players) state.players = [...players];
  const actionResults = step.inputs.flatMap(({ playerId, actionId }) =>
    actionId ? [recordRoomActionOutcome(state, playerId, actionId, { status: "rejected", code })] : []);
  return {
    state,
    actionResults,
    persist: true,
    joinable: computeRoomJoinable(state, players),
    playerViews: buildCachedRoomPlayerViews(state, players, true) as TickResult<State>["playerViews"],
  };
}

function projectTransition<T extends Transition>(result: T, players?: readonly string[]): T {
  return { ...result, playerViews: buildCachedRoomPlayerViews(result.state, players, true) };
}

function verifyClosure(next: State) {
  if (next.forceClose && roomReservations(next).size > 0) {
    throw new WalletFailure("WALLET_SETTLEMENT_REQUIRED");
  }
  for (const table of Object.values(next.customTables ?? {})) {
    if (table.status === "closed" && reservations({ ...table, status: "waiting" }).size > 0) {
      throw new WalletFailure("WALLET_SETTLEMENT_REQUIRED");
    }
  }
}

function walletCode(error: unknown): string {
  if (error instanceof WalletFailure || error instanceof PlatformDataError) return error.code;
  return "WALLET_DATA_UNAVAILABLE";
}

async function walletCallback<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SdkProtocolError) throw error;
    const code = walletCode(error);
    console.warn("[Royal Hold'em wallet]", code);
    const retryable = error instanceof PlatformDataError ? error.retryable : code === "WALLET_DATA_UNAVAILABLE";
    throw new SdkProtocolError(retryable ? "INTERNAL_ERROR" : "CALLBACK_FAILED", code);
  }
}

const platform = new PlatformClient({
  fetch: (input, init) => globalThis.fetch(input, { ...init, signal: AbortSignal.timeout(900) }),
});

export function createHostedRoomServer(
  data: Data = platform.data,
): GameServer<State, BlackjackPlayerInput, BlackjackHostCommand> {
  let schemas: Promise<unknown> | undefined;
  function registerSchemas() {
    return schemas ??= Promise.all([
      data.registerSchema(STANDINGS, standingsSchema),
      data.registerSchema(COMMITS, commitsSchema),
    ]).catch((error) => {
      schemas = undefined;
      throw error;
    });
  }

  async function readWallet(id: string, minimumRevision = 0): Promise<WalletAccount> {
    const record = await data.get<WalletStanding>(STANDINGS, id);
    if (record === null) {
      if (minimumRevision > 0) throw new WalletFailure("WALLET_CHECKPOINT_MISMATCH");
      return { revision: 0, standing: null };
    }
    if (record?.deleted === true) throw new WalletFailure("WALLET_RETIRED");
    const standing = record?.value;
    if (!standing || record.id !== id || record.deleted !== false ||
        !Number.isSafeInteger(record.revision) || record.revision < 1 ||
        !Number.isFinite(standing.walletCoins) || standing.walletCoins < 0 ||
        standing.walletCoins > Number.MAX_SAFE_INTEGER ||
        !Number.isFinite(standing.updatedAtMs) || !Number.isFinite(standing.season) ||
        ![standing.netProfit, standing.handsPlayed, standing.handsWon, standing.blackjacks].every(Number.isSafeInteger) ||
        (standing.reservedByMatch !== undefined && typeof standing.reservedByMatch !== "string")) {
      throw new WalletFailure("WALLET_INVALID_RECORD");
    }
    if (record.revision < minimumRevision) throw new WalletFailure("WALLET_CHECKPOINT_MISMATCH");
    return { revision: record.revision, standing };
  }

  async function readCommit(id: string): Promise<CommitRecord> {
    const record = await data.get<Commit>(COMMITS, id);
    if (record !== null && (record?.id !== id || record.deleted !== false ||
        !Number.isSafeInteger(record.revision) || record.revision < 1 ||
        typeof record.value?.operationId !== "string")) {
      throw new WalletFailure("WALLET_INVALID_COMMIT");
    }
    return record;
  }

  function matchesCommit(record: CommitRecord, revision: number, operationId: string) {
    return record?.revision === revision + 1 && record.value?.operationId === operationId;
  }

  async function confirmCommit(request: GameDataWriteRequest<WalletStanding | Commit>, marker: GameDataPutMutation<Commit>) {
    const { id, expectedRevision, value: { operationId } } = marker;
    const readback = await readCommit(id);
    if (matchesCommit(readback, expectedRevision, operationId)) return;
    if ((readback?.revision ?? 0) !== expectedRevision) {
      throw new WalletFailure("WALLET_CHECKPOINT_MISMATCH");
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const receipt = await data.mutate(request);
        if (receipt?.idempotencyKey === request.idempotencyKey &&
            Array.isArray(receipt.items) && receipt.items.length === request.mutations.length &&
            request.mutations.every((mutation) => receipt.items.some((item) =>
              item?.id === mutation.id && item.collection === mutation.collection &&
              item.deleted === false && item.revision === mutation.expectedRevision + 1))) return;
        throw new WalletFailure("WALLET_INVALID_RECEIPT");
      } catch (error) {
        if (error instanceof PlatformDataError && error.code === "GAME_DATA_DISABLED") throw error;
        const confirmed = await readCommit(id);
        if (matchesCommit(confirmed, expectedRevision, operationId)) return;
        if ((confirmed?.revision ?? 0) !== expectedRevision) {
          throw new WalletFailure("WALLET_CHECKPOINT_MISMATCH");
        }
        if (attempt === 1 || (error instanceof PlatformDataError &&
            !error.retryable && !["GAME_DATA_INVALID_RESPONSE", "GAME_DATA_HTTP_ERROR"].includes(error.code))) {
          throw error;
        }
        // Repeat the exact request after an uncertain response in this callback.
      }
    }
  }

  async function commitTransition(previous: State, next: State, identity: unknown, mutations: WalletMutation[]) {
    if (mutations.length === 0) return;
    await registerSchemas();
    const revision = checkpoint(previous).revision;
    const operationId = digest([previous.matchId, revision, previous.viewRev, identity, mutations]);
    const marker: GameDataPutMutation<Commit> = {
      op: "put",
      collection: COMMITS,
      id: digest(previous.matchId),
      expectedRevision: revision,
      value: { operationId },
    };
    await confirmCommit({ idempotencyKey: operationId, mutations: [...mutations, marker] }, marker);
    for (const mutation of mutations) {
      checkpoint(next).accounts[mutation.id] = {
        revision: mutation.expectedRevision + 1,
        standing: mutation.value,
      };
      (next.durableWalletLoadedByPlayer ??= {})[mutation.id] = true;
    }
    checkpoint(next).revision = revision + 1;
  }

  async function completeWalletLoads(
    result: TickResult<State>,
    previous: State,
    requests: readonly WalletLoadInput[],
    players?: readonly string[],
  ): Promise<TickResult<State>> {
    if (!requests.length) return result;
    const idle = result.state.viewRev === previous.viewRev;
    const state = idle ? structuredClone(result.state) : result.state;
    if (idle) state.viewRev = (state.viewRev ?? 0) + 1;
    const ledger = checkpoint(state);
    const roster = players ?? previous.players;
    type Readback = { processStartedAt: number; matchMarker: string; revision: number; coins: number };
    type Load = { account?: WalletAccount; code?: string; readback?: Readback };
    const reads = new Map<string, Promise<Load>>();
    let readyToRead: Promise<void> | undefined;

    async function load(id: string): Promise<Load> {
      try {
        await (readyToRead ??= (async () => {
          await registerSchemas();
          if (ledger.revision === 0 && await readCommit(digest(state.matchId))) {
            throw new WalletFailure("WALLET_CHECKPOINT_REQUIRED");
          }
        })());
        const account = await readWallet(id, ledger.accounts[id]?.revision);
        if (account.standing?.reservedByMatch === state.matchId) {
          throw new WalletFailure("WALLET_CHECKPOINT_REQUIRED");
        }
        return { account };
      } catch (error) {
        const code = walletCode(error);
        console.warn("[Royal Hold'em wallet load]", code);
        return { code };
      }
    }

    async function resolve(input: WalletLoadInput): Promise<Load> {
      const { playerId, actionId, data } = input;
      if (state.recentClientActionOutcomes?.[playerId]?.some((item) => item.reqId === actionId)) return {};
      if (!isPlayer(playerId) || !roster.includes(playerId)) return { code: "PLAYER_NOT_IN_ROOM" };
      const guard = validateGuardedActionPrecondition(previous, playerId, data);
      if (guard.ok === false) return { code: guard.code };
      if (data.action === "load_wallet" && data.verifyStored === true) {
        try {
          await registerSchemas();
          const record = await readWallet(playerId);
          if (!record.standing) return { code: "WALLET_RECORD_MISSING" };
          return { readback: {
            processStartedAt,
            matchMarker: digest(state.matchId).slice(0, 12),
            revision: record.revision,
            coins: record.standing.walletCoins,
          } };
        } catch (error) {
          return { code: walletCode(error) };
        }
      }
      if (!walletBlockReason(state, playerId)) return {};
      let read = reads.get(playerId);
      if (!read) {
        read = load(playerId);
        reads.set(playerId, read);
      }
      return read;
    }

    const loads = await Promise.all(requests.map(resolve));
    const actionResults = [...(result.actionResults ?? [])];
    const readbacks = new Map<string, Readback>();
    for (const [index, { playerId, actionId }] of requests.entries()) {
      const { account, code, readback } = loads[index];
      if (account) applyAccount(state, playerId, account);
      if (readback) readbacks.set(playerId, readback);
      actionResults.push(recordRoomActionOutcome(state, playerId, actionId,
        code ? { status: "rejected", code } : { status: "applied" }));
    }
    const next = projectTransition({ ...result, state, actionResults }, players);
    if (!readbacks.size) return next;

    // Sandbox validation reads the current record without writing the wallet or checkpointing diagnostics.
    const playerViews = { ...next.playerViews };
    for (const [playerId, readback] of readbacks) {
      const view = playerViews[playerId];
      if (!view || typeof view !== "object" || Array.isArray(view)) continue;
      const self = view.self as { privateState?: Record<string, JsonValue> } | undefined;
      if (!self?.privateState) continue;
      playerViews[playerId] = {
        ...view,
        self: { ...self, privateState: { ...self.privateState, sandboxWalletReadback: readback } },
      };
    }
    return { ...next, playerViews };
  }

  return {
    ...royalBlackjackGameServer,
    durability: "strict",

    init: (config) => initializeRoyalBlackjackRoom(config, { hostedWallets: true }),

    onCommand: (cmd, previous, players) => walletCallback(async () => {
      if (cmd.type === "close_table" || cmd.data?.action === "close_table") {
        const target = resolveTableTarget(previous, cmd.data?.tableId);
        const active = target && target !== previous ? reservations(target) : roomReservations(previous);
        if (active.size) throw new WalletFailure("WALLET_SETTLEMENT_REQUIRED");
      }
      // The stream calls lifecycle handlers before tick in the same Room transition.
      // Keep wallet mutations in tick so there is just one Game Data commit to reconcile.
      const state = structuredClone(previous);
      if (players) state.players = [...players];
      (checkpoint(state).commands ??= []).push(cmd);
      return projectTransition({ state, joinable: computeRoomJoinable(state, players) }, players);
    }),

    tick: (step, previous, players) => walletCallback(async () => {
      const ledger = checkpoint(previous);
      const inputs: PlayerInput[] = [];
      const walletLoads: WalletLoadInput[] = [];
      for (const input of step.inputs) {
        if (input.data?.action !== "load_wallet") inputs.push(input);
        else if (input.actionId) walletLoads.push({ ...input, actionId: input.actionId });
      }
      const commands = [...(ledger.commands ?? []), ...(step.commands ?? [])];
      const result = await royalBlackjackGameServer.tick({ ...step, inputs, commands }, previous, players);
      if (result.state.viewRev === previous.viewRev) {
        return completeWalletLoads(result, previous, walletLoads, players);
      }
      result.state.walletLedger = { revision: ledger.revision, accounts: { ...ledger.accounts } };
      verifyClosure(result.state);
      let mutations: WalletMutation[];
      try {
        mutations = planMutations(previous, result.state);
      } catch (error) {
        const code = walletCode(error);
        if (step.inputs.length && ["WALLET_BATCH_TOO_LARGE", "WALLET_IN_USE"].includes(code)) {
          return rejectTick(previous, step, code, players);
        }
        throw error;
      }

      try {
        await commitTransition(previous, result.state, ["tick", step.tick, step.inputs, commands], mutations);
      } catch (error) {
        if (!(error instanceof PlatformDataError) || error.code !== "DATA_REVISION_CONFLICT") throw error;
        const refreshed = structuredClone(previous);
        let refreshedWallets = 0;
        for (const mutation of mutations) {
          const { id, expectedRevision } = mutation;
          const account = await readWallet(id, expectedRevision);
          if (account.revision === expectedRevision) continue;
          if (checkpoint(previous).accounts[id]?.standing?.reservedByMatch === previous.matchId ||
              account.standing?.reservedByMatch === previous.matchId) {
            throw new WalletFailure("WALLET_CHECKPOINT_MISMATCH");
          }
          applyAccount(refreshed, id, account);
          refreshedWallets += 1;
        }
        if (!refreshedWallets) throw error;
        return rejectTick(refreshed, step, "WALLET_CHANGED", players);
      }

      // Reads affect the next checkpoint, so replay always plans this tick's
      // financial mutations from the same starting accounts.
      if (walletLoads.length) return completeWalletLoads(result, previous, walletLoads, players);
      return mutations.length ? projectTransition(result, players) : result;
    }),
  };
}
