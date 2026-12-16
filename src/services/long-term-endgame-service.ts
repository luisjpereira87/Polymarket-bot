import { GammaApiClient, GammaMarket } from '../clients/gamma-api.js';
import { OrderbookService } from './orderbook-service.js';
import { SmartMoneyTrade } from './smart-money-service.js';
import { TradingService } from './trading-service.js';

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
    excludeSports?: boolean; 
}

export type LongTermEndgameCallback = (trade: SmartMoneyTrade, result: any) => Promise<void> | void;


export class LongTermEndgameService {
    private timer: NodeJS.Timeout | null = null;
    private isScanning = false;
    private seenOutcomeKeys = new Set<string>();

    constructor(
        private readonly gammaApiClient: GammaApiClient,
        private readonly orderbookService: OrderbookService,
        private readonly tradingService: TradingService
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
            const excludeSports = config.excludeSports ?? true;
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

            let noBookCount = 0;
            let belowMinCount = 0;
            let aboveMaxCount = 0;
            let wideSpreadCount = 0;
            const nearMisses: string[] = [];

            for (const market of markets) {
                if (activeCount >= maxOpenPositions) break;

                const slug = market.slug;
                if (!slug || market.closed || market.active === false) continue;

                if (excludeShortTermCrypto && this.isShortTermCrypto(slug, market.question)) {
                    continue;
                }

                if (excludeSports && this.isSportsOrMatchMarket(slug, market.question, market.tags ?? [], market)) {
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
                    if (!book || book.bestAsk === null || book.bestBid === null) {
                        noBookCount++;
                        continue;
                    }

                    const { bestBid, bestAsk } = book;
                    const spread = Number((bestAsk - bestBid).toFixed(4));

                    if (bestAsk < minPrice) {
                        belowMinCount++;
                        if (bestAsk >= minPrice - 0.05 && nearMisses.length < 5) {
                            nearMisses.push(`${slug}[${outcome}] ask=$${bestAsk.toFixed(3)} spr=${spread.toFixed(3)}`);
                        }
                        continue;
                    }

                    if (bestAsk > maxPrice) {
                        aboveMaxCount++;
                        if (bestAsk <= maxPrice + 0.04 && nearMisses.length < 5) {
                            nearMisses.push(`${slug}[${outcome}] ask=$${bestAsk.toFixed(3)} spr=${spread.toFixed(3)}`);
                        }
                        continue;
                    }

                    if (spread < 0 || spread > maxSpread) {
                        wideSpreadCount++;
                        if (nearMisses.length < 5) {
                            nearMisses.push(`${slug}[${outcome}] ask=$${bestAsk.toFixed(3)} spr=${spread.toFixed(3)}`);
                        }
                        continue;
                    }

                    const limitPrice = this.roundTick(Math.min(maxPrice, bestAsk + 0.005));
                    const shares = Math.floor((tradeSizeUsd / bestAsk) * 100) / 100;
                    if (shares <= 0) continue;

                    // Na CLOB da Polymarket em LIVE, ordens abaixo de 5 shares ou ~$1 podem ser rejeitadas
                    if (!isDryRun && (shares < 5 || shares * limitPrice < 1.0)) {
                        continue;
                    }

                    const syntheticTrade: SmartMoneyTrade = {
                        traderAddress: `LongTermEndgame-${slug}`,
                        marketSlug: slug,
                        side: 'BUY',
                        size: shares,
                        price: limitPrice,
                        tokenId,
                        conditionId: market.conditionId,
                        traderName: `LongTerm Endgame (${outcome})`,
                        timestamp: Date.now(),
                        isSmartMoney: false,
                        endDate: new Date(endMs),
                        outcome,
                        strategy: 'LONG_TERM_ENDGAME',
                    };

                    let orderResult: any = {
                        success: true,
                        orderId: `dry_lt_endgame_${Date.now()}`,
                        simulated: true,
                    };

                    if (!isDryRun) {
                        orderResult = await this.placeLiveOrder({
                            tokenId,
                            price: limitPrice,
                            shares,
                        });

                        if (!orderResult?.success) {
                            console.warn(
                                'LONG_TERM_ENDGAME',
                                `⚠️ [LIVE] Falha na ordem em ${slug} (${outcome}): ${orderResult?.errorMsg ?? 'erro desconhecido'}`
                            );
                            continue;
                        }
                    }

                    this.seenOutcomeKeys.add(seenKey);
                    activeCount++;
                    signalsEmitted++;

                    const hoursLeft = ((endMs - nowMs) / (1000 * 60 * 60)).toFixed(1);
                    console.log(
                        'LONG_TERM_ENDGAME',
                        `🎯 ${isDryRun ? '[DRY RUN] ' : '🟢 [LIVE] '}${slug} (${outcome}) | ask=$${bestAsk.toFixed(3)} lim=$${limitPrice.toFixed(3)} spread=${spread.toFixed(3)} | ${shares} sh | fecha em ${hoursLeft}h`
                    );

                    await callbacks.onTrade(syntheticTrade, orderResult);
                    break;
                }
            }

            console.log(
                'LONG_TERM_ENDGAME',
                `📊 Scan concluído: ${markets.length} mercados lidos | ${inWindowCount} na janela/volume | ${booksCheckedCount} livros consultados | ${signalsEmitted} sinal(is).`
            );

            if (booksCheckedCount > 0 && signalsEmitted === 0) {
                const nearStr = nearMisses.length > 0 ? ` | Próximos: ${nearMisses.join(' ; ')}` : '';
                console.log(
                    'LONG_TERM_ENDGAME',
                    `🔎 Motivos (66/n livros): semLivro=${noBookCount}, <$${minPrice.toFixed(2)}=${belowMinCount}, >$${maxPrice.toFixed(2)}=${aboveMaxCount}, spread>${maxSpread}=${wideSpreadCount}${nearStr}`
                );
            }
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


            const bid = Number(await this.orderbookService.getBestBidPrice(tokenId));
            if (Number.isFinite(bid) && bid > 0 && bid < 1) {
                bestBid = bid;
            }

            const ask = Number(await this.orderbookService.getBestAskPrice(tokenId));
            if (Number.isFinite(ask) && ask > 0 && ask < 1) {
                bestAsk = ask;
            }

            if (bestBid === null && bestAsk === null) {
                return null;
            }

            return { bestBid, bestAsk };
        } catch (err) {
            console.warn(
                'LONG_TERM_ENDGAME',
                `⚠️ Erro ao obter preços do livro para ${tokenId.slice(-8)}: ${(err as Error).message}`
            );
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

    private isSportsOrMatchMarket(
        slug: string,
        question = '',
        tags: string[] = [],
        market?: any
    ): boolean {
        const s = String(slug || '').toLowerCase();
        const q = String(question || '').toLowerCase();
        const joinedTags = tags.join(' ').toLowerCase();

        // 1. Sinais explícitos da Gamma API (quando o objeto market é passado)
        if (market) {
            const feeType = String(market.feeType || '').toLowerCase();
            const sportsMarketType = String(market.sportsMarketType || '').toLowerCase();
            const event = Array.isArray(market.events) ? market.events[0] : undefined;
            const seriesSlug = String(event?.seriesSlug || '').toLowerCase();

            if (
                Boolean(sportsMarketType) ||
                Boolean(market.gameStartTime) ||
                Boolean(event?.gameId) ||
                Boolean(market.marketMetadata?.opticOddsFixtureId) ||
                feeType.includes('sport') ||
                /\b(copa|cup|league|liga|serie|bundesliga|champions|nba|nfl|mlb|nhl|atp|wta|ufc)\b/.test(seriesSlug)
            ) {
                return true;
            }
        }

        // 2. Prefixos de ligas, taças e modalidades
        if (
            /^(wta|atp|itf|cs2|lol|dota2|nba|nhl|nfl|mlb|wnba|ncaa|fiba|euroleague|ucl|uel|uecl|epl|efl|facup|laliga|cdr|seriea|coppa|bundesliga|dfb|ligue1|mls|eredivisie|ligaportugal|ufc|mma|boxing|cricket|rugby|f1|motogp|crint)-/i.test(
                s
            )
        ) {
            return true;
        }

        // 3. Padrão típico da Polymarket para confrontos desportivos com data: <comp>-<teamA>-<teamB>-YYYY-MM-DD
        if (/^[a-z0-9]{2,12}-[a-z0-9]{2,6}-[a-z0-9]{2,6}-\d{4}-\d{2}-\d{2}(-|$)/i.test(s)) {
            return true;
        }

        // 4. Confrontos diretos com "vs" ou regras de tempo regulamentar no texto
        if (
            /(^|-)vs(-|$)/i.test(s) ||
            /\bvs\.?\b/i.test(q) ||
            /\b(90 minutes of regular play|overtime|penalty shootout|clean sheet|both teams to score)\b/i.test(q)
        ) {
            return true;
        }

        // 5. Tags
        return /\b(sports?|basketball|football|soccer|tennis|esports?|cricket|rugby|mma|ufc|boxing|hockey|baseball)\b/.test(
            joinedTags
        );
    }

    private async placeLiveOrder(params: {
        tokenId: string;
        price: number;
        shares: number;
    }): Promise<{ success: boolean; errorMsg?: string; orderId?: string }> {
        const anyTrading = this.tradingService as any;

        if (typeof anyTrading.createMarketOrder === 'function') {
            return anyTrading.createMarketOrder({
                tokenId: params.tokenId,
                side: 'BUY',
                amount: params.shares,
                price: params.price,
                orderType: 'FAK',
            });
        }

        if (typeof anyTrading.createLimitOrder === 'function') {
            return anyTrading.createLimitOrder({
                tokenId: params.tokenId,
                side: 'BUY',
                price: params.price,
                size: params.shares,
                orderType: 'FAK',
            });
        }

        return { success: false, errorMsg: 'Método de execução não disponível no TradingService' };
    }

    private roundTick(price: number): number {
        return Math.round(price * 100) / 100;
    }

}