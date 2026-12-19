import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useGameStore } from '@/store/gameStore';
import {
  useUIStore, selectShowTournamentHistory, selectShowRules, selectIsMuted,
  selectShakeSeats, selectIsTablePlayersOpen, selectConfirmAction, selectPersonaComboOffset,
} from '@/store/uiStore';
import {
  LogOut, Volume2, VolumeX, Menu, BookOpen, TrendingUp, Users, Trophy, Loader2, Award,
} from 'lucide-react';
import { AnimatePresence } from 'motion/react';
import { cn } from '@/lib/utils';
import { soundManager } from '@/lib/sounds';
import { isRandseedPlatformHosted, setRandseedMuted } from '@/lib/randseedRuntime';
import { useTableLifecycle } from '@/hooks/useTableLifecycle';
import { HoldemTableFelt } from '@/components/blackjack/HoldemTableFelt';
import { TableBottomDock } from '@/components/blackjack/TableBottomDock';
import { TournamentChampionsModal } from '@/components/blackjack/TournamentChampionsModal';
import { CoinBalanceDropdown } from '@/components/blackjack/CoinBalanceDropdown';
import { useHoldemDealGate } from '@/components/blackjack/DelayedScore';
import { WinAnimation } from '@/components/blackjack/WinAnimation';
import { ConfirmModal } from '@/components/blackjack/ConfirmModal';
import { TablePlayersSidebar } from '@/components/blackjack/TablePlayersSidebar';
import { RankWidget } from '@/components/blackjack/RankWidget';
import { RulesModal } from './RulesModal';

export function TournamentTableView({
  onNavigate,
  onToggleSidebar,
}: {
  onNavigate: (
    view: 'lobby' | 'create' | 'table' | 'host_table' | 'manage_tables'
  ) => boolean | void;
  onToggleSidebar?: () => void;
  isSidebarOpen?: boolean;
}) {
  const {
    tables, activeTableId, currentUser, joinTable, leaveTable, startGame,
    gameRecords: allGameRecords, refillGameCoins, lastDailyClaimDay,
    roomStatus, hasReceivedRoomSnapshot, isMatchTransitioning, isActionPending,
  } = useGameStore();

  const uiStore = useUIStore();
  const showTournamentHistory = useUIStore(selectShowTournamentHistory);
  const setShowTournamentHistory = uiStore.setShowTournamentHistory;
  const showRules = useUIStore(selectShowRules);
  const setShowRules = uiStore.setShowRules;
  const isMuted = useUIStore(selectIsMuted);
  const setIsMuted = uiStore.setIsMuted;
  const shakeSeats = useUIStore(selectShakeSeats);
  const setShakeSeats = uiStore.setShakeSeats;
  const isTablePlayersOpen = useUIStore(selectIsTablePlayersOpen);
  const setIsTablePlayersOpen = uiStore.setIsTablePlayersOpen;
  const confirmAction = useUIStore(selectConfirmAction);
  const setConfirmAction = uiStore.setConfirmAction;
  const setRecentWinAmount = uiStore.setRecentWinAmount;
  const personaComboOffset = useUIStore(selectPersonaComboOffset);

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

  useEffect(() => {
    soundManager.setMuted(isMuted);
  }, [isMuted]);

  const { isDealingAnim, dealingLabel } = useHoldemDealGate(table);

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

    try {
      dealingRef.current = true;
      setIsDealing(true);
      const res = await startGame(table.id);
      if (res.ok) {
        lifecycle.setDealCountdown(null);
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
    isTournament: true,
    isDealing,
    isRoomInteractive,
    isDealingAnim,
    onAutoDeal: () => {},
    onDealTimeout: (tableId, seatIndices) => {
      if (dealingRef.current || seatActionInFlightRef.current) return;
      if ((table?.roundsPlayed || 0) === 0) {
        seatActionInFlightRef.current = true;
        soundManager.playClick(0);
        void leaveTable(tableId, seatIndices, true).finally(() => {
          seatActionInFlightRef.current = false;
        });
      } else {
        void startGame(tableId);
      }
    },
  });

  if (!table || !currentUser) {
    return (
      <div className="w-full flex-1 flex items-center justify-center bg-[#060912]">
        <Loader2 className="w-8 h-8 animate-spin text-[#d8b36a]" />
      </div>
    );
  }

  const trn = table.settings.tournament;
  const bigBlind = Math.max(
    2,
    table.holdem?.bigBlind || trn?.minBetChips || table.settings.minBet || 50
  );
  const smallBlind = Math.max(1, Math.floor(bigBlind / 2));
  const seatedHumans = table.seats.filter(
    (s) => s.userId !== null && !s.userId.startsWith('bot_')
  ).length;
  const prizePool = Math.round(
    (trn?.ticketPrice || 0) *
      Math.max(seatedHumans, trn?.minSeats || 2) *
      (1 - ((trn?.hostFeePct || 3) + (trn?.platformFeePct || 2)) / 100)
  );
  const myUserBal = Math.floor(table.userBalances?.[currentUser.id]?.balance ?? 0);

  const handleToggleMute = () => {
    const next = !isMuted;
    setIsMuted(next);
    soundManager.setMuted(next);
    setRandseedMuted(next).catch(() => {});
  };

  const handleSeatClick = async (seatIndex: number) => {
    if (!isRoomInteractive || seatActionInFlightRef.current || dealingRef.current || pendingSeatIndex !== null) return;
    if (table.status !== 'waiting') {
      setConfirmAction({
        title: 'Hand in Progress',
        message: 'A tournament hand is currently underway. Please wait for it to finish.',
        confirmText: 'OK',
        onConfirm: () => {},
      });
      return;
    }

    if (mySeats.length > 0) return;

    const seat = table.seats[seatIndex];
    if (!seat || seat.userId !== null) return;
    if (!table.actionGuards?.joinSeatBySeat?.[String(seatIndex)]) return;

    soundManager.playClick(0);

    if (myUserBal > 0) {
      seatActionInFlightRef.current = true;
      setPendingSeatIndex(seatIndex);
      try {
        const res = await joinTable(table.id, seatIndex);
        if (res && !res.ok) {
          setConfirmAction({
            title: 'Cannot Join Seat',
            message: res.error || 'Unable to join tournament seat.',
            confirmText: 'OK',
            onConfirm: () => {},
          });
        }
      } finally {
        seatActionInFlightRef.current = false;
        setPendingSeatIndex(null);
      }
      return;
    }

    const ticketPriceCoins = trn?.ticketPrice || 100;
    const lockedAllowance = trn?.startingChips || 5000;
    const canAffordTicket = (currentUser.balance || 0) >= ticketPriceCoins;
    const todayKey = new Date().toISOString().slice(0, 10);
    const canClaimDaily = !isRandseedPlatformHosted() && lastDailyClaimDay !== todayKey;

    setConfirmAction({
      title: 'Purchase Tournament Ticket',
      message: (
        <div className="space-y-3 text-left">
          <p className="text-slate-200">
            Buy into this Hold&apos;em tournament for{' '}
            <span className="font-bold text-[#f0d89e]">
              {ticketPriceCoins.toLocaleString()} Game Coins
            </span>{' '}
            (Wallet:{' '}
            <span className="font-mono text-white">{currentUser.balance.toLocaleString()}</span>)?
          </p>
          <div className="bg-emerald-500/10 border border-emerald-500/30 p-3 rounded-xl text-xs text-emerald-200">
            Every player begins with an equal locked stack of{' '}
            <span className="font-bold text-white">
              {lockedAllowance.toLocaleString()} Chips
            </span>
            .
          </div>
          {!canAffordTicket && (
            <div className="bg-rose-500/15 border border-rose-500/40 p-3 rounded-xl text-xs text-rose-200">
              {canClaimDaily
                ? `Wallet balance (${currentUser.balance.toLocaleString()}) is below the ticket price. Click below to claim today's free +1,000 Daily Coins first.`
                : `Wallet balance (${currentUser.balance.toLocaleString()}) is below the ticket price.`}
            </div>
          )}
          <div className="bg-[#d8b36a]/10 border border-[#d8b36a]/30 p-3 rounded-xl text-xs text-[#f0d89e] space-y-1">
            <div className="font-bold uppercase tracking-wider text-[10px]">Tournament Rules</div>
            {trn?.isSurvivorCap && (
              <div>• Knockout: Ends at Top {trn.targetSurvivors || 1} survivor(s).</div>
            )}
            {trn?.isHardCapRounds && (
              <div>• Hand Cap: Max {trn.maxRounds || 20} hands.</div>
            )}
            <div>
              • Payout:{' '}
              {trn?.prizeDistribution === 'splitByChips'
                ? 'Proportional by Remaining Chips'
                : 'Survivor Rank Paytable'}
            </div>
          </div>
        </div>
      ),
      confirmText: !canAffordTicket
        ? canClaimDaily
          ? 'Claim Daily +1,000 & Buy Ticket'
          : 'OK'
        : 'Buy Ticket & Sit',
      onConfirm: async () => {
        if (!canAffordTicket && !canClaimDaily) return;
        seatActionInFlightRef.current = true;
        setPendingSeatIndex(seatIndex);
        try {
          if (!canAffordTicket) {
            const refillRes = await refillGameCoins(table.id);
            if (refillRes && !refillRes.ok) {
              setConfirmAction({
                title: 'Daily Claim Unavailable',
                message:
                  refillRes.error || "Today's free 1,000 Coins are unavailable right now.",
                confirmText: 'OK',
                onConfirm: () => {},
              });
              return;
            }
          }
          const joinRes = await joinTable(table.id, seatIndex);
          if (joinRes && !joinRes.ok) {
            setConfirmAction({
              title: 'Ticket Purchase Failed',
              message: joinRes.error || 'Insufficient Game Coins to purchase ticket.',
              confirmText: 'OK',
              onConfirm: () => {},
            });
          }
        } finally {
          seatActionInFlightRef.current = false;
          setPendingSeatIndex(null);
        }
      },
    });
  };

  return (
    <div className="w-full flex-1 min-h-0 flex flex-col bg-[#060912] text-slate-100 select-none overflow-hidden relative">
      {/* TOP TOURNAMENT BAR */}
      <header className="w-full h-14 sm:h-[60px] shrink-0 bg-[#0a1020]/95 backdrop-blur-md border-b border-[#d8b36a]/25 px-3 sm:px-4 flex items-center justify-between gap-2 z-40">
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
            <div className="flex items-center gap-1.5 min-w-0">
              <Trophy className="w-4 h-4 text-[#f0d89e] shrink-0" />
              <h1 className="text-sm sm:text-base font-bold text-[#f5e6c8] truncate">
                {table.name}
              </h1>
            </div>
            <div className="text-[11px] text-slate-400 font-mono tabular-nums truncate">
              Pool {prizePool.toLocaleString()} · Blinds {smallBlind}/{bigBlind} · Hand #
              {table.roundsPlayed || 0}
              {trn?.isHardCapRounds ? `/${trn.maxRounds}` : ''}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <CoinBalanceDropdown
            id="balance-container"
            displayBalance={myUserBal}
            tableId={table.id}
            stackSubtitle="Tournament Stack"
            allowFreeRefill={false}
          />

          <button
            type="button"
            onClick={() => setShowTournamentHistory(true)}
            className="w-10 h-10 rounded-xl bg-[#d8b36a]/15 hover:bg-[#d8b36a]/25 border border-[#d8b36a]/35 flex items-center justify-center text-[#f0d89e] transition-colors cursor-pointer shrink-0"
            title="Past Tournament Champions"
          >
            <Award className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setIsTablePlayersOpen(!isTablePlayersOpen)}
            className={cn(
              'w-10 h-10 rounded-xl border flex items-center justify-center transition-colors cursor-pointer shrink-0',
              isTablePlayersOpen
                ? 'bg-[#d8b36a]/20 border-[#d8b36a]/55 text-[#f5df9d]'
                : 'bg-white/5 hover:bg-white/10 border-white/10 text-slate-300 hover:text-white'
            )}
            title="Toggle Play Board (Live Standings)"
          >
            <Users className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setShowRules(true)}
            className="w-10 h-10 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-slate-300 hover:text-[#f0d89e] transition-colors cursor-pointer shrink-0"
            title="Tournament Rules & Hand Rankings"
          >
            <BookOpen className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setShowMyStats((v) => !v)}
            className={cn(
              'w-10 h-10 rounded-xl border flex items-center justify-center transition-colors cursor-pointer shrink-0',
              showMyStats
                ? 'bg-[#d8b36a]/20 border-[#d8b36a]/55 text-[#f5df9d]'
                : 'bg-white/5 hover:bg-white/10 border-white/10 text-slate-300 hover:text-[#f0d89e]'
            )}
            title="Toggle My Poker Stats & Hand History"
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

      {/* WORKSPACE */}
      <div className="flex-1 min-h-0 w-full flex overflow-hidden relative">
        <TablePlayersSidebar
          table={table}
          gameRecords={allGameRecords}
          isOpen={isTablePlayersOpen}
          onClose={() => setIsTablePlayersOpen(false)}
          docked
        />

        <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden relative">
          <HoldemTableFelt
            table={table}
            currentUser={currentUser}
            isPrivateSession={false}
            isTournament={true}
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
            isTournament={true}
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
            myWaitingSeatIndex={null}
            personaComboOffset={personaComboOffset}
            onDeal={() => void handleStartGame()}
            onSkipShowdownDwell={() => {
              lifecycle.setShowdownDwell(null);
              void handleStartGame();
            }}
          />
        </div>

        <RankWidget
          externalOpen={showMyStats}
          onExternalClose={() => setShowMyStats(false)}
          hideFloatingTrigger
          docked
        />
      </div>

      <WinAnimation />

      <TournamentChampionsModal
        isOpen={showTournamentHistory}
        history={table.tournamentHistory}
        onClose={() => setShowTournamentHistory(false)}
      />

      <AnimatePresence>
        {showRules && (
          <RulesModal
            onClose={() => setShowRules(false)}
            winningRule={table.settings.winningRule}
            settings={table.settings}
          />
        )}
      </AnimatePresence>

      {confirmAction && (
        <ConfirmModal action={confirmAction} onClose={() => setConfirmAction(null)} />
      )}
    </div>
  );
}
