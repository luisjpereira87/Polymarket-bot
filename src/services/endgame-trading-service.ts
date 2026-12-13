import { MarketSubscription, RealtimeServiceV2, SmartMoneyTrade, TradePositions } from '../index.js';
import { startObservers } from '../observers/observers.js';
import { BinanceService, BinanceSymbol } from './binance-service.js';
import { MarketService } from './market-service.js';
import { OrderbookService } from './orderbook-service.js';
import { TradingService } from './trading-service.js';


export interface EndgameTradingConfig {
    enabled: boolean;
    amount: () => number;          // ex: 5 (USDC)
    dryRun?: boolean;
    checkIntervalMs?: number;      // ex: 2000 (2s no fim da janela)
    maxSecondsLeft?: number;       // ex: 90 (começa a avaliar nos últimos 90s)
    minSecondsLeft?: number;       // ex: 12 (para de colocar novas ordens a 12s do fecho)
    minLimitPrice?: number;        // ex: 0.88
    maxLimitPrice?: number;        // ex: 0.97
    minAbsZ?: number;              // ex: 2.0 (distância mínima à abertura em desvios)
    minBodyRatio?: number;         // ex: 0.45 (proporção mínima |spot - open| / (high - low))
    minEdge?: number;              // ex: 0.015
    fee?: number;                  // ex: 0.01
    isCanTrade: () => boolean;
    positions: () => Map<string, TradePositions>;
}

export type EndgameTradingCallback = (trade: any, result: any) => Promise<void> | void;

type Coin = 'BTC' | 'ETH' | 'SOL';

interface CachedMarket {
    market: any;
    fullMarket: any;
    startMs: number;
    endMs: number;
}

interface SimulatedLimitOrder {
    id: string;
    coin: Coin;
    slug: string;
    tokenId: string;
    outcome: string;
    limitPrice: number;
    amountUsdc: number;
    shares: number;
    windowEndMs: number;
    createdAt: number;
}

const WINDOW_MS = 15 * 60 * 1000;
const WS_MAX_AGE_MS = 2000;

const SYMBOL_MAP: Record<Coin, BinanceSymbol> = {
    BTC: 'BTCUSDT' as BinanceSymbol,
    ETH: 'ETHUSDT' as BinanceSymbol,
    SOL: 'SOLUSDT' as BinanceSymbol,
};

export class EndgameTradingService {
    private marketService: MarketService;
    private tradingService: TradingService;
    private binanceService: BinanceService;
    private orderbookService: OrderbookService;
    private realtimeService: RealtimeServiceV2;

    private timer: NodeJS.Timeout | null = null;
    private running = false;
    private stopped = true;

    private marketCache = new Map<Coin, CachedMarket>();
    private sigmaCache = new Map<string, { minute: number; value: number }>();
    private tradesInWindow = new Map<number, number>();
    private pendingSimOrders = new Map<string, SimulatedLimitOrder>();
    private observers: ReturnType<typeof startObservers> | null = null;
    private marketSubs = new Map<Coin, { endMs: number; sub: MarketSubscription }>();

    private lastEndgameEvalLog = new Map<string, number>();
    private lastEndgameSkipLog = new Map<string, number>();
    private lastCountdownLogAt = 0;
    private lastAskSource: 'WS' | 'REST' | 'REST_EMPTY' | 'REST_ERR' | 'NONE' = 'NONE';
    private lastAskAgeMs: number | null = null;
    private lastAskError: string | null = null;
    private lastWsDiag: string = 'no_book';
    private lastZByCoinDir = new Map<string, { z: number; at: number }>();

    constructor(
        tradingService: TradingService,
        marketService: MarketService,
        binanceService: BinanceService,
        orderbookService: OrderbookService,
        realtimeService: RealtimeServiceV2

    ) {
        this.tradingService = tradingService;
        this.marketService = marketService;
        this.binanceService = binanceService;
        this.orderbookService = orderbookService;
        this.realtimeService = realtimeService;
    }

    public async startTradingLoop(
        config: EndgameTradingConfig,
        options: { onTrade: EndgameTradingCallback }
    ) {
        if (!config.enabled) {
            console.log('ENDGAME', 'Serviço de Endgame Trading desativado.');
            return;
        }

        if (!this.observers && process.env.OBSERVERS_ENABLED !== 'false') {
            this.observers = startObservers(this.marketService, { enableLagProbe: false, enableDutchBook: false });
        }

        this.stopped = false;
        const intervalMs = config.checkIntervalMs ?? 2000;
        const maxSec = config.maxSecondsLeft ?? 90;
        const minSec = config.minSecondsLeft ?? 12;

        console.log(
            'ENDGAME',
            `🚀 Iniciado | janela ${minSec}-${maxSec}s antes do fecho | ciclo ${intervalMs}ms | dryRun=${config.dryRun ?? true}`
        );

        const tick = async () => {
            if (this.stopped) return;

            if (!this.running) {
                this.running = true;
                try {
                    await this.executeCycle(config, options.onTrade);
                } catch (err) {
                    console.log('ERROR', `❌ Erro no ciclo Endgame: ${(err as Error).message}`);
                } finally {
                    this.running = false;
                }
            }

            if (!this.stopped) {
                this.timer = setTimeout(tick, intervalMs);
            }
        };

        this.timer = setTimeout(tick, 0);

        return {
            unsubscribe: () => this.stop(),
        };
    }

    public stop() {
        this.stopped = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.pendingSimOrders.clear();
        this.observers?.stop();
        this.observers = null;
        this.clearAllMarketSubscriptions();
        console.log('ENDGAME', '🛑 Endgame Trading parado.');
    }

    private async executeCycle(config: EndgameTradingConfig, onTrade: EndgameTradingCallback) {
        if (config.isCanTrade && !config.isCanTrade()) return;

        const now = Date.now();
        const windowStartMs = Math.floor(now / WINDOW_MS) * WINDOW_MS;
        const windowEndMs = windowStartMs + WINDOW_MS;
        const secondsLeft = (windowEndMs - now) / 1000;

        const maxSecondsLeft = config.maxSecondsLeft ?? 90;
        const minSecondsLeft = config.minSecondsLeft ?? 12;

        if (secondsLeft > maxSecondsLeft) {
            const nowMs = Date.now();
            if (nowMs - this.lastCountdownLogAt >= 60_000) {
                this.lastCountdownLogAt = nowMs;
                const secondsUntilEval = Math.ceil(secondsLeft - maxSecondsLeft);
                const minsUntilEval = (secondsUntilEval / 60).toFixed(1);
                console.log(
                    'ENDGAME',
                    `⏳ A aguardar janela de validação (${maxSecondsLeft}s-${minSecondsLeft}s) | faltam ~${secondsUntilEval}s (${minsUntilEval}m) para avaliar | fecho da vela em ${secondsLeft.toFixed(0)}s`
                );
            }
            return;
        }

        // 1. Cancela ou expira ordens simuladas fora da janela útil
        for (const [id, ord] of this.pendingSimOrders.entries()) {
            const ordSecondsLeft = (ord.windowEndMs - now) / 1000;
            if (ord.windowEndMs <= now || ordSecondsLeft < minSecondsLeft) {
                this.pendingSimOrders.delete(id);
                console.log(
                    'ENDGAME',
                    `🧪 [DRY RUN LIMIT CANCELLED] ${ord.coin} ${ord.outcome} @ $${ord.limitPrice.toFixed(3)} (faltavam ${Math.max(0, ordSecondsLeft).toFixed(0)}s)`
                );
            }
        }

        // 2. Limpa histórico de janelas antigas
        for (const endMs of this.tradesInWindow.keys()) {
            if (endMs < now - WINDOW_MS) {
                this.tradesInWindow.delete(endMs);
            }
        }
        for (const [coin, cached] of this.marketCache.entries()) {
            if (cached.endMs < now - WINDOW_MS) {
                this.marketCache.delete(coin);
            }
        }

        // 3. Em DRY_RUN, avalia se ordens limite pendentes já atingiram o preço limite no livro
        if (config.dryRun ?? true) {
            await this.evaluateSimulatedLimitOrders(onTrade);
        }

        if (secondsLeft > maxSecondsLeft || secondsLeft < minSecondsLeft) return;
        if ((this.tradesInWindow.get(windowEndMs) ?? 0) >= 1) return;

        const coins: Coin[] = ['BTC', 'ETH', 'SOL'];

        for (const coin of coins) {
            const handled = await this.evaluateAndPlaceEndgame(
                coin,
                config,
                onTrade,
                windowStartMs,
                windowEndMs,
                secondsLeft
            );
            if (handled) break; // 1 entrada por janela para controlar risco
        }
    }

    private async evaluateAndPlaceEndgame(
        coin: Coin,
        config: EndgameTradingConfig,
        onTrade: EndgameTradingCallback,
        windowStartMs: number,
        windowEndMs: number,
        secondsLeft: number
    ): Promise<boolean> {
        const symbol = SYMBOL_MAP[coin];
        const klines = await this.binanceService.getKLines(symbol, '15m' as any, { limit: 2 });
        if (!klines || klines.length < 1) {
            this.logEndgameSkip(coin, 'sem_klines', `symbol=${symbol} rem=${secondsLeft.toFixed(0)}s`);
            return false;
        }

        const cur: any = klines[klines.length - 1];
        const restOpen = Number(cur.open);
        const restSpot = Number(cur.close);
        const klineHigh = Number(cur.high);
        const klineLow = Number(cur.low);
        if (!isFinite(restOpen) || !isFinite(restSpot) || restOpen <= 0 || restSpot <= 0) {
            this.logEndgameSkip(coin, 'klines_invalidas', `open=${cur.open} close=${cur.close}`);
            return false;
        }

        const feed = this.observers?.feed;
        const wsAgeMs = feed ? feed.getAgeMs(coin) : Infinity;
        const wsSpot = feed && wsAgeMs < WS_MAX_AGE_MS ? feed.getPrice(coin) : null;
        const wsOpen = feed ? feed.getWindowOpen(coin, windowStartMs) : null;

        const spot = wsSpot ?? restSpot;
        const open = wsOpen ?? restOpen;
        const spotSource = wsSpot !== null ? `WS(${wsAgeMs.toFixed(0)}ms)` : 'REST';
        const effectiveHigh = isFinite(klineHigh) ? Math.max(klineHigh, open, spot) : Math.max(open, spot);
        const effectiveLow = isFinite(klineLow) && klineLow > 0 ? Math.min(klineLow, open, spot) : Math.min(open, spot);
        const candleRange = effectiveHigh - effectiveLow;
        const bodyRatio = candleRange > 0 ? Math.abs(spot - open) / candleRange : 1;
        const minBodyRatio = config.minBodyRatio ?? 0.45;

        if (candleRange > 0 && bodyRatio < minBodyRatio) {
            this.logEndgameSkip(
                coin,
                'corpo_fino',
                `bodyRatio=${bodyRatio.toFixed(2)}/${minBodyRatio.toFixed(2)} range=${candleRange.toFixed(2)} spot=${spot.toFixed(2)}(${spotSource}) open=${open.toFixed(2)} rem=${secondsLeft.toFixed(0)}s`
            );
            return false;
        }

        const sigma = await this.getSigmaPerSec(symbol);
        if (!isFinite(sigma) || sigma <= 0) {
            this.logEndgameSkip(coin, 'sigma_invalido', `sigma=${sigma}`);
            return false;
        }

        const pUp = this.computePUp(open, spot, secondsLeft, sigma);
        const direction: 'up' | 'down' = pUp >= 0.5 ? 'up' : 'down';
        const pTarget = Math.min(direction === 'up' ? pUp : 1 - pUp, 0.985);

        const sdPrice = sigma * Math.sqrt(secondsLeft) * spot;
        const z = sdPrice > 0 ? Math.abs(spot - open) / sdPrice : 0;

        const minAbsZ = config.minAbsZ ?? 2.0;

        /** 
        const zKey = `${coin}:${direction}`;
        const prevZEntry = this.lastZByCoinDir.get(zKey);
        this.lastZByCoinDir.set(zKey, { z, at: Date.now() });

        const maxZDrop = 0.30;
        if (prevZEntry && Date.now() - prevZEntry.at <= 15_000 && prevZEntry.z - z > maxZDrop) {
            this.logEndgameSkip(
                coin,
                'z_a_cair',
                `dir=${direction.toUpperCase()} z=${z.toFixed(2)} (prev=${prevZEntry.z.toFixed(2)}) drop=${(prevZEntry.z - z).toFixed(2)}>${maxZDrop.toFixed(2)} rem=${secondsLeft.toFixed(0)}s`
            );
            return false;
        }
        **/
        if (z < minAbsZ) {
            this.logEndgameSkip(
                coin,
                'z_baixo',
                `dir=${direction.toUpperCase()} z=${z.toFixed(2)}/${minAbsZ.toFixed(2)} pTarget=${pTarget.toFixed(3)} spot=${spot.toFixed(2)}(${spotSource}) open=${open.toFixed(2)} rem=${secondsLeft.toFixed(0)}s`
            );
            return false;
        }

        const cached = await this.getMarketForWindow(coin, windowStartMs, windowEndMs);
        if (!cached) {
            this.logEndgameSkip(coin, 'sem_mercado', `rem=${secondsLeft.toFixed(0)}s`);
            return false;
        }

        const { market, fullMarket } = cached;
        const yesToken = fullMarket.tokens.find((t: any) => t.outcome === 'Up' || t.outcome === 'Yes');
        const noToken = fullMarket.tokens.find((t: any) => t.outcome === 'Down' || t.outcome === 'No');
        const targetToken = direction === 'up' ? yesToken : noToken;
        if (!targetToken?.tokenId) {
            this.logEndgameSkip(coin, 'sem_token', `slug=${market.slug} dir=${direction}`);
            return false;
        }

        const currentPositions = typeof config.positions === 'function' ? config.positions() : null;
        if (currentPositions) {
            for (const key of currentPositions.keys()) {
                if (key.startsWith(market.slug)) {
                    this.logEndgameSkip(coin, 'posicao_existente', `slug=${market.slug} key=${key}`);
                    return false;
                }
            }
        }

        // Lê melhor ask/preço do livro para definir o preço limite da ordem
        const bestAsk = await this.getBestAsk(targetToken.tokenId);
        const askMeta =
            this.lastAskSource === 'WS' && this.lastAskAgeMs !== null
                ? `WS(${this.lastAskAgeMs.toFixed(0)}ms)`
                : this.lastAskSource;

        if (bestAsk === null || bestAsk <= 0 || bestAsk >= 1) {
            const errSuffix = this.lastAskError ? ` err="${this.lastAskError.slice(0, 80)}"` : '';
            this.logEndgameSkip(
                coin,
                'ask_invalido',
                `slug=${market.slug} tok=${targetToken.tokenId.slice(-8)} ask=${bestAsk} src=${askMeta}${errSuffix} rem=${secondsLeft.toFixed(0)}s`
            );
            return false;
        }

        const minPrice = config.minLimitPrice ?? 0.88;
        const maxPrice = config.maxLimitPrice ?? 0.97;
        const limitPrice = this.roundTick(Math.min(bestAsk, maxPrice));

        const fee = config.fee ?? 0.01;
        const minEdge = config.minEdge ?? 0.015;
        const edge = pTarget - limitPrice - fee;

        this.logEndgameEval(
            coin,
            `${market.slug} ${targetToken.outcome} | z=${z.toFixed(2)} p=${pTarget.toFixed(3)} ask=${bestAsk.toFixed(3)}(${askMeta}) lim=${limitPrice.toFixed(3)} edge=${edge.toFixed(3)} | ${secondsLeft.toFixed(0)}s`
        );

        if (limitPrice < minPrice || limitPrice > maxPrice) {
            this.logEndgameSkip(
                coin,
                'preco_fora_faixa',
                `lim=${limitPrice.toFixed(3)} ask=${bestAsk.toFixed(3)}(${askMeta}) faixa=[${minPrice.toFixed(2)}..${maxPrice.toFixed(2)}] rem=${secondsLeft.toFixed(0)}s`
            );
            return false;
        }

        if (edge < minEdge) {
            this.logEndgameSkip(
                coin,
                'edge_baixo',
                `edge=${edge.toFixed(3)}/${minEdge.toFixed(3)} p=${pTarget.toFixed(3)} lim=${limitPrice.toFixed(3)} fee=${fee.toFixed(3)} rem=${secondsLeft.toFixed(0)}s`
            );
            return false;
        }

        const amountUsdc = config.amount() || 5;
        const shares = Math.floor((amountUsdc / limitPrice) * 100) / 100;
        if (shares <= 0) {
            this.logEndgameSkip(coin, 'shares_invalidas', `amount=${amountUsdc} lim=${limitPrice.toFixed(3)}`);
            return false;
        }

        const isDryRun = config.dryRun ?? true;
        this.tradesInWindow.set(windowEndMs, (this.tradesInWindow.get(windowEndMs) ?? 0) + 1);

        const syntheticTrade: SmartMoneyTrade = {
            traderAddress: `Endgame-${coin}`,
            marketSlug: market.slug,
            side: 'BUY',
            size: shares,
            price: limitPrice,
            tokenId: targetToken.tokenId,
            conditionId: market.conditionId,
            traderName: `Endgame Limit (${coin})`,
            timestamp: Date.now(),
            isSmartMoney: false,
            endDate: new Date(windowEndMs),
            outcome: targetToken.outcome,
            strategy: 'ENDGAME_TRADING',
        };

        if (isDryRun) {
            const simId = `sim_endgame_${coin}_${windowEndMs}`;
            if (this.pendingSimOrders.has(simId)) return false;

            // Se o bestAsk atual já está ao nível ou abaixo do limitPrice, simula preenchimento imediato;
            // caso contrário fica pendente até o preço do livro tocar no limitPrice.
            if (bestAsk <= limitPrice) {
                console.log(
                    'ENDGAME',
                    `🧪 [DRY RUN FILL] ${coin} ${targetToken.outcome} @ $${limitPrice.toFixed(3)} (${shares} sh) | ask=${bestAsk.toFixed(3)}(${askMeta}) | z=${z.toFixed(2)} | edge=${edge.toFixed(3)} | ${secondsLeft.toFixed(0)}s`
                );
                await onTrade(syntheticTrade, { success: true, orderId: simId, simulated: true });
            } else {
                this.pendingSimOrders.set(simId, {
                    id: simId,
                    coin,
                    slug: market.slug,
                    tokenId: targetToken.tokenId,
                    outcome: targetToken.outcome,
                    limitPrice,
                    amountUsdc,
                    shares,
                    windowEndMs,
                    createdAt: Date.now(),
                });
                console.log(
                    'ENDGAME',
                    `🧪 [DRY RUN LIMIT OPEN] ${coin} ${targetToken.outcome} limit @ $${limitPrice.toFixed(3)} (ask atual $${bestAsk.toFixed(3)} [${askMeta}]) | ${secondsLeft.toFixed(0)}s`
                );
            }
            return true;
        }

        // LIVE: adapta aqui para o método de ordem limite do teu TradingService
        const res = await this.placeLiveLimitOrder({
            tokenId: targetToken.tokenId,
            price: limitPrice,
            shares,
            windowEndMs,
        });

        await onTrade(syntheticTrade, res);

        if (res?.success) {
            console.log(
                'ENDGAME',
                `🟢 [LIVE LIMIT] ${coin} ${targetToken.outcome} @ $${limitPrice.toFixed(3)} (${shares} sh) | edge=${edge.toFixed(3)}`
            );
            return true;
        }

        this.tradesInWindow.set(windowEndMs, Math.max(0, (this.tradesInWindow.get(windowEndMs) ?? 1) - 1));
        return false;
    }

    private async evaluateSimulatedLimitOrders(onTrade: EndgameTradingCallback) {
        for (const [id, ord] of this.pendingSimOrders.entries()) {
            const ask = await this.getBestAsk(ord.tokenId);
            if (ask !== null && ask <= ord.limitPrice) {
                this.pendingSimOrders.delete(id);
                const trade: SmartMoneyTrade = {
                    traderAddress: `Endgame-${ord.coin}`,
                    marketSlug: ord.slug,
                    side: 'BUY',
                    size: ord.shares,
                    price: ord.limitPrice,
                    tokenId: ord.tokenId,
                    conditionId: '',
                    traderName: `Endgame Limit (${ord.coin})`,
                    timestamp: Date.now(),
                    isSmartMoney: false,
                    endDate: new Date(ord.windowEndMs),
                    outcome: ord.outcome,
                    strategy: 'ENDGAME_TRADING',
                };
                console.log(
                    'ENDGAME',
                    `🧪 [DRY RUN LIMIT FILLED] ${ord.coin} ${ord.outcome} @ $${ord.limitPrice.toFixed(3)} (ask $${ask.toFixed(3)})`
                );
                await onTrade(trade, { success: true, orderId: id, simulated: true });
            }
        }
    }

    private async placeLiveLimitOrder(params: {
        tokenId: string;
        price: number;
        shares: number;
        windowEndMs: number;
    }): Promise<{ success: boolean; errorMsg?: string; orderId?: string }> {
        const expirationSec = Math.max(
            Math.floor(Date.now() / 1000) + 10,
            Math.floor(params.windowEndMs / 1000)
        );

        const anyTrading = this.tradingService as any;
        if (typeof anyTrading.createLimitOrder === 'function') {
            return anyTrading.createLimitOrder({
                tokenId: params.tokenId,
                side: 'BUY',
                price: params.price,
                size: params.shares,
                orderType: 'GTD',
                expiration: expirationSec,
            });
        }

        return { success: false, errorMsg: 'Método createLimitOrder não disponível no TradingService' };
    }

    private roundTick(price: number): number {
        return Math.round(price * 100) / 100;
    }

    private normCdf(x: number): number {
        const t = 1 / (1 + 0.2316419 * Math.abs(x));
        const d = 0.3989423 * Math.exp((-x * x) / 2);
        const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
        return x > 0 ? 1 - p : p;
    }

    private computePUp(open: number, spot: number, secondsLeft: number, sigmaPerSec: number): number {
        const sd = sigmaPerSec * Math.sqrt(secondsLeft) * spot;
        if (sd === 0) return spot >= open ? 1 : 0;
        return this.normCdf((spot - open) / sd);
    }

    private async getSigmaPerSec(symbol: BinanceSymbol): Promise<number> {
        const minute = Math.floor(Date.now() / 60000);
        const cached = this.sigmaCache.get(symbol);
        if (cached && cached.minute === minute) return cached.value;

        const k = await this.binanceService.getKLines(symbol, '1m' as any, { limit: 62 });
        if (!k || k.length < 30) return cached?.value ?? NaN;

        const closed = k.slice(0, -1);
        const rets: number[] = [];
        for (let i = 1; i < closed.length; i++) {
            const r = Math.log(Number((closed[i] as any).close) / Number((closed[i - 1] as any).close));
            if (isFinite(r)) rets.push(r);
        }
        if (rets.length < 20) return cached?.value ?? NaN;

        const variancePerMin = rets.slice(-60).reduce((s, r) => s + r * r, 0) / Math.min(rets.length, 60);
        const value = Math.sqrt(variancePerMin / 60);
        this.sigmaCache.set(symbol, { minute, value });
        return value;
    }

    private async getMarketForWindow(
        coin: Coin,
        windowStartMs: number,
        windowEndMs: number
    ): Promise<CachedMarket | null> {
        const cached = this.marketCache.get(coin);
        if (cached && cached.endMs === windowEndMs) return cached;

        const markets = await this.marketService.scanCryptoShortTermMarkets({
            coin,
            duration: '15m',
            minMinutesUntilEnd: 0,
            maxMinutesUntilEnd: 5,
            limit: 1,
            sortBy: 'endDate',
        });

        if (!markets || markets.length === 0) return null;
        const market = markets[0];
        if (!market.conditionId) return null;

        const fullMarket = await this.marketService.getMarket(market.conditionId);
        if (!fullMarket?.tokens) return null;

        this.ensureMarketSubscription(coin, fullMarket, windowEndMs);

        const entry: CachedMarket = { market, fullMarket, startMs: windowStartMs, endMs: windowEndMs };
        this.marketCache.set(coin, entry);
        return entry;
    }

    private async getBestAsk(tokenId: string, maxWsAgeMs = 5000): Promise<number | null> {
        const now = Date.now();
        this.lastAskError = null;

        const wsBook = this.realtimeService.getBook(tokenId);
        if (!wsBook) {
            this.lastWsDiag = 'no_book';
        } else {
            const ageMs = now - wsBook.timestamp;
            const asksLen = Array.isArray(wsBook.asks) ? wsBook.asks.length : 0;
            const topAsk = asksLen > 0 ? Number(wsBook.asks[0]?.price) : NaN;
            this.lastWsDiag = `asks=${asksLen} top=${Number.isFinite(topAsk) ? topAsk.toFixed(3) : 'NaN'} age=${ageMs}ms`;

            if (asksLen > 0 && ageMs <= maxWsAgeMs && Number.isFinite(topAsk) && topAsk > 0 && topAsk < 1) {
                this.lastAskSource = 'WS';
                this.lastAskAgeMs = ageMs;
                return topAsk;
            }
        }

        try {
            const book = await this.marketService.getTokenOrderbook(tokenId);
            const restAsk = Number(book?.asks?.[0]?.price);
            if (Number.isFinite(restAsk) && restAsk > 0 && restAsk < 1) {
                this.lastAskSource = 'REST';
                this.lastAskAgeMs = null;
                return restAsk;
            }
            this.lastAskSource = 'REST_EMPTY';
            this.lastAskAgeMs = null;
            return null;
        } catch (err) {
            this.lastAskSource = 'REST_ERR';
            this.lastAskAgeMs = null;
            this.lastAskError = (err as Error)?.message ?? String(err);
            return null;
        }
    }

    private ensureMarketSubscription(coin: Coin, fullMarket: any, windowEndMs: number) {
        const existing = this.marketSubs.get(coin);
        if (existing && existing.endMs === windowEndMs) return;

        if (existing) {
            try {
                existing.sub?.unsubscribe?.();
            } catch {
                // Ignora falha ao limpar subscrição anterior
            }
            this.marketSubs.delete(coin);
        }

        const tokenIds = (fullMarket.tokens || [])
            .map((t: any) => t?.tokenId)
            .filter((id: any) => typeof id === 'string' && id.length > 0);

        if (tokenIds.length === 0) return;

        const sub = this.realtimeService.subscribeMarkets(tokenIds, {
            onError: (err) => {
                console.log('WARN', `⚠️ [ENDGAME WS] Erro nos tokens de ${coin}: ${err.message}`);
            },
        });

        this.marketSubs.set(coin, { endMs: windowEndMs, sub });
    }

    private clearAllMarketSubscriptions() {
        for (const [coin, entry] of this.marketSubs.entries()) {
            try {
                entry.sub?.unsubscribe?.();
            } catch {
                // Ignora falha ao cancelar subscrição no stop
            }
            this.marketSubs.delete(coin);
        }
    }

    private logEndgameSkip(coin: Coin, reason: string, details: string) {
        const now = Date.now();
        const key = `${coin}:${reason}`;
        if (now - (this.lastEndgameSkipLog.get(key) ?? 0) < 12_000) return;
        this.lastEndgameSkipLog.set(key, now);
        console.log('ENDGAME', `⏭️ [${coin}] skip=${reason} | ${details}`);
    }

    private logEndgameEval(coin: Coin, details: string) {
        const now = Date.now();
        if (now - (this.lastEndgameEvalLog.get(coin) ?? 0) < 8_000) return;
        this.lastEndgameEvalLog.set(coin, now);
        console.log('ENDGAME', `🔎 [${coin}] ${details}`);
    }
}