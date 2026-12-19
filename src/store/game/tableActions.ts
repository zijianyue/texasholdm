import {
  isRandseedRoomConnected, readyRandseedRoom, sendRandseedRoomAction, sendRandseedRoomActionConfirmed,
} from '../../lib/randseedRuntime';
import { invalidateRandseedAgentObservation, recordHumanBlackjackAction } from '../../lib/randseedAgentBridge';
import type { ActionOutcome, GameStore } from './types';

type SetFn = (partial: Partial<GameStore> | ((state: GameStore) => Partial<GameStore>)) => void;
type GetFn = () => GameStore;

export function createTableActions(set: SetFn, get: GetFn) {
  const dispatchOnlineAction = async (actionData: Record<string, any>): Promise<boolean> =>
    isRandseedRoomConnected() ? sendRandseedRoomAction(actionData) : false;

  let pendingConfirmedCount = 0;
  const dispatchConfirmedOnlineAction = async (
    actionData: Record<string, any>
  ): Promise<ActionOutcome> => {
    pendingConfirmedCount += 1;
    if (pendingConfirmedCount === 1) set({ isActionPending: true });
    try {
      return await sendRandseedRoomActionConfirmed(actionData);
    } finally {
      pendingConfirmedCount = Math.max(0, pendingConfirmedCount - 1);
      if (pendingConfirmedCount === 0) set({ isActionPending: false });
    }
  };

  const inFlightTableStepPromises = new Map<string, Promise<ActionOutcome>>();
  const completedTableStepKeys = new Set<string>();

  const markTableStepCompleted = (stepKey: string, ttlMs = 4000) => {
    completedTableStepKeys.add(stepKey);
    setTimeout(() => completedTableStepKeys.delete(stepKey), ttlMs);
  };

  const dispatchTurnStepAction = (
    tableId: string,
    seatIndex: number,
    actionData: Record<string, any>
  ): Promise<ActionOutcome> => {
    const t = get().tables[tableId];
    const hand = t?.seats?.[seatIndex]?.hand;
    const turnStepKey = `turn:${tableId}:${t?.roundsPlayed ?? 0}:${seatIndex}:${t?.holdem?.street ?? ''}:${t?.holdem?.pot ?? 0}:${t?.holdem?.currentBet ?? 0}:${t?.holdem?.actedThisStreet?.length ?? 0}:${hand?.streetBet ?? 0}:${actionData.action ?? ''}`;

    if (completedTableStepKeys.has(turnStepKey)) return Promise.resolve({ ok: true });
    const existing = inFlightTableStepPromises.get(turnStepKey);
    if (existing) return existing;

    const promise = dispatchConfirmedOnlineAction(actionData)
      .then((res) => {
        if (res.ok) markTableStepCompleted(turnStepKey, 4500);
        return res;
      })
      .finally(() => inFlightTableStepPromises.delete(turnStepKey));
    inFlightTableStepPromises.set(turnStepKey, promise);
    return promise;
  };

  const runTurnAction = async (
    action: string,
    tableId: string,
    seatIndex: number,
    extra: Record<string, any> = {}
  ): Promise<ActionOutcome> => {
    const res = await dispatchTurnStepAction(tableId, seatIndex, { action, tableId, seatIndex, ...extra });
    if (res.ok) recordHumanBlackjackAction({ action, tableId, seatIndex, ...extra });
    return res;
  };

  return {
    setCreatorIdentity: async (isCreator: boolean, creatorName?: string) => {
      const current = get().currentUser;
      if (!current) return;
      if (isCreator) {
        const isOwner = await get().fetchGameOwnerStatus();
        if (!isOwner) return;
        const nextName = creatorName || current.name || 'Creator';
        await dispatchOnlineAction({
          action: 'sync_profile',
          name: nextName,
          ...(current.avatar ? { avatar: current.avatar } : {}),
        });
        set((state) => ({
          isGameOwner: true,
          currentUser: state.currentUser
            ? { ...state.currentUser, name: nextName, role: 'creator', isCreator: true }
            : null,
        }));
      } else {
        get().exitPublisherMode();
      }
    },

    verifyPublisher: async () => get().fetchGameOwnerStatus(),

    exitPublisherMode: () => {
      set((state) => ({
        isGameOwner: false,
        currentUser: state.currentUser
          ? { ...state.currentUser, role: 'player', isCreator: false }
          : null,
      }));
    },

    createTable: async (settings: GameStore['tables'][string]['settings'], liquidity: number) => {
      const user = get().currentUser;
      if (!user) {
        throw new Error('Player session is not ready yet. Please wait a moment and try again.');
      }

      const newTableId = `table_${Math.random().toString(36).slice(2, 11)}`;
      const safeAvatar =
        typeof user.avatar === 'string' && user.avatar.length > 0 && user.avatar.length <= 4096
          ? user.avatar
          : undefined;
      const safeLiquidity = Number.isFinite(Number(liquidity)) ? Math.max(0, Math.round(Number(liquidity))) : 0;

      const dispatchRes = await dispatchConfirmedOnlineAction({
        action: 'create_table',
        tableId: newTableId,
        settings: JSON.parse(JSON.stringify(settings)),
        liquidity: safeLiquidity,
        playerName: (user.name || 'Player').trim().slice(0, 120) || 'Player',
        ...(safeAvatar ? { playerAvatar: safeAvatar } : {}),
      });

      await get().syncStateFromServer();
      if (!dispatchRes.ok && !get().tables[newTableId]) {
        throw new Error(dispatchRes.error || 'Failed to create custom table.');
      }

      const waitStart = Date.now();
      while (Date.now() - waitStart < 6000) {
        if (get().tables[newTableId]) break;
        await get().syncStateFromServer();
        if (get().tables[newTableId]) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      if (!get().tables[newTableId]) {
        throw new Error('Custom table was not confirmed by the room server in time. Please try again.');
      }

      set((state) => ({ activeTableId: newTableId, unlockedTableIds: { ...state.unlockedTableIds, [newTableId]: true } }));
      return newTableId;
    },

    verifyTableCode: async (tableId: string, tableCode: string) => {
      const table = get().tables[tableId];
      if (!table || table.status === 'closed') return false;
      const submitted = tableCode.trim();
      if (!/^\d{4}$/.test(submitted)) return false;

      const res = await dispatchConfirmedOnlineAction({ action: 'verify_table_code', tableId, tableCode: submitted });
      if (!res.ok) return false;
      set((state) => ({ unlockedTableIds: { ...state.unlockedTableIds, [tableId]: true } }));
      return true;
    },

    updateTableSettings: async (tableId: string, settings: Partial<GameStore['tables'][string]['settings']>) => {
      const res = await dispatchConfirmedOnlineAction({
        action: 'update_table_settings',
        tableId,
        settings: JSON.parse(JSON.stringify(settings)),
      });
      if (!res.ok) throw new Error(res.error || 'Failed to update table settings.');
    },

    depositLiquidity: async (tableId: string, amount: number) =>
      dispatchConfirmedOnlineAction({
        action: 'deposit_liquidity',
        tableId,
        amount: Number.isFinite(Number(amount)) ? Math.max(0, Math.round(Number(amount))) : 0,
      }),

    pauseTable: async (tableId: string) => {
      await dispatchConfirmedOnlineAction({ action: 'pause_table', tableId });
    },
    resumeTable: async (tableId: string) => {
      await dispatchConfirmedOnlineAction({ action: 'resume_table', tableId });
    },
    withdrawLiquidity: async (tableId: string, amount: number): Promise<ActionOutcome> => {
      if (amount <= 0) {
        return { ok: false, code: 'INVALID_AMOUNT', error: 'Amount must be greater than 0.' };
      }
      return dispatchConfirmedOnlineAction({
        action: 'withdraw_liquidity',
        tableId,
        amount: Number.isFinite(Number(amount)) ? Math.max(0, Math.round(Number(amount))) : 0,
      });
    },

    joinTable: async (
      tableId: string,
      seatIndex: number,
      _currency: 'Gcoin' | 'Bonus' = 'Gcoin',
      buyInAmount?: number
    ): Promise<ActionOutcome> => {
      const user = get().currentUser;
      if (!user) {
        return {
          ok: false,
          code: 'NO_USER',
          error: 'Player session is not ready yet. Please wait a moment and try again.',
        };
      }

      const seatKey = `seat:${tableId}:${seatIndex}:join`;
      const existing = inFlightTableStepPromises.get(seatKey);
      if (existing) return existing;

      const safeName = (user.name || 'Player').trim().slice(0, 120) || 'Player';
      const safeAvatar =
        typeof user.avatar === 'string' && user.avatar.length > 0 && user.avatar.length <= 4096
          ? user.avatar
          : undefined;
      const safeBuyIn =
        typeof buyInAmount === 'number' && Number.isFinite(buyInAmount) && buyInAmount > 0
          ? Math.round(buyInAmount)
          : undefined;

      const promise = dispatchConfirmedOnlineAction({
        action: 'join_seat',
        tableId,
        seatIndex,
        playerName: safeName,
        ...(safeAvatar ? { playerAvatar: safeAvatar } : {}),
        ...(safeBuyIn !== undefined ? { buyInAmount: safeBuyIn } : {}),
      })
        .then((res) => {
          if (res.ok) {
            set({ activeTableId: tableId });
            recordHumanBlackjackAction({ action: 'join_seat', tableId, seatIndex, ...(safeBuyIn !== undefined ? { buyInAmount: safeBuyIn } : {}) });
          }
          return res;
        })
        .finally(() => inFlightTableStepPromises.delete(seatKey));

      inFlightTableStepPromises.set(seatKey, promise);
      return promise;
    },

    buyInTableChips: async (tableId: string, amount: number): Promise<ActionOutcome> => {
      const safeAmt = Math.round(Number(amount) || 0);
      if (safeAmt <= 0) return { ok: false, code: 'INVALID_AMOUNT', error: 'Buy-in amount must be greater than 0.' };
      const res = await dispatchConfirmedOnlineAction({ action: 'table_buy_in', tableId, amount: safeAmt });
      if (res.ok) recordHumanBlackjackAction({ action: 'table_buy_in', tableId, amount: safeAmt });
      return res;
    },

    observeTable: (tableId: string) => {
      if (!get().currentUser) return;
      set({ activeTableId: tableId });
      invalidateRandseedAgentObservation();
    },

    recordVisit: async (tableId: string) => {
      await dispatchOnlineAction({ action: 'record_visit', tableId });
    },

    leaveTable: async (
      tableId: string,
      seatIndex?: number | number[]
    ): Promise<ActionOutcome> => {
      if (!get().currentUser) {
        return { ok: false, code: 'NO_USER', error: 'Player session is not ready.' };
      }

      const seatTarget = Array.isArray(seatIndex)
        ? seatIndex.join(',')
        : seatIndex !== undefined
        ? String(seatIndex)
        : 'all';
      const leaveKey = `seat:${tableId}:${seatTarget}:leave`;
      const existing = inFlightTableStepPromises.get(leaveKey);
      if (existing) return existing;

      const promise = (async (): Promise<ActionOutcome> => {
        if (Array.isArray(seatIndex)) {
          const res = await dispatchConfirmedOnlineAction({ action: 'leave_seat', tableId, seatIndices: seatIndex });
          if (res.ok) recordHumanBlackjackAction({ action: 'leave_seat', tableId });
          return res;
        }
        if (seatIndex !== undefined) {
          const res = await dispatchConfirmedOnlineAction({ action: 'leave_seat', tableId, seatIndex });
          if (res.ok) recordHumanBlackjackAction({ action: 'leave_seat', tableId, seatIndex });
          return res;
        }
        const res = await dispatchConfirmedOnlineAction({ action: 'leave_seat', tableId });
        if (res.ok) {
          set({ activeTableId: null });
          recordHumanBlackjackAction({ action: 'leave_seat', tableId });
        }
        return res;
      })().finally(() => inFlightTableStepPromises.delete(leaveKey));

      inFlightTableStepPromises.set(leaveKey, promise);
      return promise;
    },

    unlockTableBalance: async (tableId: string) =>
      dispatchConfirmedOnlineAction({ action: 'unlock_table_balance', tableId }),

    refillGameCoins: async (tableId?: string): Promise<ActionOutcome> => {
      const targetTableId = tableId || get().activeTableId || Object.keys(get().tables)[0];
      const res = await dispatchConfirmedOnlineAction({
        action: 'claim_refill',
        ...(targetTableId ? { tableId: targetTableId } : {}),
      });
      if (!res.ok && res.code === 'DAILY_ALREADY_CLAIMED') {
        return {
          ...res,
          error: "Today's free 1,000 Coins have already been claimed. Come back tomorrow!",
        };
      }
      return res;
    },

    tipPlayer: async (
      tableId: string,
      toPlayerId: string,
      seatIndex: number,
      amount: number
    ): Promise<ActionOutcome> => {
      const res = await dispatchConfirmedOnlineAction({
        action: 'tip_player',
        tableId,
        toPlayerId,
        seatIndex,
        amount,
      });
      if (!res.ok && res.code === 'INSUFFICIENT_FUNDS') {
        return { ...res, error: 'Insufficient Coins to send this tip.' };
      }
      return res;
    },

    placeBet: async (
      tableId: string,
      seatIndex: number,
      amount: number,
      sideBets?: { pair: number; twentyOnePlusThree: number }
    ) => get().placeBets(tableId, [seatIndex], amount, sideBets),

    placeBets: async (
      tableId: string,
      seatIndices: number[],
      amount: number,
      sideBets?: { pair: number; twentyOnePlusThree: number }
    ): Promise<ActionOutcome> => {
      const t = get().tables[tableId];
      const sortedSeats = [...seatIndices].sort((a, b) => a - b).join(',');
      const dealStepKey = `deal:${tableId}:${t?.roundsPlayed ?? 0}:${t?.status ?? 'waiting'}:${sortedSeats}`;
      if (completedTableStepKeys.has(dealStepKey)) return { ok: true };
      const existing = inFlightTableStepPromises.get(dealStepKey);
      if (existing) return existing;

      const promise = dispatchConfirmedOnlineAction({
        action: 'place_bets',
        tableId,
        seatIndices,
        amount,
        sideBets: { pair: sideBets?.pair || 0, twentyOnePlusThree: sideBets?.twentyOnePlusThree || 0 },
        pairBet: sideBets?.pair || 0,
        plus3Bet: sideBets?.twentyOnePlusThree || 0,
      })
        .then((res) => {
          if (res.ok) {
            markTableStepCompleted(dealStepKey, 4000);
            recordHumanBlackjackAction({
              action: 'place_bet',
              tableId,
              seatIndex: seatIndices[0] ?? 0,
              amount,
              pairBet: sideBets?.pair || 0,
              plus3Bet: sideBets?.twentyOnePlusThree || 0,
            });
          }
          return res;
        })
        .finally(() => inFlightTableStepPromises.delete(dealStepKey));
      inFlightTableStepPromises.set(dealStepKey, promise);
      return promise;
    },

    startGame: async (tableId: string): Promise<ActionOutcome> => {
      const t = get().tables[tableId];
      const userId = get().currentUser?.id;
      const startKey = `start:${tableId}:${t?.roundsPlayed ?? 0}:${t?.status ?? 'waiting'}`;
      if (t?.status === 'playing' || completedTableStepKeys.has(startKey)) return { ok: true };
      const existing = inFlightTableStepPromises.get(startKey);
      if (existing) return existing;

      const mySeatIndices =
        t && userId
          ? t.seats.map((s, idx) => (s.userId === userId && !s.isSplitHand ? idx : -1)).filter((idx) => idx >= 0)
          : [];
      const promise = dispatchConfirmedOnlineAction({
        action: 'place_bets',
        tableId,
        seatIndices: mySeatIndices,
        amount: t?.settings?.minBet || 10,
        sideBets: { pair: 0, twentyOnePlusThree: 0 },
        pairBet: 0,
        plus3Bet: 0,
      })
        .then((res) => {
          if (res.ok) {
            markTableStepCompleted(startKey, 4000);
            recordHumanBlackjackAction({ action: 'place_bets', tableId });
          }
          return res;
        })
        .finally(() => inFlightTableStepPromises.delete(startKey));
      inFlightTableStepPromises.set(startKey, promise);
      return promise;
    },

    fold: (tableId: string, seatIndex: number) => runTurnAction('fold', tableId, seatIndex),
    check: (tableId: string, seatIndex: number) => runTurnAction('check', tableId, seatIndex),
    call: (tableId: string, seatIndex: number) => runTurnAction('call', tableId, seatIndex),
    raise: (tableId: string, seatIndex: number, amount: number) =>
      runTurnAction('raise', tableId, seatIndex, { amount: Math.round(amount) }),
    allIn: (tableId: string, seatIndex: number) => runTurnAction('all_in', tableId, seatIndex),
    hit: (tableId: string, seatIndex: number) => runTurnAction('hit', tableId, seatIndex),
    stand: (tableId: string, seatIndex: number) => runTurnAction('stand', tableId, seatIndex),
    doubleDown: (tableId: string, seatIndex: number) =>
      runTurnAction('double_down', tableId, seatIndex),
    split: (tableId: string, seatIndex: number) => runTurnAction('split', tableId, seatIndex),
    buyInsurance: (tableId: string, seatIndex: number) =>
      runTurnAction('buy_insurance', tableId, seatIndex),

    dealerPlay: async (tableId: string): Promise<ActionOutcome> => {
      if (tableId === 'table_1') readyRandseedRoom().catch(() => {});
      const res = await dispatchConfirmedOnlineAction({ action: 'ready_next', tableId });
      if (res.ok) recordHumanBlackjackAction({ action: 'ready_next', tableId });
      return res;
    },

    resolveGame: async (_tableId: string) => {},

    addGameRecord: (record: GameStore['gameRecords'][number]) => {
      set((state) => ({ gameRecords: [record, ...state.gameRecords] }));
    },

    closeTable: async (tableId: string) => {
      const res = await dispatchConfirmedOnlineAction({ action: 'close_table', tableId });
      if (res.ok) {
        set((state) => ({
          activeTableId: state.activeTableId === tableId ? null : state.activeTableId,
        }));
      }
    },
  };
}
