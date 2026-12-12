import { GammaMarket, MarketSearchParams } from '../clients/gamma-api.js';
import { SmartMoneyTrade } from './smart-money-service.js';

export interface LongTermEndgameConfig {
    enabled: boolean;
    dryRun?: boolean;
    scanIntervalMs?: number;      // ex.: 5 * 60 * 1000 (5 min)
    minHoursUntilEnd?: number;    // ex.: 6 (evita mercados já em resolução/disputa)
    maxDaysUntilEnd?: number;     // ex.: 7 (evita prender capital durante meses)
    minPrice?: number;            // ex.: 0.82
    maxPrice?: number;            // ex.: 0.92
    maxSpread?: number;           // ex.: 0.025
    minVolumeUsd?: number;        // ex.: 15000
    maxPages?: number;            // ex.: 3 (3 x 100 mercados por volume24hr)
    maxOpenPositions?: number;    // ex.: 5
    tradeSizeUsd?: number;        // ex.: 5
    excludeShortTermCrypto?: boolean; // ex.: true para não sobrepor ao Endgame de 15m
}

export type LongTermEndgameCallback = (trade: SmartMoneyTrade, result: any) => Promise<void> | void;

export interface GammaApiClientLike {
    getMarkets: (params?: MarketSearchParams) => Promise<GammaMarket[]>;
}

export interface OrderbookServiceLike {
    getBestBidPrice: (tokenId: string) => Promise<number | null>;
    getBestAskPrice?: (tokenId: string) => Promise<number | null>;
    getOrderBook?: (tokenId: string) => Promise<{
        bids?: Array<{ price: string | number; size: string | number }>;
        asks?: Array<{ price: string | number; size: string | number }>;
    } | null>;
}

export class LongTermEndgameService {
    private timer: NodeJS.Timeout | null = null;
    private isScanning = false;
    private seenOutcomeKeys = new Set<string>();

    constructor(
        private readonly gammaApiClient: GammaApiClientLike,
        private readonly orderbookService: OrderbookServiceLike
    ) { }

    public start(
        config: LongTermEndgameConfig,
        callbacks: {
            onTrade: LongTermEndgameCallback;
            hasActivePosition?: (marketSlug: string) => boolean;
            getActivePositionCount?: () => number;
            isCanTrade?: () => boolean;
        }
    ): { unsubscribe: () => void } | null {
        if (!config.enabled) {
            console.log('LONG_TERM_ENDGAME', 'Serviço desativado.');
            return null;
        }

        if (this.timer) {
            console.warn('LONG_TERM_ENDGAME', '⚠️ Scanner já está em execução.');
            return { unsubscribe: () => this.stop() };
        }

        const intervalMs = config.scanIntervalMs ?? 5 * 60 * 1000;
        const minHours = config.minHoursUntilEnd ?? 6;
        const maxDays = config.maxDaysUntilEnd ?? 7;
        const minPrice = config.minPrice ?? 0.82;
        const maxPrice = config.maxPrice ?? 0.92;

        console.log(
            'LONG_TERM_ENDGAME',
            `🚀 Iniciado | janela ${minHours}h–${maxDays}d | preço $${minPrice.toFixed(2)}–$${maxPrice.toFixed(2)} | intervalo ${Math.round(intervalMs / 1000)}s | dryRun=${config.dryRun ?? true}`
        );

        void this.runScan(config, callbacks);
        this.timer = setInterval(() => {
            void this.runScan(config, callbacks);
        }, intervalMs);

        return {
            unsubscribe: () => this.stop(),
        };
    }

    public stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
            console.log('LONG_TERM_ENDGAME', '🛑 Serviço parado.');
        }
    }

    public async runScan(
        config: LongTermEndgameConfig,
        callbacks: {
            onTrade: LongTermEndgameCallback;
            hasActivePosition?: (marketSlug: string) => boolean;
            getActivePositionCount?: () => number;
            isCanTrade?: () => boolean;
        }
    ): Promise<void> {
        if (this.isScanning) return;
        this.isScanning = true;

        try {
            if (callbacks.isCanTrade && !callbacks.isCanTrade()) {
                console.log('LONG_TERM_ENDGAME', '⏸️ Scan ignorado: isCanTrade() devolveu false.');
                return;
            }

            const maxOpenPositions = config.maxOpenPositions ?? 5;
            const currentOpen = callbacks.getActivePositionCount?.() ?? 0;
            if (currentOpen >= maxOpenPositions) {
                console.log('LONG_TERM_ENDGAME', `⏸️ Scan ignorado: limite de posições atingido (${currentOpen}/${maxOpenPositions}).`);
                return;
            }

            const minHoursUntilEnd = config.minHoursUntilEnd ?? 6;
            const maxDaysUntilEnd = config.maxDaysUntilEnd ?? 7;
            const minPrice = config.minPrice ?? 0.82;
            const maxPrice = config.maxPrice ?? 0.92;
            const maxSpread = config.maxSpread ?? 0.025;
            const minVolumeUsd = config.minVolumeUsd ?? 15000;
            const tradeSizeUsd = config.tradeSizeUsd ?? 5;
            const excludeShortTermCrypto = config.excludeShortTermCrypto ?? true;
            const isDryRun = config.dryRun ?? true;

            console.log('LONG_TERM_ENDGAME', '🔍 A pesquisar mercados de longa duração...');
            const markets = await this.fetchCandidateMarkets(config.maxPages ?? 3);

            const nowMs = Date.now();
            const minEndMs = nowMs + minHoursUntilEnd * 60 * 60 * 1000;
            const maxEndMs = nowMs + maxDaysUntilEnd * 24 * 60 * 60 * 1000;

            let activeCount = currentOpen;
            let inWindowCount = 0;
            let booksCheckedCount = 0;
            let signalsEmitted = 0;

            for (const market of markets) {
                if (activeCount >= maxOpenPositions) break;

                const slug = market.slug;
                if (!slug || market.closed || market.active === false) continue;

                if (excludeShortTermCrypto && this.isShortTermCrypto(slug, market.question)) {
                    continue;
                }

                if (!market.endDate) continue;
                const endMs = new Date(market.endDate as string | Date).getTime();
                if (!Number.isFinite(endMs) || endMs < minEndMs || endMs > maxEndMs) {
                    continue;
                }

                const anyMarket = market as any;
                const volume = Number(anyMarket.volumeNum ?? anyMarket.volume ?? anyMarket.volume24hr ?? 0);
                if (!Number.isFinite(volume) || volume < minVolumeUsd) continue;

                if (callbacks.hasActivePosition?.(slug)) continue;

                inWindowCount++;

                const outcomes = this.parseStringArray(anyMarket.outcomes);
                const tokenIds = this.parseStringArray(anyMarket.clobTokenIds);
                if (tokenIds.length === 0) continue;

                for (let i = 0; i < tokenIds.length; i++) {
                    const tokenId = tokenIds[i];
                    const outcome = outcomes[i] ?? `Outcome ${i}`;
                    if (!tokenId) continue;

                    const seenKey = `${slug}:${outcome.toLowerCase()}`;
                    if (this.seenOutcomeKeys.has(seenKey)) continue;

                    booksCheckedCount++;
                    const book = await this.getBookPrices(tokenId);
                    if (!book || book.bestAsk === null || book.bestBid === null) continue;

                    const { bestBid, bestAsk } = book;
                    if (bestAsk < minPrice || bestAsk > maxPrice) continue;

                    const spread = Number((bestAsk - bestBid).toFixed(4));
                    if (spread < 0 || spread > maxSpread) continue;

                    const shares = Math.floor((tradeSizeUsd / bestAsk) * 100) / 100;
                    if (shares <= 0) continue;

                    const syntheticTrade: SmartMoneyTrade = {
                        traderAddress: `LongTermEndgame-${slug}`,
                        marketSlug: slug,
                        side: 'BUY',
                        size: shares,
                        price: bestAsk,
                        tokenId,
                        conditionId: market.conditionId,
                        traderName: `LongTerm Endgame (${outcome})`,
                        timestamp: Date.now(),
                        isSmartMoney: false,
                        endDate: new Date(endMs),
                        outcome,
                        strategy: 'LONG_TERM_ENDGAME',
                    };

                    this.seenOutcomeKeys.add(seenKey);
                    activeCount++;
                    signalsEmitted++;

                    const hoursLeft = ((endMs - nowMs) / (1000 * 60 * 60)).toFixed(1);
                    console.log(
                        'LONG_TERM_ENDGAME',
                        `🎯 ${isDryRun ? '[DRY RUN] ' : ''}${slug} (${outcome}) | ask=$${bestAsk.toFixed(3)} bid=$${bestBid.toFixed(3)} spread=${spread.toFixed(3)} | ${shares} sh | fecha em ${hoursLeft}h`
                    );

                    await callbacks.onTrade(syntheticTrade, {
                        success: true,
                        orderId: isDryRun ? `dry_lt_endgame_${Date.now()}` : undefined,
                        simulated: isDryRun,
                    });

                    break;
                }
            }

            console.log(
                'LONG_TERM_ENDGAME',
                `📊 Scan concluído: ${markets.length} mercados lidos | ${inWindowCount} na janela/volume | ${booksCheckedCount} livros consultados | ${signalsEmitted} sinal(is).`
            );
        } catch (err) {
            console.error('LONG_TERM_ENDGAME', `❌ Erro no scan: ${(err as Error).message}`);
        } finally {
            this.isScanning = false;
        }
    }

    private async fetchCandidateMarkets(maxPages: number): Promise<GammaMarket[]> {
        const pageSize = 100;
        const all: GammaMarket[] = [];

        for (let page = 0; page < maxPages; page++) {
            const batch = await this.gammaApiClient.getMarkets({
                active: true,
                closed: false,
                limit: pageSize,
                offset: page * pageSize,
                order: 'volume24hr',
                ascending: false,
            });

            all.push(...batch);
            if (batch.length < pageSize) break;
        }

        return Array.from(
            new Map(all.map((m) => [m.conditionId || m.slug || (m as any).id, m])).values()
        );
    }

    private async getBookPrices(
        tokenId: string
    ): Promise<{ bestBid: number | null; bestAsk: number | null } | null> {
        try {
            let bestBid: number | null = null;
            let bestAsk: number | null = null;

            if (typeof this.orderbookService.getBestBidPrice === 'function') {
                const bid = await this.orderbookService.getBestBidPrice(tokenId);
                if (typeof bid === 'number' && Number.isFinite(bid) && bid > 0 && bid < 1) {
                    bestBid = bid;
                }
            }

            if (typeof this.orderbookService.getBestAskPrice === 'function') {
                const ask = await this.orderbookService.getBestAskPrice(tokenId);
                if (typeof ask === 'number' && Number.isFinite(ask) && ask > 0 && ask < 1) {
                    bestAsk = ask;
                }
            } else if (typeof this.orderbookService.getOrderBook === 'function') {
                const book = await this.orderbookService.getOrderBook(tokenId);
                const topAsk = Number(book?.asks?.[0]?.price);
                const topBid = Number(book?.bids?.[0]?.price);
                if (Number.isFinite(topAsk) && topAsk > 0 && topAsk < 1) bestAsk = topAsk;
                if (bestBid === null && Number.isFinite(topBid) && topBid > 0 && topBid < 1) bestBid = topBid;
            }

            return { bestBid, bestAsk };
        } catch {
            return null;
        }
    }

    private parseStringArray(raw: unknown): string[] {
        if (Array.isArray(raw)) {
            return raw.map((v) => String(v ?? '').trim()).filter(Boolean);
        }
        if (typeof raw === 'string' && raw.trim()) {
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    return parsed.map((v) => String(v ?? '').trim()).filter(Boolean);
                }
            } catch {
                return [];
            }
        }
        return [];
    }

    private isShortTermCrypto(slug: string, question = ''): boolean {
        const s = slug.toLowerCase();
        const q = question.toLowerCase();
        return (
            /-(5m|15m|1h|4h)-\d+/.test(s) ||
            s.includes('up-or-down') ||
            /\b(btc|eth|sol|bitcoin|ethereum|solana)\b/.test(s) ||
            /\b(bitcoin|ethereum|solana)\b/.test(q)
        );
    }
}