import { GammaMarket } from "../clients/gamma-api";
import { TradePositions } from "../core/types";


export interface OrderResult {
    success: boolean;
    orderId?: string;
    errorMsg?: string;
    [key: string]: any;
}

export interface SmartMoneyWallet {
    address: string;
    name?: string;
    pnl: number;
    volume: number;
    score: number;
    rank?: number;
}

export interface SmartMoneyTrade {
    traderAddress: string;
    traderName?: string;
    conditionId?: string;
    marketSlug?: string;
    side: 'BUY' | 'SELL';
    size: number;
    price: number;
    tokenId?: string;
    outcome?: string;
    txHash?: string;
    timestamp: number;
    isSmartMoney: boolean;
    smartMoneyInfo?: SmartMoneyWallet;
    endDate: Date;
    strategy: 'SMART_MONEY' | 'DIRECT_TRADING' | 'MARKET_MAKING' | 'ENDGAME_TRADING' | 'LONG_TERM_ENDGAME';
}

export interface PositionExitOptions {
    takeProfitPercent?: number;
    stopLossPercent?: number;
    maxTradeDurationMinutes?: number;
    stopLossGracePeriodSeconds?: number;
    dryRun?: boolean;
    onPositionClosed?: (trade: SmartMoneyTrade, result: OrderResult, pnlPercent: number) => void;
    onPriceUpdate?: (posKey: string, currentPrice: number, pnlPercent: number) => void;
    executeTradeHandler?: (trade: SmartMoneyTrade, result: OrderResult) => void;
}

type StepLevelConfig = {
    triggerPct: number;
    lockPct: number;
};

type StepLimitState = {
    activeOrderId: string | null;
    stepIndex: number;
    floorPrice: number | null;
    updating: boolean;
};

type MonitorContext = {
    realPositions: Map<string, TradePositions>;
    options: PositionExitOptions;
    takeProfit: number;
    stopLoss: number;
    maxDurationMs: number | null;
    gracePeriodMs: number;
    dryRun: boolean;
    lastActivityMap: Map<string, number>;
    lastKnownPriceMap: Map<string, { price: number; at: number }>;
    peakPriceMap: Map<string, number>;
    trailingArmedSet: Set<string>;
};

type ExitEvaluation = {
    shouldExit: boolean;
    isTimeout: boolean;
    isMarketClosed: boolean;
    effectiveTakeProfit: boolean;
    effectiveTrailingStop: boolean;
    effectiveStopLoss: boolean;
    stepLimitFillPrice: number | null;
    age: number;
};

const STEP_LEVELS: StepLevelConfig[] = [
    { triggerPct: 15, lockPct: 7 },
    { triggerPct: 22, lockPct: 15 },
    { triggerPct: 30, lockPct: 22 },
    { triggerPct: 40, lockPct: 32 },
];

const STALE_THRESHOLD_MS = 60 * 1000;
const POLLING_INTERVAL_MS = 15 * 1000;

export class PositionExitService {
    private priceHandlers = new Set<
        (posKey: string, currentPrice: number, pnlPercent: number) => Promise<void> | void
    >();
    private priceSubscription: { unsubscribe: () => void } | null = null;
    private stepLimitStates = new Map<string, StepLimitState>();
    private exitingPositionsSet = new Set<string>();

    constructor(
        private readonly realtimeService: any,
        private readonly tradingService: any,
        private readonly orderbookService: any,
        private readonly gammaApiClient: any
    ) { }

    public subscribePositionPricesWithExecution(
        realPositions: Map<string, TradePositions>,
        options: PositionExitOptions = {}
    ): { id: string; unsubscribe: () => void } {
        const ctx: MonitorContext = {
            realPositions,
            options,
            takeProfit: options.takeProfitPercent ?? 100.0,
            stopLoss: options.stopLossPercent ?? -50.0,
            maxDurationMs: options.maxTradeDurationMinutes
                ? options.maxTradeDurationMinutes * 60 * 1000
                : null,
            gracePeriodMs: (options.stopLossGracePeriodSeconds ?? 30) * 1000,
            dryRun: options.dryRun ?? false,
            lastActivityMap: new Map<string, number>(),
            lastKnownPriceMap: new Map<string, { price: number; at: number }>(),
            peakPriceMap: new Map<string, number>(),
            trailingArmedSet: new Set<string>(),
        };

        const internalHandler = async (posKey: string, currentPrice: number, pnlPercent: number) => {
            await this.handlePriceTick(ctx, posKey, currentPrice, pnlPercent);
        };

        this.priceHandlers.add(internalHandler);
        this.ensurePriceSubscription(ctx.realPositions, ctx.dryRun);

        const safetyPollingTimer = setInterval(async () => {
            await this.pollStalePositions(ctx, internalHandler);
        }, POLLING_INTERVAL_MS);

        return {
            id: `price_monitor_exec_${Date.now()}`,
            unsubscribe: () => {
                clearInterval(safetyPollingTimer);
                this.priceHandlers.delete(internalHandler);
                if (this.priceHandlers.size === 0 && this.priceSubscription) {
                    this.priceSubscription.unsubscribe();
                    this.priceSubscription = null;
                }
            },
        };
    }

    private async handlePriceTick(
        ctx: MonitorContext,
        posKey: string,
        currentPrice: number,
        pnlPercent: number
    ): Promise<void> {
        ctx.lastActivityMap.set(posKey, Date.now());

        const position = ctx.realPositions.get(posKey);
        if (!position || !position.avgEntryPrice || position.avgEntryPrice <= 0) return;
        if (position.strategy === 'MARKET_MAKING') return;

        console.log(
            `[PositionExitService] 📈 [WS Preço Unificado] ${posKey} | Entrada: $${position.avgEntryPrice.toFixed(4)} | Atual: $${currentPrice.toFixed(4)} | PnL: ${pnlPercent >= 0 ? '+' : ''}${pnlPercent.toFixed(2)}%`
        );

        if (currentPrice > 0.01 && currentPrice < 0.99) {
            ctx.lastKnownPriceMap.set(posKey, { price: currentPrice, at: Date.now() });
            const prevPeak = ctx.peakPriceMap.get(posKey);
            ctx.peakPriceMap.set(posKey, prevPeak !== undefined ? Math.max(prevPeak, currentPrice) : currentPrice);
        }

        ctx.options.onPriceUpdate?.(posKey, currentPrice, pnlPercent);

        const evaluation = await this.evaluateExitConditions(ctx, posKey, position, currentPrice, pnlPercent);
        if (evaluation.shouldExit) {
            await this.executePositionExit(ctx, posKey, position, currentPrice, evaluation);
        }
    }

    private async evaluateExitConditions(
        ctx: MonitorContext,
        posKey: string,
        position: TradePositions,
        currentPrice: number,
        pnlPercent: number
    ): Promise<ExitEvaluation> {
        const now = Date.now();
        const age = now - (position.timestamp || now);
        const isWithinGracePeriod = age < ctx.gracePeriodMs;
        const isTimeout = ctx.maxDurationMs !== null && age >= ctx.maxDurationMs;

        const marketEndTime = position.endDate ? new Date(position.endDate).getTime() : 0;
        const isTimeExpired = Boolean(marketEndTime && now >= marketEndTime);
        const isPriceResolved =
            currentPrice >= 0.999 || (currentPrice <= 0.001 && !isWithinGracePeriod);
        const isMarketClosed =
            isPriceResolved || (isTimeExpired && (currentPrice >= 0.985 || currentPrice <= 0.015));

        const strategy = String(position.strategy || '').toUpperCase();
        const isSmartMoney = strategy === 'SMART_MONEY';
        const isEndgameShort = strategy === 'ENDGAME_TRADING';
        const isEndgameLong = strategy === 'LONG_TERM_ENDGAME';

        // Guard: SMART_MONEY nunca fecha antecipadamente por SL, TP ou Trailing Stop.
        // Só sai quando a baleia vende (copy trading) ou quando o mercado fecha/resolve.
        if (isSmartMoney) {
            return {
                shouldExit: isMarketClosed,
                isTimeout,
                isMarketClosed,
                effectiveTakeProfit: false,
                effectiveTrailingStop: false,
                effectiveStopLoss: false,
                stepLimitFillPrice: null,
                age,
            };
        }

        let isTakeProfitTarget = pnlPercent >= ctx.takeProfit;
        let isStopLoss = pnlPercent <= ctx.stopLoss;
        let isTrailingStop = false;
        let stepLimitFillPrice: number | null = null;

        /** 
        if (isEndgameShort) {
            isStopLoss = currentPrice > 0 && currentPrice <= 0.40;
            isTakeProfitTarget = false;
        } else if (isEndgameLong) {
            const evalLong = await this.evaluateEndgameLongSteps(
                ctx,
                posKey,
                position,
                currentPrice,
                isWithinGracePeriod
            );
            isTrailingStop = evalLong.isTrailingStop;
            stepLimitFillPrice = evalLong.stepLimitFillPrice;
            isStopLoss = currentPrice > 0 && currentPrice <= 0.40;
            isTakeProfitTarget = pnlPercent >= 45;
        }
        **/

        const symmetricStopPrice = 2 * position.avgEntryPrice - 1;

        if (isEndgameShort) {
            // Em cripto curto, dá pelo menos 15% (ou 12 cêntimos) de folga para não sair em ruído de spread
            const maxTightStopShort = Math.min(
                position.avgEntryPrice * 0.85,
                position.avgEntryPrice - 0.12
            );
            const dynamicStopShort = Math.max(0.45, Math.min(symmetricStopPrice, maxTightStopShort));

            isStopLoss = currentPrice > 0 && currentPrice <= dynamicStopShort;
            isTakeProfitTarget = false;
        } else if (isEndgameLong) {
            const maxTightStopLong = position.avgEntryPrice * 0.90;
            const dynamicStopLong = Math.max(0.45, Math.min(symmetricStopPrice, maxTightStopLong));

            const evalLong = await this.evaluateEndgameLongSteps(
                ctx,
                posKey,
                position,
                currentPrice,
                isWithinGracePeriod
            );

            isTrailingStop = evalLong.isTrailingStop;
            stepLimitFillPrice = evalLong.stepLimitFillPrice;
            isStopLoss = currentPrice > 0 && currentPrice <= dynamicStopLong;
            isTakeProfitTarget = pnlPercent >= 45;
        }

        const effectiveStopLoss = isWithinGracePeriod ? false : isStopLoss;
        const effectiveTakeProfit = isWithinGracePeriod ? false : isTakeProfitTarget;
        const effectiveTrailingStop = isWithinGracePeriod ? false : isTrailingStop;

        return {
            shouldExit:
                //isTimeout ||
                isMarketClosed ||
                effectiveTakeProfit ||
                effectiveTrailingStop ||
                effectiveStopLoss,
            isTimeout,
            isMarketClosed,
            effectiveTakeProfit,
            effectiveTrailingStop,
            effectiveStopLoss,
            stepLimitFillPrice,
            age,
        };
    }

    private async evaluateEndgameLongSteps(
        ctx: MonitorContext,
        posKey: string,
        position: TradePositions,
        currentPrice: number,
        isWithinGracePeriod: boolean
    ): Promise<{ isTrailingStop: boolean; stepLimitFillPrice: number | null }> {
        const peakPrice = ctx.peakPriceMap.get(posKey) ?? currentPrice;
        const peakPnlPct = ((peakPrice - position.avgEntryPrice) / position.avgEntryPrice) * 100;

        let highestStepIdx = -1;
        for (let i = 0; i < STEP_LEVELS.length; i++) {
            if (peakPnlPct >= STEP_LEVELS[i].triggerPct) highestStepIdx = i;
        }

        if (isWithinGracePeriod || highestStepIdx < 0) {
            return { isTrailingStop: false, stepLimitFillPrice: null };
        }

        const stepCfg = STEP_LEVELS[highestStepIdx];
        const targetFloorPrice = Number(
            Math.min(0.99, position.avgEntryPrice * (1 + stepCfg.lockPct / 100)).toFixed(2)
        );

        const prevState = this.stepLimitStates.get(posKey);
        if (!prevState || prevState.stepIndex < highestStepIdx) {
            if (!ctx.trailingArmedSet.has(posKey)) {
                ctx.trailingArmedSet.add(posKey);
                console.log(
                    `🛡️ [PositionExitService] Step-Trailing ARMADO em ${posKey} | Entrada: $${position.avgEntryPrice.toFixed(4)} | Pico: $${peakPrice.toFixed(4)} (+${peakPnlPct.toFixed(1)}%) | Piso: $${targetFloorPrice.toFixed(2)} (+${stepCfg.lockPct}%)`
                );
            }

            await this.syncStepLimitOrder({
                positionKey: posKey,
                tokenId: position.tokenId,
                size: position.size,
                stepIndex: highestStepIdx,
                floorPrice: targetFloorPrice,
                dryRun: ctx.dryRun,
            });
        }

        const activeStep = this.stepLimitStates.get(posKey);
        if (activeStep?.floorPrice != null && currentPrice <= activeStep.floorPrice) {
            return { isTrailingStop: true, stepLimitFillPrice: activeStep.floorPrice };
        }

        return { isTrailingStop: false, stepLimitFillPrice: null };
    }

    private async executePositionExit(
        ctx: MonitorContext,
        posKey: string,
        position: TradePositions,
        currentPrice: number,
        evaluation: ExitEvaluation
    ): Promise<void> {
        if (this.exitingPositionsSet.has(posKey)) return;
        this.exitingPositionsSet.add(posKey);

        try {
            if (!evaluation.effectiveTrailingStop || !ctx.dryRun) {
                await this.clearStepLimitOrder(posKey, ctx.dryRun);
            }

            const effectiveExitPrice =
                evaluation.effectiveTrailingStop && evaluation.stepLimitFillPrice !== null
                    ? evaluation.stepLimitFillPrice
                    : currentPrice;
            const effectivePnlPercent =
                ((effectiveExitPrice - position.avgEntryPrice) / position.avgEntryPrice) * 100;

            const actionType = this.resolveActionLabel(evaluation);
            console.log(
                `💰 ${actionType} de ${effectivePnlPercent.toFixed(1)}% (Atual: $${currentPrice.toFixed(4)} | Exec: $${effectiveExitPrice.toFixed(4)} | Idade: ${(evaluation.age / 60000).toFixed(1)}m) em ${posKey}!`
            );

            const result = await this.dispatchExitOrder(
                ctx,
                posKey,
                position,
                currentPrice,
                effectiveExitPrice,
                effectivePnlPercent,
                evaluation,
                actionType
            );

            if (result?.success) {
                this.finalizeClosedPosition(ctx, posKey, position, effectiveExitPrice, effectivePnlPercent, result);
            }
        } finally {
            this.exitingPositionsSet.delete(posKey);
        }
    }

    private resolveActionLabel(evaluation: ExitEvaluation): string {
        if (evaluation.effectiveTrailingStop) return '🪜 Step Trailing Limit';
        if (evaluation.effectiveStopLoss) return '🛑 Stop-Loss';
        //if (evaluation.isTimeout) return '⏰ Timeout (Tempo Limite)';
        if (evaluation.isMarketClosed) return '🏁 Mercado Fechado / Resolvido';
        return '🎯 Take-Profit';
    }

    private async dispatchExitOrder(
        ctx: MonitorContext,
        posKey: string,
        position: TradePositions,
        currentPrice: number,
        effectiveExitPrice: number,
        effectivePnlPercent: number,
        evaluation: ExitEvaluation,
        actionType: string
    ): Promise<OrderResult | null> {
        const exitShares = position.size;
        const isSettledPrice = currentPrice >= 0.99 || currentPrice <= 0.01;

        if (ctx.dryRun) {
            await this.clearStepLimitOrder(posKey, true);
            console.log('[DRY RUN EXIT]', {
                posKey,
                side: 'SELL',
                shares: exitShares.toFixed(2),
                marketPrice: currentPrice.toFixed(3),
                fillPrice: effectiveExitPrice.toFixed(3),
                pnlPercent: effectivePnlPercent.toFixed(2) + '%',
                reason: actionType,
            });
            return { success: true, orderId: `dry_run_exit_${Date.now()}` };
        }

        if (isSettledPrice) {
            return { success: true, orderId: `settled_${Date.now()}` };
        }

        if (!position.tokenId) {
            console.warn(`[PositionExitService] ⚠️ Falha ao fechar ${posKey}: TokenId em falta.`);
            return null;
        }

        const cleanShares = Number(exitShares.toFixed(2));
        let result: OrderResult | null = null;

        if (evaluation.effectiveTrailingStop && evaluation.stepLimitFillPrice !== null) {
            result = await this.tradingService.createMarketOrder({
                tokenId: position.tokenId,
                side: 'SELL',
                amount: cleanShares,
                price: evaluation.stepLimitFillPrice,
                orderType: 'FAK',
            });
        }

        if (!result || !result.success) {
            const multipliers = [0.98, 0.93, 0.85];
            for (const mult of multipliers) {
                const adjustedPrice = Math.max(0.01, Number((currentPrice * mult).toFixed(2)));
                result = await this.tradingService.createMarketOrder({
                    tokenId: position.tokenId,
                    side: 'SELL',
                    amount: cleanShares,
                    price: adjustedPrice,
                    orderType: 'FAK',
                });
                if (result?.success) break;
                await new Promise(resolve => setTimeout(resolve, 600));
            }
        }

        return result;
    }

    private finalizeClosedPosition(
        ctx: MonitorContext,
        posKey: string,
        position: TradePositions,
        effectiveExitPrice: number,
        effectivePnlPercent: number,
        result: OrderResult
    ): void {
        const exitTrade: SmartMoneyTrade = {
            traderAddress: position.traderAddress || 'SYSTEM_AUTO_EXIT',
            marketSlug: position.marketSlug,
            outcome: position.outcome,
            side: 'SELL',
            size: position.size,
            price: effectiveExitPrice,
            timestamp: Date.now(),
            isSmartMoney: true,
            endDate: position.endDate,
            strategy: position.strategy || 'SMART_MONEY',
        };

        ctx.options.executeTradeHandler?.(exitTrade, result);
        ctx.options.onPositionClosed?.(exitTrade, result, effectivePnlPercent);

        ctx.realPositions.delete(posKey);
        ctx.lastActivityMap.delete(posKey);
        ctx.lastKnownPriceMap.delete(posKey);
        ctx.peakPriceMap.delete(posKey);
        ctx.trailingArmedSet.delete(posKey);
        this.stepLimitStates.delete(posKey);
    }

    private async pollStalePositions(
        ctx: MonitorContext,
        handler: (posKey: string, currentPrice: number, pnlPercent: number) => Promise<void>
    ): Promise<void> {
        const now = Date.now();
        for (const [posKey, position] of ctx.realPositions.entries()) {
            if (position.strategy === 'MARKET_MAKING') continue;

            const lastActivity = ctx.lastActivityMap.get(posKey) || position.timestamp || now;
            if (now - lastActivity <= STALE_THRESHOLD_MS) continue;

            console.warn(
                `[PositionExitService] ⚠️ Sem sinais para ${posKey} há >60s. A verificar REST / SDK...`
            );

            const freshPrice = await this.resolveFallbackPrice(ctx, posKey, position);
            if (freshPrice !== null && freshPrice >= 0) {
                const pnlPercent = ((freshPrice - position.avgEntryPrice) / position.avgEntryPrice) * 100;
                await handler(posKey, freshPrice, pnlPercent);
                ctx.lastActivityMap.set(posKey, Date.now());
            }
        }
    }

    private async resolveFallbackPrice(
        ctx: MonitorContext,
        posKey: string,
        position: TradePositions
    ): Promise<number | null> {
        if (position.tokenId) {
            try {
                const bid = await this.orderbookService.getBestBidPrice(position.tokenId);
                if (bid !== null && bid >= 0) return bid;
            } catch (err) {
                console.warn(`[PositionExitService] ⚠️ Falha ao obter bid para ${posKey}:`, err);
            }
        }

        if (!position.marketSlug) return null;

        try {
            const marketInfo: GammaMarket | null = await this.gammaApiClient.getMarketBySlug(
                position.marketSlug
            );
            const marketEndMs = position.endDate ? new Date(position.endDate).getTime() : 0;
            const isTimeExpired = marketEndMs > 0 && Date.now() >= marketEndMs;

            if (!marketInfo?.closed && !isTimeExpired) return null;

            if (marketInfo?.outcomes && marketInfo?.outcomePrices) {
                const prices = marketInfo.outcomePrices.map((p: unknown) => Number(p));
                const winIdx = prices.findIndex((p: number) => Number.isFinite(p) && p >= 0.95);
                if (winIdx >= 0) {
                    const winner = String(marketInfo.outcomes[winIdx] || '').toLowerCase();
                    return winner === String(position.outcome || '').toLowerCase() ? 1.0 : 0.0;
                }
            }

            const elapsedMs = marketEndMs > 0 ? Date.now() - marketEndMs : 0;
            if (elapsedMs < 90_000) return null;

            const lastKnown = ctx.lastKnownPriceMap.get(posKey);
            if (ctx.dryRun && lastKnown && lastKnown.price >= 0.97) return 1.0;
            return 0.0;
        } catch (err) {
            const marketEndMs = position.endDate ? new Date(position.endDate).getTime() : 0;
            if (marketEndMs > 0 && Date.now() > marketEndMs + 5 * 60 * 1000) {
                console.warn(`[PositionExitService] 🚨 Timeout de API em mercado zombie: ${posKey}`);
                return 0.0;
            }
            console.warn(`[PositionExitService] ⚠️ Falha no fallback Gamma para ${posKey}:`, err);
            return null;
        }
    }

    private ensurePriceSubscription(
        realPositions: Map<string, TradePositions>,
        dryRun: boolean
    ): void {
        if (this.priceSubscription) return;

        const funderAddress =
            typeof this.tradingService?.getFunderAddress === 'function'
                ? this.tradingService.getFunderAddress()
                : undefined;

        this.priceSubscription = this.realtimeService.subscribePositionPriceWebSocket(
            realPositions,
            {
                onPriceUpdate: (posKey: string, currentPrice: number, pnlPercent: number) => {
                    for (const handler of this.priceHandlers) {
                        handler(posKey, currentPrice, pnlPercent);
                    }
                },
            },
            funderAddress,
            dryRun
        );
    }

    private async syncStepLimitOrder(params: {
        positionKey: string;
        tokenId?: string;
        size: number;
        stepIndex: number;
        floorPrice: number;
        dryRun: boolean;
    }): Promise<void> {
        const { positionKey, tokenId, size, stepIndex, floorPrice, dryRun } = params;

        const state = this.stepLimitStates.get(positionKey) ?? {
            activeOrderId: null,
            stepIndex: -1,
            floorPrice: null,
            updating: false,
        };
        this.stepLimitStates.set(positionKey, state);

        if (state.updating) return;
        if (state.activeOrderId && state.stepIndex === stepIndex && state.floorPrice === floorPrice) {
            return;
        }

        state.updating = true;
        try {
            const clampedPrice = Number(Math.min(0.99, Math.max(0.01, floorPrice)).toFixed(2));
            const cleanShares = Number(size.toFixed(2));
            if (cleanShares <= 0) return;

            if (dryRun) {
                if (state.activeOrderId) {
                    console.log(
                        `🧪 [DRY_RUN][STEP_LIMIT] Remover ordem anterior ${state.activeOrderId} (${positionKey} | degrau ${state.stepIndex + 1})`
                    );
                }
                const simOrderId = `sim_limit_${stepIndex + 1}_${Date.now()}`;
                state.activeOrderId = simOrderId;
                state.stepIndex = stepIndex;
                state.floorPrice = clampedPrice;
                console.log(
                    `🧪 [DRY_RUN][STEP_LIMIT] Criada SELL LIMIT degrau #${stepIndex + 1} em ${positionKey}: ${cleanShares} shares @ $${clampedPrice.toFixed(2)} (${simOrderId})`
                );
                return;
            }

            if (!tokenId) {
                console.warn(`[PositionExitService] ⚠️ Sem tokenId para criar ordem limit em ${positionKey}`);
                return;
            }

            if (state.activeOrderId) {
                try {
                    await this.tradingService.cancelOrder(state.activeOrderId);
                } catch (cancelErr) {
                    console.warn(
                        `[PositionExitService] ⚠️ Falha ao cancelar ordem limit anterior ${state.activeOrderId}:`,
                        cancelErr
                    );
                }
                state.activeOrderId = null;
            }

            const orderRes: OrderResult | undefined = await this.tradingService.createLimitOrder({
                tokenId,
                side: 'SELL',
                amount: cleanShares,
                price: clampedPrice,
                orderType: 'GTC',
            });

            if (orderRes?.success && orderRes.orderId) {
                state.activeOrderId = orderRes.orderId;
                state.stepIndex = stepIndex;
                state.floorPrice = clampedPrice;
                console.log(
                    `🪜 [STEP_LIMIT] Ordem SELL LIMIT degrau #${stepIndex + 1} criada em ${positionKey}: ${cleanShares} @ $${clampedPrice.toFixed(2)} (${orderRes.orderId})`
                );
            }
        } finally {
            state.updating = false;
        }
    }

    private async clearStepLimitOrder(positionKey: string, dryRun: boolean): Promise<void> {
        const state = this.stepLimitStates.get(positionKey);
        if (!state) return;

        if (state.activeOrderId) {
            if (dryRun) {
                console.log(
                    `🧪 [DRY_RUN][STEP_LIMIT] Cancelada ordem pendente ${state.activeOrderId} (${positionKey})`
                );
            } else {
                try {
                    await this.tradingService.cancelOrder?.(state.activeOrderId);
                } catch (err) {
                    console.warn(
                        `[PositionExitService] ⚠️ Erro ao limpar ordem limit ${state.activeOrderId}:`,
                        err
                    );
                }
            }
        }
        this.stepLimitStates.delete(positionKey);
    }
}