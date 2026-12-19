import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useGameStore, isPrivateSessionRegularTable } from '@/store/gameStore';
import {
  useUIStore, selectAutoDeal, selectShowRules, selectIsMuted, selectShakeSeats,
  selectIsTablePlayersOpen, selectConfirmAction, selectPersonaComboOffset,
} from '@/store/uiStore';
import { LogOut, Volume2, VolumeX, Menu, BookOpen, Users, Landmark, Loader2, TrendingUp } from 'lucide-react';
import { AnimatePresence } from 'motion/react';
import { cn } from '@/lib/utils';
import { soundManager } from '@/lib/sounds';
import { isRandseedPlatformHosted, setRandseedMuted } from '@/lib/randseedRuntime';
import { isSeatWaitingForNextRound } from '@/lib/turnCapabilities';
import { useTableLifecycle } from '@/hooks/useTableLifecycle';
import { HoldemTableFelt } from '@/components/blackjack/HoldemTableFelt';
import { TableBottomDock } from '@/components/blackjack/TableBottomDock';
import { CoinBalanceDropdown } from '@/components/blackjack/CoinBalanceDropdown';
import { useHoldemDealGate } from '@/components/blackjack/DelayedScore';
import { WinAnimation } from '@/components/blackjack/WinAnimation';
import { ConfirmModal } from '@/components/blackjack/ConfirmModal';
import { TablePlayersSidebar } from '@/components/blackjack/TablePlayersSidebar';
import { RankWidget } from '@/components/blackjack/RankWidget';
import { PrivateBuyInModal, PrivateHostBankrollModal } from '@/components/blackjack/PrivateTableFinanceModals';
import { RulesModal } from './RulesModal';

export function RegularTableView({
  onNavigate,
  onToggleSidebar,
}: {
  onNavigate: (view: 'lobby' | 'create' | 'table' | 'host_table' | 'manage_tables') => boolean | void;
  onToggleSidebar?: () => void;
  isSidebarOpen?: boolean;
}) {
  const {
    tables, activeTableId, currentUser, disconnectedPlayerIds, leaveTable, joinTable,
    buyInTableChips, depositLiquidity, withdrawLiquidity, closeTable, startGame,
    gameRecords: allGameRecords, refillGameCoins, lastDailyClaimDay,
    roomStatus, hasReceivedRoomSnapshot, isMatchTransitioning, isActionPending,
  } = useGameStore();

  const {
    setAutoDeal, setShowRules, setIsMuted, setShakeSeats,
    setIsTablePlayersOpen, setConfirmAction, setRecentWinAmount,
  } = useUIStore();
  const autoDeal = useUIStore(selectAutoDeal);
  const showRules = useUIStore(selectShowRules);
  const isMuted = useUIStore(selectIsMuted);
  const shakeSeats = useUIStore(selectShakeSeats);
  const isTablePlayersOpen = useUIStore(selectIsTablePlayersOpen);
  const confirmAction = useUIStore(selectConfirmAction);
  const personaComboOffset = useUIStore(selectPersonaComboOffset);

  const [buyInModalState, setBuyInModalState] = useState<{ mode: 'sit' | 'topup'; seatIndex?: number } | null>(null);
  const [showHostBankrollModal, setShowHostBankrollModal] = useState(false);
  const [showMyStats, setShowMyStats] = useState(false);
  const [pendingSeatIndex, setPendingSeatIndex] = useState<number | null>(null);
  const [isDealing, setIsDealing] = useState(false);

  const seatsContainerRef = useRef<HTMLDivElement>(null);
  const seatActionInFlightRef = useRef(false);
  const dealingRef = useRef(false);
  const table = tables[activeTableId || ''];

  const mySeats = useMemo(
    () =>
      table?.seats
        .map((s, i) => (s.userId === currentUser?.id && !s.isSplitHand ? i : -1))
        .filter((i) => i >= 0) || [],
    [table?.seats, currentUser?.id]
  );

  const gameRecords = useMemo(() => {
    if (!table) return [];
    return allGameRecords.filter((r) => r.tableId === table.id);
  }, [allGameRecords, table?.id]);

  useEffect(() => {
    soundManager.setMuted(isMuted);
  }, [isMuted]);

  const { isDealingAnim, dealingLabel } = useHoldemDealGate(table);

  const isPrivateSession = table ? isPrivateSessionRegularTable(table) : false;
  const myUserBal =
    table && currentUser
      ? isPrivateSession
        ? Math.floor(table.userBalances?.[currentUser.id]?.balance ?? 0)
        : Math.floor(table.userBalances?.[currentUser.id]?.balance ?? currentUser.balance)
      : 0;

  const isRoomInteractive =
    roomStatus === 'connected' &&
    hasReceivedRoomSnapshot &&
    !isMatchTransitioning &&
    !isActionPending;

  const handleStartGame = async () => {
    if (!table || !currentUser || !isRoomInteractive) return;
    if (dealingRef.current || seatActionInFlightRef.current) return;
    if (table.status !== 'waiting') return;

    soundManager.playClick();
    setRecentWinAmount(null);

    if (mySeats.length === 0) {
      setShakeSeats(true);
      setTimeout(() => setShakeSeats(false), 500);
      return;
    }
    if (!table.actionGuards?.placeBets) return;

    if (myUserBal < 1) {
      if (isPrivateSession) {
        setBuyInModalState({ mode: 'topup' });
      } else {
        const hosted = isRandseedPlatformHosted();
        const todayKey = new Date().toISOString().slice(0, 10);
        const canClaimDaily = !hosted && lastDailyClaimDay !== todayKey;
        if (canClaimDaily) {
          setConfirmAction({
            title: 'Daily Free +1,000 Coins',
            message: 'Your balance is 0. Claim your daily free 1,000 Coins to continue playing!',
            confirmText: 'Claim +1,000 Coins',
            onConfirm: async () => {
              await refillGameCoins(table.id);
            },
          });
        } else {
          setConfirmAction({
            title: 'Insufficient Coins',
            message: hosted
              ? 'You need Coins in your wallet to start a hand.'
              : "Your balance is 0 and today's free 1,000 Coins have already been claimed.",
            confirmText: 'OK',
            onConfirm: () => {},
          });
        }
      }
      return;
    }

    try {
      dealingRef.current = true;
      setIsDealing(true);
      const res = await startGame(table.id);
      if (res.ok) {
        lifecycle.setDealCountdown(null);
      } else if (res.code === 'INSUFFICIENT_FUNDS' && autoDeal) {
        setAutoDeal(false);
      }
    } finally {
      dealingRef.current = false;
      setIsDealing(false);
    }
  };

  const lifecycle = useTableLifecycle({
    table,
    currentUser,
    mySeats,
    isTournament: false,
    disconnectedPlayerIds,
    autoDeal,
    canAutoDealBalance: myUserBal >= 1,
    isDealing,
    hasBlockingModal: buyInModalState !== null,
    isRoomInteractive,
    isDealingAnim,
    onAutoDeal: () => {
      if (!dealingRef.current) void handleStartGame();
    },
    onDealTimeout: (tableId, seatIndices) => {
      if (dealingRef.current || seatActionInFlightRef.current) return;
      seatActionInFlightRef.current = true;
      soundManager.playClick(0);
      void leaveTable(tableId, seatIndices, true).finally(() => {
        seatActionInFlightRef.current = false;
      });
    },
  });

  if (!table || !currentUser) {
    return (
      <div className="w-full flex-1 flex items-center justify-center bg-[#060912]">
        <Loader2 className="w-8 h-8 animate-spin text-[#d8b36a]" />
      </div>
    );
  }

  const isHostOfThisTable = table.houseId === currentUser.id;
  const bigBlind = Math.max(2, table.holdem?.bigBlind || table.settings.minBet || 10);
  const smallBlind = Math.max(1, Math.floor(bigBlind / 2));

  const myWaitingSeatIndex =
    mySeats.find((idx) => isSeatWaitingForNextRound(table.status, table.seats[idx])) ?? null;

  const handleToggleMute = () => {
    const next = !isMuted;
    setIsMuted(next);
    soundManager.setMuted(next);
    setRandseedMuted(next).catch(() => {});
  };

  const handleSeatClick = async (seatIndex: number) => {
    if (!isRoomInteractive || seatActionInFlightRef.current || dealingRef.current || pendingSeatIndex !== null) return;
    const seat = table.seats[seatIndex];
    if (!seat) return;
    if (seat.userId !== null && seat.userId !== currentUser.id) return;
    if (seat.userId === null && !table.actionGuards?.joinSeatBySeat?.[String(seatIndex)]) return;

    const isMidHand = table.status !== 'waiting';
    const isMyActiveHandSeat =
      isMidHand && seat.userId === currentUser.id && Boolean(seat.hand);

    if (isMyActiveHandSeat) {
      setConfirmAction({
        title: 'Hand in Progress',
        message: "Please wait for the current Hold'em hand to finish before leaving your seat.",
        confirmText: 'OK',
        onConfirm: () => {},
      });
      return;
    }

    // For private PIN tables, prompt for buy-in when sitting with 0 table chips
    if (isPrivateSession && seat.userId === null && myUserBal <= 0) {
      soundManager.playClick(0);
      setBuyInModalState({ mode: 'sit', seatIndex });
      return;
    }

    // In Texas Hold'em, 1 seat per player per table
    if (seat.userId === null && mySeats.length > 0) {
      setConfirmAction({
        title: 'Already Seated',
        message:
          "In Texas Hold'em you can hold one seat at a time. Click your current seat to stand up before moving.",
        confirmText: 'OK',
        onConfirm: () => {},
      });
      return;
    }

    seatActionInFlightRef.current = true;
    setPendingSeatIndex(seatIndex);
    soundManager.playClick(0);

    try {
      const res =
        seat.userId === null
          ? await joinTable(table.id, seatIndex, 'Gcoin')
          : await leaveTable(table.id, seatIndex);
      if (res && !res.ok) {
        setConfirmAction({
          title: seat.userId === null ? 'Cannot Join Seat' : 'Cannot Stand Up',
          message: res.error || 'Unable to update seat right now.',
          confirmText: 'OK',
          onConfirm: () => {},
        });
      }
    } finally {
      seatActionInFlightRef.current = false;
      setPendingSeatIndex(null);
    }
  };

  return (
    <div className="w-full flex-1 min-h-0 flex flex-col bg-[#060912] text-slate-100 select-none overflow-hidden relative">
      {/* TOP TABLE BAR */}
      <header className="w-full h-14 sm:h-[60px] shrink-0 bg-[#0a1020]/95 backdrop-blur-md border-b border-[#d8b36a]/20 px-3 sm:px-4 flex items-center justify-between gap-2 z-40">
        <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => onNavigate('lobby')}
            className="w-10 h-10 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-slate-300 hover:text-white transition-colors shrink-0 cursor-pointer"
            title="Back to Lobby"
          >
            <LogOut className="w-4 h-4 scale-x-[-1]" />
          </button>

          {onToggleSidebar && (
            <button
              type="button"
              onClick={onToggleSidebar}
              className="w-10 h-10 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-slate-300 hover:text-[#f0d89e] transition-colors shrink-0 cursor-pointer"
              title="Switch Tables"
            >
              <Menu className="w-4 h-4" />
            </button>
          )}

          <div className="min-w-0 pl-0.5">
            <div className="flex items-center gap-2 min-w-0">
              <h1 className="text-sm sm:text-base font-bold text-[#f5e6c8] truncate">
                {table.name}
              </h1>
            </div>
            <div className="text-[11px] text-slate-400 font-mono tabular-nums truncate">
              NL Hold&apos;em · Blinds {smallBlind.toLocaleString()}/{bigBlind.toLocaleString()}
              {table.roundsPlayed > 0 ? ` · Hand #${table.roundsPlayed}` : ''}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <CoinBalanceDropdown
            id="balance-container"
            displayBalance={myUserBal}
            tableId={table.id}
            stackSubtitle={isPrivateSession ? 'Table Chips' : undefined}
            onPrivateTopUp={
              isPrivateSession ? () => setBuyInModalState({ mode: 'topup' }) : undefined
            }
          />

          {isPrivateSession && isHostOfThisTable && (
            <button
              type="button"
              onClick={() => setShowHostBankrollModal(true)}
              className="h-10 px-2.5 sm:px-3 rounded-xl bg-[#d8b36a]/15 hover:bg-[#d8b36a]/25 border border-[#d8b36a]/40 text-[#f0d89e] text-xs font-bold flex items-center gap-1.5 cursor-pointer shrink-0"
              title="Manage Host Bankroll"
            >
              <Landmark className="w-4 h-4 shrink-0" />
              <span className="hidden md:inline">Bankroll</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setIsTablePlayersOpen(!isTablePlayersOpen)}
            className={cn(
              'w-10 h-10 rounded-xl border flex items-center justify-center transition-colors cursor-pointer shrink-0',
              isTablePlayersOpen
                ? 'bg-[#d8b36a]/20 border-[#d8b36a]/65 text-[#f5df9d]'
                : 'bg-white/5 hover:bg-white/10 border-white/10 text-slate-300 hover:text-white'
            )}
            title="Play Board & Standings"
          >
            <Users className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setShowRules(true)}
            className="w-10 h-10 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-slate-300 hover:text-[#f0d89e] transition-colors cursor-pointer shrink-0"
            title="Hold'em Rules & Hand Rankings"
          >
            <BookOpen className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setShowMyStats((v) => !v)}
            className={cn(
              'flex w-10 h-10 rounded-xl border items-center justify-center transition-colors cursor-pointer shrink-0',
              showMyStats
                ? 'bg-[#d8b36a]/20 border-[#d8b36a]/65 text-[#f5df9d]'
                : 'bg-white/5 hover:bg-white/10 border-white/10 text-slate-300 hover:text-[#f0d89e]'
            )}
            title="My Poker Stats & Hand History"
          >
            <TrendingUp className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={handleToggleMute}
            className="w-10 h-10 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-slate-300 hover:text-white transition-colors cursor-pointer shrink-0"
            title={isMuted ? 'Unmute Audio' : 'Mute Audio'}
          >
            {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* LIVE WORKSPACE */}
      <div className="flex-1 min-h-0 w-full flex overflow-hidden relative">
        <TablePlayersSidebar
          docked
          isOpen={isTablePlayersOpen}
          onClose={() => setIsTablePlayersOpen(false)}
          table={table}
          gameRecords={gameRecords}
        />

        <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden relative">
          <HoldemTableFelt
            table={table}
            currentUser={currentUser}
            isPrivateSession={isPrivateSession}
            isTournament={false}
            effectiveBigBlind={bigBlind}
            actionCountdown={lifecycle.actionCountdown}
            dealCountdown={lifecycle.dealCountdown}
            shakeSeats={shakeSeats}
            pendingSeatIndex={pendingSeatIndex}
            onSeatClick={handleSeatClick}
            seatsContainerRef={seatsContainerRef}
          />

          <TableBottomDock
            table={table}
            mySeats={mySeats}
            isTournament={false}
            isMyTurn={lifecycle.isMyTurn}
            activeSeatIndex={lifecycle.activeSeatIndex}
            activeTurnSeat={lifecycle.activeTurnSeat}
            turnKey={lifecycle.turnKey}
            isDealing={isDealing}
            isDealingAnim={isDealingAnim}
            dealingLabel={dealingLabel}
            actionCountdown={lifecycle.actionCountdown}
            dealCountdown={lifecycle.dealCountdown}
            isShowdownDwellActive={lifecycle.isShowdownDwellActive}
            showdownDwell={lifecycle.showdownDwell}
            myWaitingSeatIndex={myWaitingSeatIndex}
            personaComboOffset={personaComboOffset}
            autoDeal={autoDeal}
            onAutoDealToggle={() => setAutoDeal(!autoDeal)}
            onDeal={() => void handleStartGame()}
            onSkipShowdownDwell={() => {
              lifecycle.setShowdownDwell(null);
              void handleStartGame();
            }}
            onStandUpWaiting={(seatIdx) => void handleSeatClick(seatIdx)}
          />
        </div>

        <RankWidget
          docked
          externalOpen={showMyStats}
          onExternalClose={() => setShowMyStats(false)}
          hideFloatingTrigger
        />
      </div>

      <WinAnimation />

      <AnimatePresence>
        {showRules && (
          <RulesModal
            onClose={() => setShowRules(false)}
            winningRule={table.settings.winningRule}
            settings={table.settings}
          />
        )}
      </AnimatePresence>

      {buyInModalState && isPrivateSession && (
        <PrivateBuyInModal
          table={table}
          walletBalance={currentUser.balance}
          currentTableChips={myUserBal}
          mode={buyInModalState.mode}
          onConfirm={async (amount) => {
            const res = await buyInTableChips(table.id, amount);
            if (
              res.ok &&
              buyInModalState.mode === 'sit' &&
              buyInModalState.seatIndex !== undefined
            ) {
              await joinTable(table.id, buyInModalState.seatIndex, 'Gcoin');
            }
            return res;
          }}
          onClose={() => setBuyInModalState(null)}
        />
      )}

      {showHostBankrollModal && isPrivateSession && isHostOfThisTable && (
        <PrivateHostBankrollModal
          table={table}
          walletBalance={currentUser.balance}
          isMidHand={table.status === 'playing'}
          onDeposit={(amount) => depositLiquidity(table.id, amount)}
          onWithdraw={(amount) => withdrawLiquidity(table.id, amount)}
          onCloseTable={async () => {
            await closeTable(table.id);
            onNavigate('lobby');
          }}
          onClose={() => setShowHostBankrollModal(false)}
        />
      )}

      {confirmAction && (
        <ConfirmModal action={confirmAction} onClose={() => setConfirmAction(null)} />
      )}
    </div>
  );
}
