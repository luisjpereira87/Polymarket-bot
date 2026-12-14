import { GammaMarket, MarketSearchParams } from "../clients/gamma-api";
import { SmartMoneyTrade } from "./smart-money-service";

export interface PassiveMarketCandidate {
  slug: string;
  question: string;
  conditionId?: string;
  yesTokenId?: string;
  noTokenId?: string;
  bestBid: number;
  bestAsk: number;
  midpoint: number;
  initialMidpoint: number;
  spread: number;
  spreadPct: number;
  midDelta: number;
  stabilityScore: number;
  liquidity: number;
  volume24h: number;
  endDate?: Date;
  seenCount: number;
}

export interface PassiveScannerOptions {
  intervalMs?: number;
  minSpread?: number;
  maxSpread?: number;
  minLiquidity?: number;
  minHoursToClose?: number;
  maxHoursToClose?: number;
  minPrice?: number;
  maxPrice?: number;
  topN?: number;
  verifyTopWithOrderbook?: boolean;
  onCandidatesUpdated?: (candidates: PassiveMarketCandidate[]) => void;
}

interface MidpointHistoryEntry {
  midpoint: number;
  initialMidpoint: number;
  updatedAt: number;
  seenCount: number;
}

export class PassiveMarketMakingService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private isScanning = false;
  private history = new Map<string, MidpointHistoryEntry>();

  constructor(
    private readonly gammaApiClient: {
      getMarkets: (params?: MarketSearchParams) => Promise<GammaMarket[]>;
    },
    private readonly orderbookService?: {
      getBestBidPrice: (tokenId: string) => Promise<number | null>;
      getBestAskPrice?: (tokenId: string) => Promise<number | null>;
    }
  ) { }

  startScanner(options: PassiveScannerOptions = {}): void {
    if (this.timer) {
      console.warn('[PassiveMMService] ⚠️ Scanner já está em execução.');
      return;
    }

    const intervalMs = options.intervalMs ?? 2 * 60 * 1000;
    console.log(`[PassiveMMService] 🚀 Scanner iniciado (intervalo: ${Math.round(intervalMs / 1000)}s, modo: LOG ONLY)`);

    void this.runScan(options);
    this.timer = setInterval(() => {
      void this.runScan(options);
    }, intervalMs);
  }

  stopScanner(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.log('[PassiveMMService] 🛑 Scanner parado.');
    }
  }

  getTrackedHistorySize(): number {
    return this.history.size;
  }

  async runScan(options: PassiveScannerOptions = {}): Promise<PassiveMarketCandidate[]> {
    if (this.isScanning) return [];
    this.isScanning = true;

    const minSpread = options.minSpread ?? 0.03;
    const maxSpread = options.maxSpread ?? 0.12;
    const minLiquidity = options.minLiquidity ?? 2000;
    const minHoursToClose = options.minHoursToClose ?? 24;
    const maxHoursToClose = options.maxHoursToClose ?? 168;
    const minPrice = options.minPrice ?? 0.15;
    const maxPrice = options.maxPrice ?? 0.85;
    const topN = options.topN ?? 10;
    const verifyTopWithOrderbook = options.verifyTopWithOrderbook ?? true;

    try {
      const markets = await this.fetchMarkets();
      const minCloseTimestamp = Date.now() + minHoursToClose * 60 * 60 * 1000;
      const maxCloseTimestamp = Date.now() + maxHoursToClose * 60 * 60 * 1000;
      const candidates: PassiveMarketCandidate[] = [];

      const stats = {
        totalFetched: markets.length,
        inactiveOrClosed: 0,
        crypto: 0,
        sportsOrLive: 0,
        closingSoon: 0,
        closingTooFar: 0,
        lowLiquidity: 0,
        missingBidAsk: 0,
        extremePrice: 0,
        spreadTooTight: 0,
        spreadTooWide: 0,
        matched: 0,
      };

      for (const market of markets) {
        const slug = market.slug;
        if (!slug || market.closed || market.active === false) {
          stats.inactiveOrClosed++;
          continue;
        }

        if (this.isCryptoMarketSlug(slug, market.question, market.tags ?? [])) {
          stats.crypto++;
          continue;
        }

        if (this.isSportsOrMatchMarket(slug, market.question, market.tags ?? [], market)) {
          stats.sportsOrLive++;
          continue;
        }

        if (!market.endDate) {
          stats.closingTooFar++;
          continue;
        }

        const endMs = new Date(market.endDate).getTime();
        if (!Number.isFinite(endMs) || endMs <= 0 || endMs < minCloseTimestamp) {
          stats.closingSoon++;
          continue;
        }
        if (endMs > maxCloseTimestamp) {
          stats.closingTooFar++;
          continue;
        }

        const liquidity = Number(market.liquidity ?? 0);
        if (liquidity < minLiquidity) {
          stats.lowLiquidity++;
          continue;
        }

        const bestBid = Number(market.bestBid ?? 0);
        const bestAsk = Number(market.bestAsk ?? 0);

        if (bestBid <= 0 || bestAsk <= 0 || bestAsk <= bestBid) {
          stats.missingBidAsk++;
          continue;
        }

        if (bestBid < minPrice || bestAsk > maxPrice) {
          stats.extremePrice++;
          continue;
        }

        const spread = Number((bestAsk - bestBid).toFixed(4));
        if (spread < minSpread) {
          stats.spreadTooTight++;
          continue;
        }
        if (spread > maxSpread) {
          stats.spreadTooWide++;
          continue;
        }

        const midpoint = Number(((bestBid + bestAsk) / 2).toFixed(4));
        const prev = this.history.get(slug);
        const midDelta = prev ? Number(Math.abs(midpoint - prev.midpoint).toFixed(4)) : 0;
        const initialMidpoint = prev ? prev.initialMidpoint : midpoint;
        const seenCount = (prev?.seenCount ?? 0) + 1;

        this.history.set(slug, {
          midpoint,
          initialMidpoint,
          updatedAt: Date.now(),
          seenCount,
        });

        const spreadPct = Number(((spread / midpoint) * 100).toFixed(2));
        const stabilityScore = Number((spread - midDelta * 2 + Math.min(seenCount, 10) * 0.001).toFixed(4));
        const tokenIds = Array.isArray(market.clobTokenIds) ? market.clobTokenIds : [];

        candidates.push({
          slug,
          question: market.question || slug,
          conditionId: market.conditionId,
          yesTokenId: tokenIds[0],
          noTokenId: tokenIds[1],
          bestBid,
          bestAsk,
          midpoint,
          initialMidpoint,
          spread,
          spreadPct,
          midDelta,
          stabilityScore,
          liquidity,
          volume24h: Number(market.volume24hr ?? 0),
          endDate: market.endDate,
          seenCount,
        });

        stats.matched++;
      }

      console.log('[PassiveMMService] 🔎 Diagnóstico:', stats);

      candidates.sort((a, b) => b.stabilityScore - a.stabilityScore);
      const top = candidates.slice(0, topN);

      if (verifyTopWithOrderbook && this.orderbookService?.getBestBidPrice && this.orderbookService?.getBestAskPrice) {
        for (const item of top.slice(0, 5)) {
          if (!item.yesTokenId) continue;
          try {
            const [liveBid, liveAsk] = await Promise.all([
              this.orderbookService.getBestBidPrice(item.yesTokenId),
              this.orderbookService.getBestAskPrice(item.yesTokenId),
            ]);
            if (liveBid !== null && liveAsk !== null && liveAsk > liveBid) {
              item.bestBid = liveBid;
              item.bestAsk = liveAsk;
              item.midpoint = Number(((liveBid + liveAsk) / 2).toFixed(4));
              item.spread = Number((liveAsk - liveBid).toFixed(4));
              item.spreadPct = Number(((item.spread / item.midpoint) * 100).toFixed(2));
            }
          } catch {
            // Mantém valores da Gamma API se o CLOB falhar pontualmente
          }
        }
      }

      this.logSummary(candidates.length, top);
      options.onCandidatesUpdated?.(top);
      return top;
    } catch (err) {
      console.error('[PassiveMMService] ❌ Erro durante scan de mercados:', err);
      return [];
    } finally {
      this.isScanning = false;
    }
  }

  private async fetchMarkets(): Promise<GammaMarket[]> {
    const pageSize = 100;
    const pages = 4;
    const all: GammaMarket[] = [];

    for (let page = 0; page < pages; page++) {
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
      new Map(all.map((m) => [m.conditionId || m.slug || m.id, m])).values()
    );
  }

  private logSummary(totalMatched: number, top: PassiveMarketCandidate[]): void {
    console.log(`[PassiveMMService] 📊 Scan concluído: ${totalMatched} candidatos | Top ${top.length}:`);
    for (const c of top) {
      console.log(
        `  • [${c.seenCount}x] ${c.slug} | Bid: $${c.bestBid.toFixed(3)} | Ask: $${c.bestAsk.toFixed(3)} | Diff: $${c.spread.toFixed(3)} (${c.spreadPct}%) | ΔMid: $${c.midDelta.toFixed(3)} | Vol24h: $${Math.round(c.volume24h)} | Liq: $${Math.round(c.liquidity)}`
      );
    }
  }

  private isCryptoMarketSlug(slug: string, question = '', tags: string[] = []): boolean {
    const s = slug.toLowerCase();
    const q = question.toLowerCase();
    const joinedTags = tags.join(' ').toLowerCase();

    if (/-(5m|15m|1h|4h)-\d+/.test(s) || s.includes('up-or-down')) return true;

    const cryptoSlugPatterns = [
      /\b(btc|eth|sol|xrp|ada|doge|avax|link|dot|ltc|sui|bnb|matic|pol|arb|op|tia|sei|near|apt|ton)\b/,
      /\b(bitcoin|ethereum|solana|ripple|cardano|dogecoin|avalanche|chainlink|polkadot|litecoin|binance)\b/,
    ];

    return cryptoSlugPatterns.some((rx) => rx.test(s)) || /\bcrypto\b/.test(joinedTags) || /\bcrypto\b/.test(q);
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
}

export interface WsBookCacheEntry {
  bestBid?: number;
  bestAsk?: number;
  updatedAt: number;
}

export interface OrphanClosedEvent {
  slug: string;
  outcome: 'Yes' | 'No';
  tokenId: string;
  shares: number;
  avgEntryPrice: number;
  exitPrice: number;
  costUsd: number;
  payoutUsd: number;
  netProfit: number;
  txHash?: string;
}

export interface PassiveQuotingConfig {
  enabled: boolean;
  dryRun?: boolean;
  checkIntervalMs?: number;
  maxActiveMarkets?: number;
  maxInventoryUsdPerSide?: number;
  minSeenCount?: number;
  maxTotalDrift?: number;
  maxAdverseMoveToCancel?: number;
  maxOrphanAgeMs?: number;
  minQuotePrice?: number;
  maxQuotePrice?: number;
  minOrderShares?: number;
  minOrderUsd?: number;
  maxCombinedPrice?: number;
  wsMarketUrl?: string;
  wsMaxStaleMs?: number;
  orphanTakeProfitEnabled?: boolean;
  orphanStopLossEnabled?: boolean;
  orphanTakeProfitAfterMs?: number;
  orphanMinProfitPct?: number;
  orphanCheckIntervalMs?: number;
  stopLossBeforeResolutionMs?: number;
  orphanStopLossPct?: number;
  onOrphanClosed?: (event: OrphanClosedEvent) => Promise<void> | void;
  amount: () => number;
  isCanTrade?: () => boolean;
  positions?: () => Map<string, unknown> | null;
  availableCash?: () => number;
  onReserveCash?: (amountUsd: number) => void;
  onReleaseCash?: (amountUsd: number) => void;
  maxUnhedgedShares?: number;
}

export interface PassivePairMergeEvent {
  slug: string;
  conditionId?: string;
  question?: string;
  yesTokenId?: string;
  noTokenId?: string;
  matchedShares: number;
  avgYesPrice: number;
  avgNoPrice: number;
  pairCostUsd: number;
  payoutUsd: number;
  realizedPnlUsd: number;
  isDryRun: boolean;
}

export interface PassiveQuotingCallbacks {
  onTrade?: (
    trade: any,
    result: { success: boolean; errorMsg?: string }
  ) => Promise<void> | void;
  onPairMerged?: (event: PassivePairMergeEvent) => Promise<void> | void;
}

export interface DryRunQuoteOrder {
  id: string;
  orderId?: string;
  slug: string;
  conditionId?: string;
  question?: string;
  endDate?: Date;
  side: 'BUY_YES' | 'BUY_NO';
  outcome: 'Yes' | 'No';
  tokenId: string;
  price: number;
  sizeUsd: number;
  shares: number;
  createdAt: number;
  status: 'OPEN' | 'FILLED' | 'CANCELLED';
  filledAt?: number;
  cancelReason?: string;
}

export interface PassiveMarketInventory {
  slug: string;
  conditionId?: string;
  yesTokenId?: string;
  noTokenId?: string;
  yesShares: number;
  noShares: number;
  yesCostUsd: number;
  noCostUsd: number;
  yesOpenedAt?: number;
  noOpenedAt?: number;
  completedPairs: number;
  realizedPairPnlUsd: number;
}

export class PassiveQuotingEngine {
  private timer: NodeJS.Timeout | null = null;
  private orphanTimer: NodeJS.Timeout | null = null;
  private isTicking = false;
  private isCheckingOrphans = false;
  private closingOrphans = new Set<string>();
  private candidates = new Map<string, PassiveMarketCandidate>();
  private orders = new Map<string, DryRunQuoteOrder>();
  private inventories = new Map<string, PassiveMarketInventory>();
  private orderSeq = 0;

  private ws: WebSocket | null = null;
  private wsReconnectTimer: NodeJS.Timeout | null = null;
  private wsPingTimer: NodeJS.Timeout | null = null;
  private subscribedAssets = new Set<string>();
  private bookCache = new Map<string, WsBookCacheEntry>();
  private evaluatingOrderIds = new Set<string>();
  private currentConfig: PassiveQuotingConfig | null = null;
  private currentCallbacks: PassiveQuotingCallbacks = {};
  private wsEventsCount = 0;
  private hasRehydratedOpenOrders = false;
  private recentMergeAt = new Map<string, number>();
  private readonly postMergeCooldownMs = 60_000;
  private orphanTimeoutLoggedAt = new Map<string, number>();
  private suppressedLegUntil = new Map<string, number>();

  constructor(
    private readonly orderbookService?: {
      getBestBidPrice?: (tokenId: string) => Promise<number | null>;
      getBestAskPrice?: (tokenId: string) => Promise<number | null>;
      getOrderBook?: (tokenId: string) => Promise<{
        bids?: Array<{ price: string | number; size: string | number }>;
        asks?: Array<{ price: string | number; size: string | number }>;
      } | null>;
    },
    private readonly tradingService?: {
      createLimitOrder?: (params: {
        tokenId: string;
        side: 'BUY' | 'SELL';
        price: number;
        size: number;
        orderType?: 'GTC' | 'GTD';
      }) => Promise<{ success: boolean; orderId?: string; txHash?: string; errorMsg?: string }>;
      createMarketOrder?: (params: {
        tokenId: string;
        side: 'BUY' | 'SELL';
        amount: number;
        price?: number;
        orderType?: 'FOK' | 'FAK';
      }) => Promise<{
        success: boolean;
        orderId?: string;
        transactionHashes?: string[];
        txHash?: string;
        errorMsg?: string;
      }>;
      getOrder?: (orderId: string) => Promise<{
        id: string;
        status: string;
        originalSize: number;
        filledSize: number;
        remainingSize: number;
        price: number;
      } | null>;
      getOpenOrders?: (marketId?: string) => Promise<Array<{
        id: string;
        status: string;
        originalSize: number;
        filledSize: number;
        remainingSize: number;
        price: number;
      }>>;
      cancelOrder?: (orderId: string) => Promise<{ success?: boolean; errorMsg?: string }>;
    }
  ) { }

  public updateCandidates(candidates: PassiveMarketCandidate[]): void {
    this.candidates.clear();
    const assetsToWatch: string[] = [];

    for (const c of candidates) {
      this.candidates.set(c.slug, c);
      if (c.yesTokenId) assetsToWatch.push(c.yesTokenId);
      if (c.noTokenId) assetsToWatch.push(c.noTokenId);
    }

    this.subscribeAssets(assetsToWatch);
  }

  public async startLoop(
    config: PassiveQuotingConfig,
    callbacks: PassiveQuotingCallbacks = {}
  ) {
    if (!config.enabled) {
      console.log('PASSIVE_MM', 'Serviço de Passive Quoting está desativado na configuração.');
      return;
    }

    this.currentConfig = config;
    this.currentCallbacks = callbacks;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.orphanTimer) {
      clearInterval(this.orphanTimer);
      this.orphanTimer = null;
    }

    this.connectMarketWs(config.wsMarketUrl ?? 'wss://ws-subscriptions-clob.polymarket.com/ws/market');

    const intervalMs = config.checkIntervalMs ?? 30_000;
    console.log(
      'PASSIVE_MM',
      `🚀 A iniciar Passive Quoting Engine (${config.dryRun ? 'DRY RUN' : 'LIVE'}) | Intervalo: ${Math.round(intervalMs / 1000)}s`
    );

    await this.rehydrateExistingState(config);
    await this.executeTick(config, callbacks);

    this.timer = setInterval(() => {
      void this.executeTick(config, callbacks);
    }, intervalMs);

    if (config.orphanTakeProfitEnabled) {
      const orphanIntervalMs = config.orphanCheckIntervalMs ?? 60_000;
      console.log(
        'PASSIVE_MM',
        `🎯 Monitor de pernas órfãs ativo fora do executeTick (intervalo: ${Math.round(orphanIntervalMs / 1000)}s)`
      );
      this.orphanTimer = setInterval(() => {
        void this.checkOrphans();
      }, orphanIntervalMs);
    }

    return {
      unsubscribe: () => this.stop(),
    };
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.orphanTimer) clearInterval(this.orphanTimer);
    if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer);
    if (this.wsPingTimer) clearInterval(this.wsPingTimer);
    if (this.ws) this.ws.close();

    this.timer = null;
    this.orphanTimer = null;
    this.wsReconnectTimer = null;
    this.wsPingTimer = null;
    this.ws = null;
    this.subscribedAssets.clear();
    console.log('PASSIVE_MM', '🛑 Passive Quoting Engine parado.');
  }

  public async checkOrphanTakeProfit(): Promise<void> {
    const config = this.currentConfig;
    if (!config?.enabled || !config.orphanTakeProfitEnabled) return;
    if (this.isCheckingOrphans) return;

    this.isCheckingOrphans = true;

    try {
      const minAgeMs = config.orphanTakeProfitAfterMs ?? 2 * 60 * 60 * 1000;
      const minProfitPct = config.orphanMinProfitPct ?? 0.02;
      const minOrderShares = Math.max(5, config.minOrderShares ?? 5);
      const now = Date.now();

      for (const inv of this.inventories.values()) {
        const diff = Number((inv.yesShares - inv.noShares).toFixed(4));
        if (Math.abs(diff) < minOrderShares) {
          this.orphanTimeoutLoggedAt.delete(`${inv.slug}-Yes`);
          this.orphanTimeoutLoggedAt.delete(`${inv.slug}-No`);
          continue;
        }

        const outcome: 'Yes' | 'No' = diff > 0 ? 'Yes' : 'No';
        const orphanShares = Number(Math.abs(diff).toFixed(4));
        const key = `${inv.slug}-${outcome}`;
        if (this.closingOrphans.has(key)) continue;

        const sideShares = outcome === 'Yes' ? inv.yesShares : inv.noShares;
        const sideCostUsd = outcome === 'Yes' ? inv.yesCostUsd : inv.noCostUsd;
        const openedAt = outcome === 'Yes' ? (inv.yesOpenedAt ?? 0) : (inv.noOpenedAt ?? 0);
        const tokenId =
          outcome === 'Yes'
            ? inv.yesTokenId ?? this.candidates.get(inv.slug)?.yesTokenId ?? this.findTokenIdFromHistory(inv.slug, 'Yes')
            : inv.noTokenId ?? this.candidates.get(inv.slug)?.noTokenId ?? this.findTokenIdFromHistory(inv.slug, 'No');

        if (!tokenId || sideShares <= 0 || sideCostUsd <= 0 || openedAt <= 0) continue;

        const ageMs = now - openedAt;
        if (ageMs < minAgeMs) continue;

        const avgEntryPrice = Number((sideCostUsd / sideShares).toFixed(4));
        const bestBid = await this.getLiveBestBid(tokenId, config.wsMaxStaleMs ?? 15_000);
        if (!bestBid || bestBid <= 0) continue;

        const pnlUsd = Number(((bestBid - avgEntryPrice) * orphanShares).toFixed(4));
        const pnlPct = avgEntryPrice > 0 ? ((bestBid - avgEntryPrice) / avgEntryPrice) * 100 : 0;
        const sign = pnlUsd >= 0 ? '+' : '-';
        const ageHours = (ageMs / (60 * 60 * 1000)).toFixed(1);

        const targetPrice = Number((avgEntryPrice * (1 + minProfitPct)).toFixed(4));
        if (bestBid < targetPrice) {
          const lastLogged = this.orphanTimeoutLoggedAt.get(key) ?? 0;
          if (now - lastLogged >= 30 * 60 * 1000) {
            this.orphanTimeoutLoggedAt.set(key, now);
            console.log(
              'PASSIVE_MM',
              `⏳ [ORPHAN TP] ${inv.slug} (${outcome}) ultrapassou ${ageHours}h | Entrada: $${avgEntryPrice.toFixed(4)} -> Bid: $${bestBid.toFixed(4)} | PnL: ${sign}$${Math.abs(pnlUsd).toFixed(4)} (${sign}${Math.abs(pnlPct).toFixed(2)}%) [alvo: $${targetPrice.toFixed(4)}]`
            );
          }
          continue;
        }

        this.closingOrphans.add(key);

        try {
          console.log(
            'PASSIVE_MM',
            `🎯 [ORPHAN TP] ${inv.slug} (${outcome}) há ${ageHours}h | ${orphanShares} sh | Entrada: $${avgEntryPrice.toFixed(4)} -> Bid: $${bestBid.toFixed(4)} | PnL: ${sign}$${Math.abs(pnlUsd).toFixed(4)} (${sign}${Math.abs(pnlPct).toFixed(2)}%)`
          );

          // Cancela qualquer ordem OPEN pendente no mesmo mercado antes de liquidar a perna órfã
          await this.cancelOpenOrdersForSlug(inv.slug, 'Fecho antecipado de perna órfã lucrativa');

          const costUsd = Number((orphanShares * avgEntryPrice).toFixed(4));
          const payoutUsd = Number((orphanShares * bestBid).toFixed(4));
          const netProfit = Number((payoutUsd - costUsd).toFixed(4));

          const txHash = await this.executeImmediateSell({
            slug: inv.slug,
            outcome,
            tokenId,
            shares: orphanShares,
            minPrice: bestBid,
          });

          if (outcome === 'Yes') {
            inv.yesShares = Math.max(0, Number((inv.yesShares - orphanShares).toFixed(4)));
            inv.yesCostUsd =
              inv.yesShares <= 1e-4 ? 0 : Math.max(0, Number((inv.yesCostUsd - costUsd).toFixed(4)));
            if (inv.yesShares <= 1e-4) inv.yesOpenedAt = undefined;
          } else {
            inv.noShares = Math.max(0, Number((inv.noShares - orphanShares).toFixed(4)));
            inv.noCostUsd =
              inv.noShares <= 1e-4 ? 0 : Math.max(0, Number((inv.noCostUsd - costUsd).toFixed(4)));
            if (inv.noShares <= 1e-4) inv.noOpenedAt = undefined;
          }

          this.orphanTimeoutLoggedAt.delete(key);

          await config.onOrphanClosed?.({
            slug: inv.slug,
            outcome,
            tokenId,
            shares: orphanShares,
            avgEntryPrice,
            exitPrice: bestBid,
            costUsd,
            payoutUsd,
            netProfit,
            txHash,
          });
        } catch (err) {
          console.warn(
            'PASSIVE_MM',
            `⚠️ [ORPHAN TP] Falha ao fechar ${inv.slug} (${outcome}): ${err instanceof Error ? err.message : String(err)}`
          );
        } finally {
          this.closingOrphans.delete(key);
        }
      }
    } finally {
      this.isCheckingOrphans = false;
    }
  }

  public async checkOrphans(): Promise<void> {
    const config = this.currentConfig;
    if (!config?.enabled) return;
    if (!config.orphanTakeProfitEnabled && !config.orphanStopLossEnabled) return;
    if (this.isCheckingOrphans) return;

    this.isCheckingOrphans = true;

    try {
      const minAgeMs = config.orphanTakeProfitAfterMs ?? 2 * 60 * 60 * 1000;
      const minProfitPct = config.orphanMinProfitPct ?? 0.02;
      const slBeforeResolutionMs = config.stopLossBeforeResolutionMs ?? 2 * 60 * 60 * 1000;
      const maxLossPct = Math.abs(config.orphanStopLossPct ?? 0.15);
      const minOrderShares = Math.max(5, config.minOrderShares ?? 5);
      const now = Date.now();

      for (const inv of this.inventories.values()) {
        const diff = Number((inv.yesShares - inv.noShares).toFixed(4));
        if (Math.abs(diff) < minOrderShares) {
          this.orphanTimeoutLoggedAt.delete(`${inv.slug}-Yes`);
          this.orphanTimeoutLoggedAt.delete(`${inv.slug}-No`);
          continue;
        }

        const outcome: 'Yes' | 'No' = diff > 0 ? 'Yes' : 'No';
        const orphanShares = Number(Math.abs(diff).toFixed(4));
        const key = `${inv.slug}-${outcome}`;
        if (this.closingOrphans.has(key)) continue;

        const sideShares = outcome === 'Yes' ? inv.yesShares : inv.noShares;
        const sideCostUsd = outcome === 'Yes' ? inv.yesCostUsd : inv.noCostUsd;
        const openedAt = outcome === 'Yes' ? (inv.yesOpenedAt ?? 0) : (inv.noOpenedAt ?? 0);
        const candidate = this.candidates.get(inv.slug);
        const tokenId =
          outcome === 'Yes'
            ? inv.yesTokenId ?? candidate?.yesTokenId ?? this.findTokenIdFromHistory(inv.slug, 'Yes')
            : inv.noTokenId ?? candidate?.noTokenId ?? this.findTokenIdFromHistory(inv.slug, 'No');

        if (!tokenId || sideShares <= 0 || sideCostUsd <= 0) continue;

        const avgEntryPrice = Number((sideCostUsd / sideShares).toFixed(4));
        const bestBid = await this.getLiveBestBid(tokenId, config.wsMaxStaleMs ?? 15_000);
        if (!bestBid || bestBid <= 0) continue;

        const pnlUsd = Number(((bestBid - avgEntryPrice) * orphanShares).toFixed(4));
        const pnlPct = avgEntryPrice > 0 ? ((bestBid - avgEntryPrice) / avgEntryPrice) * 100 : 0;
        const sign = pnlUsd >= 0 ? '+' : '-';

        let exitReason: 'TP' | 'SL' | null = null;
        let logPrefix = '';
        let cancelReason = '';

        // 1. Avalia Take-Profit se ativo e dentro da idade mínima
        if (config.orphanTakeProfitEnabled && openedAt > 0 && now - openedAt >= minAgeMs) {
          const targetPrice = Number((avgEntryPrice * (1 + minProfitPct)).toFixed(4));
          const ageHours = ((now - openedAt) / (60 * 60 * 1000)).toFixed(1);

          if (bestBid >= targetPrice) {
            exitReason = 'TP';
            logPrefix = `🎯 [ORPHAN TP] ${inv.slug} (${outcome}) há ${ageHours}h`;
            cancelReason = 'Fecho antecipado de perna órfã lucrativa';
          } else {
            const lastLogged = this.orphanTimeoutLoggedAt.get(key) ?? 0;
            if (now - lastLogged >= 30 * 60 * 1000) {
              this.orphanTimeoutLoggedAt.set(key, now);
              console.log(
                'PASSIVE_MM',
                `⏳ [ORPHAN TP] ${inv.slug} (${outcome}) ultrapassou ${ageHours}h | Entrada: $${avgEntryPrice.toFixed(4)} -> Bid: $${bestBid.toFixed(4)} | PnL: ${sign}$${Math.abs(pnlUsd).toFixed(4)} (${sign}${Math.abs(pnlPct).toFixed(2)}%) [alvo: $${targetPrice.toFixed(4)}]`
              );
            }
          }
        }

        // 2. Se não fechou por TP, avalia Stop-Loss na proximidade da resolução
        if (!exitReason && config.orphanStopLossEnabled) {
          const rawEnd = candidate?.endDate;
          const endTs =
            typeof rawEnd === 'number'
              ? rawEnd
              : typeof rawEnd === 'string'
                ? Date.parse(rawEnd)
                : 0;
          const timeLeftMs = endTs - now;
          const nearResolution = typeof endTs === 'number' && endTs > 0 && timeLeftMs > 0 && timeLeftMs <= slBeforeResolutionMs;
          const lossPct = avgEntryPrice > 0 ? (avgEntryPrice - bestBid) / avgEntryPrice : 0;

          if (nearResolution && lossPct >= maxLossPct) {
            const minsLeft = Math.max(0, Math.round((endTs - now) / 60_000));
            exitReason = 'SL';
            logPrefix = `🛑 [ORPHAN SL] ${inv.slug} (${outcome}) a ${minsLeft}m da resolução`;
            cancelReason = 'Stop-loss de perna órfã perto da resolução';
          }
        }

        if (!exitReason) continue;

        this.closingOrphans.add(key);

        try {
          console.log(
            'PASSIVE_MM',
            `${logPrefix} | ${orphanShares} sh | Entrada: $${avgEntryPrice.toFixed(4)} -> Bid: $${bestBid.toFixed(4)} | PnL: ${sign}$${Math.abs(pnlUsd).toFixed(4)} (${sign}${Math.abs(pnlPct).toFixed(2)}%)`
          );

          await this.cancelOpenOrdersForSlug(inv.slug, cancelReason);

          const costUsd = Number((orphanShares * avgEntryPrice).toFixed(4));
          const payoutUsd = Number((orphanShares * bestBid).toFixed(4));
          const netProfit = Number((payoutUsd - costUsd).toFixed(4));

          const txHash = await this.executeImmediateSell({
            slug: inv.slug,
            outcome,
            tokenId,
            shares: orphanShares,
            minPrice: bestBid,
          });

          if (outcome === 'Yes') {
            inv.yesShares = Math.max(0, Number((inv.yesShares - orphanShares).toFixed(4)));
            inv.yesCostUsd =
              inv.yesShares <= 1e-4 ? 0 : Math.max(0, Number((inv.yesCostUsd - costUsd).toFixed(4)));
            if (inv.yesShares <= 1e-4) inv.yesOpenedAt = undefined;
          } else {
            inv.noShares = Math.max(0, Number((inv.noShares - orphanShares).toFixed(4)));
            inv.noCostUsd =
              inv.noShares <= 1e-4 ? 0 : Math.max(0, Number((inv.noCostUsd - costUsd).toFixed(4)));
            if (inv.noShares <= 1e-4) inv.noOpenedAt = undefined;
          }

          this.orphanTimeoutLoggedAt.delete(key);

          await config.onOrphanClosed?.({
            slug: inv.slug,
            outcome,
            tokenId,
            shares: orphanShares,
            avgEntryPrice,
            exitPrice: bestBid,
            costUsd,
            payoutUsd,
            netProfit,
            txHash,
          });
        } catch (err) {
          console.warn(
            'PASSIVE_MM',
            `⚠️ [ORPHAN ${exitReason}] Falha ao fechar ${inv.slug} (${outcome}): ${err instanceof Error ? err.message : String(err)}`
          );
        } finally {
          this.closingOrphans.delete(key);
        }
      }
    } finally {
      this.isCheckingOrphans = false;
    }
  }

  private async executeImmediateSell(params: {
    slug: string;
    outcome: 'Yes' | 'No';
    tokenId: string;
    shares: number;
    minPrice: number;
  }): Promise<string | undefined> {
    const { tokenId, shares, minPrice } = params;
    const isDryRun = this.currentConfig?.dryRun ?? true;

    if (isDryRun) {
      return undefined;
    }

    if (this.orderbookService?.getOrderBook) {
      const book = await this.orderbookService.getOrderBook(tokenId);
      const bids = Array.isArray(book?.bids) ? book!.bids : [];
      const availableAtMin = bids
        .filter((b) => Number(b.price) >= minPrice)
        .reduce((acc, b) => acc + Number(b.size), 0);

      if (availableAtMin < shares) {
        throw new Error(
          `Liquidez insuficiente no bid >= $${minPrice.toFixed(4)} (${availableAtMin} sh < ${shares} sh)`
        );
      }
    }

    if (this.tradingService?.createMarketOrder) {
      const res = await this.tradingService.createMarketOrder({
        tokenId,
        side: 'SELL',
        amount: shares,
        price: minPrice,
        orderType: 'FOK',
      });

      if (!res.success) {
        throw new Error(res.errorMsg ?? 'Falha na venda FOK de perna órfã');
      }

      return res.transactionHashes?.[0] ?? res.txHash;
    }

    if (this.tradingService?.createMarketOrder) {
      const res = await this.tradingService.createMarketOrder({
        tokenId,
        side: 'SELL',
        amount: shares,
      });

      if (!res.success) {
        throw new Error(res.errorMsg ?? 'Falha na venda market de perna órfã');
      }

      return res.txHash;
    }

    throw new Error('tradingService sem método de venda imediata disponível');
  }

  public async cancelOpenOrdersForSlug(slug: string, reason = 'Cancelamento em lote por slug'): Promise<void> {
    const openForSlug = Array.from(this.orders.values()).filter(
      (o) => o.slug === slug && o.status === 'OPEN'
    );
    for (const order of openForSlug) {
      await this.cancelOrder(order, reason);
    }
  }

  private async getLiveBestBid(tokenId: string, maxStaleMs: number): Promise<number | null> {
    const cached = this.bookCache.get(tokenId);
    if (cached?.bestBid !== undefined && Date.now() - cached.updatedAt <= maxStaleMs) {
      return cached.bestBid;
    }

    if (this.orderbookService?.getBestBidPrice) {
      const bid = await this.orderbookService.getBestBidPrice(tokenId);
      if (bid !== null && bid > 0) {
        this.bookCache.set(tokenId, {
          ...(this.bookCache.get(tokenId) ?? {}),
          bestBid: bid,
          updatedAt: Date.now(),
        });
        return bid;
      }
    }

    return null;
  }

  public async simulateCompletePair(targetSlug?: string): Promise<void> {
    if (!(this.currentConfig?.dryRun ?? true)) {
      console.warn('PASSIVE_MM', '⚠️ simulateCompletePair só está disponível em DRY RUN.');
      return;
    }

    const market =
      (targetSlug ? this.candidates.get(targetSlug) : undefined) ??
      Array.from(this.candidates.values())[0];

    if (!market || !market.yesTokenId || !market.noTokenId) {
      console.warn('PASSIVE_MM', '⚠️ Sem candidato com yesTokenId e noTokenId para simular par.');
      return;
    }

    const pairBudgetUsd = (this.currentConfig?.amount() || 5) * 2;
    const yesPrice = this.roundPrice(Math.min(market.bestBid, 0.48));
    const noPrice = this.roundPrice(Math.min(1 - market.bestAsk, 0.48));
    const combinedPrice = yesPrice + noPrice;

    if (combinedPrice <= 0 || combinedPrice >= 1) {
      console.warn('PASSIVE_MM', '⚠️ Preços combinados inválidos para simular par de merge.');
      return;
    }

    const matchedShares = Number((pairBudgetUsd / combinedPrice).toFixed(4));
    if (matchedShares <= 0) {
      console.warn('PASSIVE_MM', '⚠️ Quantidade de shares calculada inválida para simular par.');
      return;
    }

    const yesOrder = await this.placeQuoteOrder({
      slug: market.slug,
      conditionId: market.conditionId,
      question: market.question,
      endDate: market.endDate ? new Date(market.endDate) : undefined,
      side: 'BUY_YES',
      outcome: 'Yes',
      tokenId: market.yesTokenId,
      price: yesPrice,
      shares: matchedShares,
      isDryRun: true,
    });

    const noOrder = await this.placeQuoteOrder({
      slug: market.slug,
      conditionId: market.conditionId,
      question: market.question,
      endDate: market.endDate ? new Date(market.endDate) : undefined,
      side: 'BUY_NO',
      outcome: 'No',
      tokenId: market.noTokenId,
      price: noPrice,
      shares: matchedShares,
      isDryRun: true,
    });

    if (yesOrder) {
      await this.handleOrderFill(yesOrder, market, true, this.currentCallbacks);
    }
    if (noOrder) {
      await this.handleOrderFill(noOrder, market, true, this.currentCallbacks);
    }
    this.logStatus();
  }

  private connectMarketWs(url: string): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    try {
      const socket = new WebSocket(url);
      this.ws = socket;

      socket.onopen = () => {
        console.log('PASSIVE_MM', '🔌 WebSocket de mercado CLOB ligado.');

        if (this.wsPingTimer) clearInterval(this.wsPingTimer);
        this.wsPingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) socket.send('PING');
        }, 15_000);

        if (this.subscribedAssets.size > 0) {
          socket.send(
            JSON.stringify({
              assets_ids: Array.from(this.subscribedAssets),
              type: 'market',
            })
          );
        }
      };

      socket.onmessage = (event) => {
        void this.handleWsMessage(event.data);
      };

      socket.onerror = (err) => {
        console.warn('PASSIVE_MM', '⚠️ Erro no WebSocket CLOB:', err);
      };

      socket.onclose = () => {
        if (this.wsPingTimer) clearInterval(this.wsPingTimer);
        this.wsPingTimer = null;
        this.ws = null;

        if (this.currentConfig?.enabled) {
          this.wsReconnectTimer = setTimeout(() => this.connectMarketWs(url), 5_000);
        }
      };
    } catch (err) {
      console.warn('PASSIVE_MM', '⚠️ Falha ao abrir WebSocket CLOB:', err);
    }
  }

  private subscribeAssets(tokenIds: string[]): void {
    const newIds = tokenIds.filter((id) => id && !this.subscribedAssets.has(id));
    if (newIds.length === 0) return;

    for (const id of newIds) this.subscribedAssets.add(id);

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          assets_ids: newIds,
          operation: 'subscribe',
        })
      );
    }
  }

  private async handleWsMessage(rawData: unknown): Promise<void> {
    const text = typeof rawData === 'string' ? rawData : String(rawData ?? '');
    if (!text || text === 'PONG') return;

    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    const events = Array.isArray(parsed) ? parsed : [parsed];
    const touchedTokens = new Set<string>();

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;

      if (ev.event_type === 'book' && ev.asset_id) {
        const bids = Array.isArray(ev.bids) ? ev.bids : [];
        const asks = Array.isArray(ev.asks) ? ev.asks : [];
        const bestBid = bids.length > 0 ? Math.max(...bids.map((b: any) => Number(b.price ?? 0))) : undefined;
        const bestAsk = asks.length > 0 ? Math.min(...asks.map((a: any) => Number(a.price ?? 1))) : undefined;

        this.bookCache.set(String(ev.asset_id), {
          bestBid: bestBid && bestBid > 0 ? bestBid : undefined,
          bestAsk: bestAsk && bestAsk < 1 ? bestAsk : undefined,
          updatedAt: Date.now(),
        });
        touchedTokens.add(String(ev.asset_id));
      } else if (ev.event_type === 'price_change' && Array.isArray(ev.price_changes)) {
        for (const ch of ev.price_changes) {
          if (!ch?.asset_id) continue;
          const tokenId = String(ch.asset_id);
          const prev = this.bookCache.get(tokenId) ?? { updatedAt: Date.now() };
          const nextBid = ch.best_bid !== undefined ? Number(ch.best_bid) : prev.bestBid;
          const nextAsk = ch.best_ask !== undefined ? Number(ch.best_ask) : prev.bestAsk;

          this.bookCache.set(tokenId, {
            bestBid: nextBid && nextBid > 0 ? nextBid : prev.bestBid,
            bestAsk: nextAsk && nextAsk < 1 ? nextAsk : prev.bestAsk,
            updatedAt: Date.now(),
          });
          touchedTokens.add(tokenId);
        }
      }
    }

    if (touchedTokens.size === 0) return;
    this.wsEventsCount++;

    if (this.currentConfig?.enabled && (this.currentConfig.dryRun ?? true)) {
      for (const order of this.orders.values()) {
        if (order.status !== 'OPEN' || !touchedTokens.has(order.tokenId) || this.evaluatingOrderIds.has(order.id)) {
          continue;
        }

        const entry = this.bookCache.get(order.tokenId);
        const market = this.candidates.get(order.slug);
        if (!entry?.bestAsk || !market || entry.bestAsk > order.price) continue;

        this.evaluatingOrderIds.add(order.id);
        try {
          await this.handleOrderFill(order, market, true, this.currentCallbacks);
        } finally {
          this.evaluatingOrderIds.delete(order.id);
        }
      }
    }
  }

  private async executeTick(
    config: PassiveQuotingConfig,
    callbacks: PassiveQuotingCallbacks
  ): Promise<void> {
    if (this.isTicking) return;
    this.isTicking = true;

    try {
      await this.rehydrateExistingState(config);
      if (config.isCanTrade && !config.isCanTrade()) return;

      const maxActiveMarkets = config.maxActiveMarkets ?? 2;
      const maxInventoryUsdPerSide = config.maxInventoryUsdPerSide ?? 20;
      const minSeenCount = config.minSeenCount ?? 3;
      const maxTotalDrift = config.maxTotalDrift ?? 0.02;
      const maxAdverseMoveToCancel = config.maxAdverseMoveToCancel ?? 0.006;
      const maxOrphanAgeMs = config.maxOrphanAgeMs ?? 90_000;
      const minQuotePrice = config.minQuotePrice ?? 0.15;
      const maxQuotePrice = config.maxQuotePrice ?? 0.85;
      const minOrderShares = Math.max(5, config.minOrderShares ?? 5);
      const minOrderUsd = config.minOrderUsd ?? 1.05;
      const maxCombinedPrice = config.maxCombinedPrice ?? 0.985;
      const orderSizeUsd = config.amount() || 5;
      const isDryRun = config.dryRun ?? true;
      const currentPositions = typeof config.positions === 'function' ? config.positions() : null;

      this.subscribeAssets(
        Array.from(this.orders.values())
          .filter((o) => o.status === 'OPEN')
          .map((o) => o.tokenId)
      );

      if (!isDryRun) {
        await this.syncLiveOrders();
      }

      // 1. Avaliar fills simulados (DRY_RUN), repricing em LIVE, ordens OPEN órfãs antigas e movimento adverso
      for (const order of this.orders.values()) {
        if (order.status !== 'OPEN' || this.evaluatingOrderIds.has(order.id)) continue;
        if (this.closingOrphans.has(`${order.slug}-${order.outcome}`)) continue;

        const market = this.candidates.get(order.slug);
        if (!market) continue;

        const liveAsk = await this.getLiveAskForSide(order, market, config.wsMaxStaleMs ?? 15_000);
        if (liveAsk === null) continue;

        this.evaluatingOrderIds.add(order.id);
        try {
          if (isDryRun && liveAsk <= order.price) {
            await this.handleOrderFill(order, market, isDryRun, callbacks);
            continue;
          }

          const inv = this.inventories.get(order.slug);

          /** 
          if (!isDryRun && order.orderId && order.tokenId) {
            const repriceMinAgeMs = 90_000;
            const repriceThreshold = 0.02;
            const bookEntry = this.bookCache.get(order.tokenId);
            const wsMaxStaleMs = config.wsMaxStaleMs ?? 15_000;
            const freshBook =
              bookEntry && Date.now() - bookEntry.updatedAt <= wsMaxStaleMs ? bookEntry : undefined;

            const bestBid = freshBook?.bestBid;
            const referenceBid =
              typeof bestBid === 'number' && bestBid > 0
                ? bestBid
                : liveAsk > 0
                  ? Math.max(minQuotePrice, this.roundPrice(liveAsk - 0.01))
                  : undefined;

            if (
              typeof referenceBid === 'number' &&
              referenceBid >= minQuotePrice &&
              referenceBid <= maxQuotePrice &&
              Date.now() - order.createdAt >= repriceMinAgeMs
            ) {
              let targetPrice = this.roundPrice(referenceBid);

              if (inv) {
                const oppositeFilledShares =
                  order.side === 'BUY_NO' ? inv.yesShares : inv.noShares;
                const oppositeFilledCost =
                  order.side === 'BUY_NO' ? inv.yesCostUsd : inv.noCostUsd;
                if (oppositeFilledShares > 0 && oppositeFilledCost > 0) {
                  const avgOppositePrice = oppositeFilledCost / oppositeFilledShares;
                  const maxAllowedPrice = this.roundPrice(maxCombinedPrice - avgOppositePrice);
                  if (maxAllowedPrice >= minQuotePrice) {
                    targetPrice = Math.min(targetPrice, maxAllowedPrice);
                  }
                }
              }

              const priceDiff = Math.abs(targetPrice - order.price);
              if (
                priceDiff >= repriceThreshold &&
                targetPrice !== order.price &&
                targetPrice >= minQuotePrice &&
                targetPrice <= maxQuotePrice
              ) {
                this.suppressedLegUntil.set(`${order.slug}:${order.side}`, Date.now() + 120_000);
                await this.cancelOrder(
                  order,
                  `Repricing: ordem $${order.price.toFixed(3)} -> alvo $${targetPrice.toFixed(3)} (diff $${priceDiff.toFixed(3)})`
                );
                continue;
              }
            }
          }
          **/
          const oppositeSide: 'BUY_YES' | 'BUY_NO' = order.side === 'BUY_YES' ? 'BUY_NO' : 'BUY_YES';
          const hasOppositeOpen = Array.from(this.orders.values()).some(
            (o) => o.id !== order.id && o.slug === order.slug && o.status === 'OPEN' && o.side === oppositeSide
          );
          const hasOppositeInventory =
            oppositeSide === 'BUY_YES' ? (inv?.yesShares ?? 0) > 1e-4 : (inv?.noShares ?? 0) > 1e-4;

          const isRehydratedOpenOrder = order.id.startsWith('pmm_open_');
          const hasSameSideInventory =
            order.side === 'BUY_YES' ? (inv?.yesShares ?? 0) > 1e-4 : (inv?.noShares ?? 0) > 1e-4;
          const orphanTimeoutMs = isRehydratedOpenOrder
            ? Math.max(maxOrphanAgeMs * 6, 540_000) // 9 min para ordens rehidratadas
            : Math.max(maxOrphanAgeMs * 3, 270_000); // 4.5 min para ordens novas

          if (
            !isRehydratedOpenOrder &&
            !hasOppositeOpen &&
            !hasOppositeInventory &&
            !hasSameSideInventory &&
            Date.now() - order.createdAt >= orphanTimeoutMs
          ) {
            await this.cancelOrder(
              order,
              `Perna órfã sem par completo há ${Math.round((Date.now() - order.createdAt) / 1000)}s`
            );
            continue;
          }

          const hasAnyInventory =
            (inv?.yesShares ?? 0) > 1e-4 || (inv?.noShares ?? 0) > 1e-4;
          const hasAnyOrderInMarket = Array.from(this.orders.values()).some(
            (o) => o.id !== order.id && o.slug === order.slug && o.status === 'OPEN'
          );

          if (!hasAnyInventory && !hasAnyOrderInMarket) {
            const sideMid = order.side === 'BUY_YES' ? market.midpoint : 1 - market.midpoint;
            const impliedSideMid = order.price + market.spread / 2;
            if (impliedSideMid - sideMid > maxAdverseMoveToCancel) {
              await this.cancelOrder(order, `Movimento adverso de ${(impliedSideMid - sideMid).toFixed(4)}`);
            }
          }
        } finally {
          this.evaluatingOrderIds.delete(order.id);
        }
      }

      // 2. Recolocar perna em falta quando há inventário desequilibrado sem ordem OPEN
      for (const inv of this.inventories.values()) {
        const diff = Number((inv.yesShares - inv.noShares).toFixed(4));
        if (Math.abs(diff) <= 1e-4) continue;

        const missingSide: 'BUY_YES' | 'BUY_NO' = diff > 0 ? 'BUY_NO' : 'BUY_YES';
        const missingOutcome: 'Yes' | 'No' = missingSide === 'BUY_YES' ? 'Yes' : 'No';
        if (this.closingOrphans.has(`${inv.slug}-${missingOutcome === 'Yes' ? 'No' : 'Yes'}`)) continue;

        const maxUnhedgedShares = Math.max(minOrderShares, config.maxUnhedgedShares ?? minOrderShares);
        const rawMissingShares = Math.floor(Math.abs(diff));
        if (rawMissingShares < minOrderShares) continue;

        const missingShares = Math.min(rawMissingShares, maxUnhedgedShares);
        if (missingShares < minOrderShares) continue;

        if ((this.suppressedLegUntil.get(`${inv.slug}:${missingSide}`) ?? 0) > Date.now()) {
          continue;
        }

        const market = this.candidates.get(inv.slug);
        if (market?.conditionId) inv.conditionId = market.conditionId;
        if (market?.yesTokenId) inv.yesTokenId = market.yesTokenId;
        if (market?.noTokenId) inv.noTokenId = market.noTokenId;

        await this.ensureInventoryTokens(inv);

        const tokenId =
          missingSide === 'BUY_YES'
            ? inv.yesTokenId ?? market?.yesTokenId ?? this.findTokenIdFromHistory(inv.slug, 'Yes')
            : inv.noTokenId ?? market?.noTokenId ?? this.findTokenIdFromHistory(inv.slug, 'No');

        if (!tokenId) continue;

        const hasOpenMissingLeg = Array.from(this.orders.values()).some(
          (o) =>
            o.status === 'OPEN' &&
            ((o.slug === inv.slug && o.side === missingSide) || o.tokenId === tokenId)
        );
        if (hasOpenMissingLeg) continue;

        const wsMaxStaleMs = config.wsMaxStaleMs ?? 15_000;
        const cachedEntry = this.bookCache.get(tokenId);
        const cachedAsk =
          cachedEntry?.bestAsk !== undefined && Date.now() - cachedEntry.updatedAt <= wsMaxStaleMs
            ? cachedEntry.bestAsk
            : undefined;
        let liveRestAsk: number | undefined;

        if (cachedAsk === undefined && this.orderbookService?.getBestAskPrice) {
          const fetchedAsk = await this.orderbookService.getBestAskPrice(tokenId).catch(() => null);
          if (typeof fetchedAsk === 'number' && fetchedAsk > 0 && fetchedAsk < 1) {
            liveRestAsk = fetchedAsk;
            this.bookCache.set(tokenId, {
              ...(cachedEntry ?? {}),
              bestAsk: fetchedAsk,
              updatedAt: Date.now(),
            });
          }
        }

        const fallbackAsk =
          missingSide === 'BUY_YES'
            ? market?.bestAsk
            : market
              ? this.roundPrice(1 - market.bestBid)
              : undefined;

        const rawQuotePrice = this.roundPrice(cachedAsk ?? liveRestAsk ?? fallbackAsk ?? 0);
        if (rawQuotePrice <= 0.02 || rawQuotePrice >= 0.98) continue;

        let avgFilledPrice = 0;
        if (missingSide === 'BUY_NO' && inv.yesShares > 0) {
          avgFilledPrice = inv.yesCostUsd / inv.yesShares;
        } else if (missingSide === 'BUY_YES' && inv.noShares > 0) {
          avgFilledPrice = inv.noCostUsd / inv.noShares;
        }

        let quotePrice = rawQuotePrice;
        if (avgFilledPrice > 0) {
          const maxAllowedLegPrice = this.roundPrice(maxCombinedPrice - avgFilledPrice);
          if (maxAllowedLegPrice < minQuotePrice) {
            console.log(
              'PASSIVE_MM',
              `⏭️ [SKIP_COMBINED_PRICE] ${inv.slug}: avgFilled=$${avgFilledPrice.toFixed(3)} + minQuote=$${minQuotePrice.toFixed(3)} > maxCombined=$${maxCombinedPrice.toFixed(3)}`
            );
            continue;
          }
          quotePrice = Math.min(rawQuotePrice, maxAllowedLegPrice);
          if (Number((avgFilledPrice + quotePrice).toFixed(4)) > maxCombinedPrice) {
            console.log(
              'PASSIVE_MM',
              `⏭️ [SKIP_COMBINED_PRICE] ${inv.slug}: $${avgFilledPrice.toFixed(3)} + $${quotePrice.toFixed(3)} > $${maxCombinedPrice.toFixed(3)}`
            );
            continue;
          }
        }

        const placed = await this.placeQuoteOrder({
          slug: inv.slug,
          conditionId: inv.conditionId ?? market?.conditionId,
          question: market?.question ?? inv.slug,
          endDate: market?.endDate ? new Date(market.endDate) : undefined,
          side: missingSide,
          outcome: missingOutcome,
          tokenId,
          price: quotePrice,
          shares: missingShares,
          isDryRun,
        });
        if (!placed) continue;
      }

      // 3. Abrir novos pares apenas em candidatos elegíveis sem inventário pendente
      const now = Date.now();
      const activeSlugs = new Set<string>();
      for (const o of this.orders.values()) {
        if (o.status === 'OPEN' && o.slug) activeSlugs.add(o.slug);
      }
      for (const [slug, inv] of this.inventories.entries()) {
        if (inv.yesShares > 1e-4 || inv.noShares > 1e-4) activeSlugs.add(slug);
      }

      const currentActiveCandidates = Array.from(this.candidates.values()).filter((c) => {
        if (!activeSlugs.has(c.slug)) return false;
        const lastMerge = this.recentMergeAt.get(c.slug) ?? 0;
        return now - lastMerge >= this.postMergeCooldownMs;
      });

      const remainingSlots = Math.max(0, maxActiveMarkets - activeSlugs.size);
      const newEligibleCandidates = Array.from(this.candidates.values())
        .filter((c) => {
          if (activeSlugs.has(c.slug)) return false;
          const lastMerge = this.recentMergeAt.get(c.slug) ?? 0;
          if (now - lastMerge < this.postMergeCooldownMs) return false;
          const drift = Math.abs(c.midpoint - c.initialMidpoint);
          return c.seenCount >= minSeenCount && drift <= maxTotalDrift && c.yesTokenId && c.noTokenId;
        })
        .slice(0, remainingSlots);

      const eligible = [...currentActiveCandidates, ...newEligibleCandidates];

      for (const market of eligible) {
        const lastMerge = this.recentMergeAt.get(market.slug) ?? 0;
        if (Date.now() - lastMerge < this.postMergeCooldownMs) {
          continue;
        }

        const inv = this.getOrCreateInventory(market.slug);
        if (market.conditionId) inv.conditionId = market.conditionId;
        if (market.yesTokenId) inv.yesTokenId = market.yesTokenId;
        if (market.noTokenId) inv.noTokenId = market.noTokenId;

        if (inv.yesShares > 1e-4 || inv.noShares > 1e-4) {
          continue;
        }

        // Se o limite de slots foi reduzido (ex: 3 -> 2), não reabre ordens em mercados vazios excedentes
        if (activeSlugs.size > maxActiveMarkets) {
          continue;
        }

        const openOrders = Array.from(this.orders.values()).filter(
          (o) => o.slug === market.slug && o.status === 'OPEN'
        );
        const hasOpenYes = openOrders.some((o) => o.side === 'BUY_YES');
        const hasOpenNo = openOrders.some((o) => o.side === 'BUY_NO');

        const yesPrice = this.roundPrice(market.bestBid);
        const noPrice = this.roundPrice(1 - market.bestAsk);

        if (
          yesPrice < minQuotePrice ||
          yesPrice > maxQuotePrice ||
          noPrice < minQuotePrice ||
          noPrice > maxQuotePrice
        ) {
          console.log('PASSIVE_MM', `⏭️ [SKIP_PRICE] ${market.slug}: YES=${yesPrice} NO=${noPrice}`);
          continue;
        }

        const combinedPrice = Number((yesPrice + noPrice).toFixed(4));
        if (combinedPrice <= 0 || combinedPrice > maxCombinedPrice) {
          console.log(
            'PASSIVE_MM',
            `⚠️ Par ignorado em ${market.slug}: combinedPrice $${combinedPrice.toFixed(3)} > $${maxCombinedPrice.toFixed(3)} (YES $${yesPrice.toFixed(3)} + NO $${noPrice.toFixed(3)}).`
          );
          continue;
        }

        const needYes = !hasOpenYes && !currentPositions?.has(`${market.slug}-Yes`);
        const needNo = !hasOpenNo && !currentPositions?.has(`${market.slug}-No`);
        // Num mercado sem inventário e sem ordens abertas, exige que ambos os lados possam abrir juntos
        if (!hasOpenYes && !hasOpenNo && (!needYes || !needNo)) {
          continue;
        }

        if (!needYes && !needNo) continue;

        const maxSharesByBudget = Math.floor(orderSizeUsd / combinedPrice);
        const remainingYesCap = Math.floor(
          Math.max(0, maxInventoryUsdPerSide - inv.yesCostUsd) / yesPrice
        );
        const remainingNoCap = Math.floor(
          Math.max(0, maxInventoryUsdPerSide - inv.noCostUsd) / noPrice
        );

        let sharesToUse = Math.min(maxSharesByBudget, remainingYesCap, remainingNoCap);
        if (needYes && !needNo) {
          const openNoOrder = openOrders.find((o) => o.side === 'BUY_NO');
          if (openNoOrder && openNoOrder.shares > 0) {
            sharesToUse = Math.min(sharesToUse, Math.floor(openNoOrder.shares));
          }
        } else if (needNo && !needYes) {
          const openYesOrder = openOrders.find((o) => o.side === 'BUY_YES');
          if (openYesOrder && openYesOrder.shares > 0) {
            sharesToUse = Math.min(sharesToUse, Math.floor(openYesOrder.shares));
          }
        }

        if (sharesToUse < minOrderShares) {
          console.log(
            'PASSIVE_MM',
            `⏭️ [SKIP_SHARES] ${market.slug}: shares=${sharesToUse} < ${minOrderShares} (budget=${orderSizeUsd}, yesCap=${remainingYesCap}, noCap=${remainingNoCap}, combined=${combinedPrice})`
          );
          continue;
        }

        const yesCostUsd = Number((sharesToUse * yesPrice).toFixed(4));
        const noCostUsd = Number((sharesToUse * noPrice).toFixed(4));

        if (!isDryRun) {
          if (needYes && yesCostUsd < minOrderUsd) {
            console.log(
              'PASSIVE_MM',
              `⚠️ [LIVE] BUY_YES ignorada em ${market.slug}: $${yesCostUsd.toFixed(2)} abaixo do mínimo $${minOrderUsd.toFixed(2)}.`
            );
            continue;
          }
          if (needNo && noCostUsd < minOrderUsd) {
            console.log(
              'PASSIVE_MM',
              `⚠️ [LIVE] BUY_NO ignorada em ${market.slug}: $${noCostUsd.toFixed(2)} abaixo do mínimo $${minOrderUsd.toFixed(2)}.`
            );
            continue;
          }
        }

        const requiredCash = (needYes ? yesCostUsd : 0) + (needNo ? noCostUsd : 0);
        if (this.currentConfig?.availableCash) {
          const cash = this.currentConfig.availableCash();
          if (cash < requiredCash) {
            console.log(
              'PASSIVE_MM',
              `⏭️ [SKIP_CASH] ${market.slug}: cash=$${cash.toFixed(2)} < required=$${requiredCash.toFixed(2)}`
            );
            continue;
          }
        }

        let placedYes: DryRunQuoteOrder | null = null;
        if (needYes) {
          placedYes = await this.placeQuoteOrder({
            slug: market.slug,
            conditionId: market.conditionId,
            question: market.question,
            endDate: market.endDate ? new Date(market.endDate) : undefined,
            side: 'BUY_YES',
            outcome: 'Yes',
            tokenId: market.yesTokenId!,
            price: yesPrice,
            shares: sharesToUse,
            isDryRun,
          });
          if (!placedYes) continue;
        }

        if (needNo) {
          const placedNo = await this.placeQuoteOrder({
            slug: market.slug,
            conditionId: market.conditionId,
            question: market.question,
            endDate: market.endDate ? new Date(market.endDate) : undefined,
            side: 'BUY_NO',
            outcome: 'No',
            tokenId: market.noTokenId!,
            price: noPrice,
            shares: sharesToUse,
            isDryRun,
          });

          if (!placedNo) {
            if (placedYes) {
              await this.cancelOrder(
                placedYes,
                'Par incompleto: perna BUY_NO não colocada'
              );
            }
            continue;
          }
        }
      }

      this.logStatus();
    } catch (err) {
      console.error('ERROR', `❌ Erro no tick do PassiveQuotingEngine: ${(err as Error).message}`);
    } finally {
      this.isTicking = false;
    }
  }

  private findTokenIdFromHistory(slug: string, outcome: 'Yes' | 'No'): string | undefined {
    const ordersArr = Array.from(this.orders.values());
    for (let i = ordersArr.length - 1; i >= 0; i--) {
      const o = ordersArr[i];
      if (o && o.slug === slug && o.outcome === outcome && o.tokenId) {
        return o.tokenId;
      }
    }
    return undefined;
  }

  private async getLiveAskForSide(
    order: DryRunQuoteOrder,
    market: PassiveMarketCandidate,
    maxStaleMs: number
  ): Promise<number | null> {
    const cached = this.bookCache.get(order.tokenId);
    if (cached?.bestAsk !== undefined && Date.now() - cached.updatedAt <= maxStaleMs) {
      return cached.bestAsk;
    }

    if (this.orderbookService?.getBestAskPrice) {
      const ask = await this.orderbookService.getBestAskPrice(order.tokenId);
      if (ask !== null) {
        this.bookCache.set(order.tokenId, {
          ...(this.bookCache.get(order.tokenId) ?? {}),
          bestAsk: ask,
          updatedAt: Date.now(),
        });
        return ask;
      }
    }

    if (order.side === 'BUY_YES') {
      return market?.bestAsk ?? null;
    }

    return market?.bestBid !== undefined ? this.roundPrice(1 - market.bestBid) : null;
  }

  private orderSideLabel(side: 'BUY_YES' | 'BUY_NO'): string {
    return side === 'BUY_YES' ? 'BUY_YES' : 'BUY_NO';
  }

  private async placeQuoteOrder(input: {
    slug: string;
    conditionId?: string;
    question?: string;
    endDate?: Date;
    side: 'BUY_YES' | 'BUY_NO';
    outcome: 'Yes' | 'No';
    tokenId: string;
    price: number;
    sizeUsd?: number;
    shares?: number;
    isDryRun: boolean;
  }): Promise<DryRunQuoteOrder | null> {
    const minShares = Math.max(1, this.currentConfig?.minOrderShares ?? 1);
    const minOrderUsd = this.currentConfig?.minOrderUsd ?? 1.05;

    let shares =
      input.shares !== undefined
        ? Number(input.shares.toFixed(4))
        : Number(((input.sizeUsd ?? 0) / input.price).toFixed(4));

    if (!input.isDryRun && shares < minShares) {
      shares = minShares;
    }

    const sizeUsd = Number((shares * input.price).toFixed(4));

    if (shares <= 0 || sizeUsd <= 0) return null;

    if (!input.isDryRun && sizeUsd < minOrderUsd) {
      console.log(
        'PASSIVE_MM',
        `⚠️ [LIVE] Limit order ${input.side} ignorada em ${input.slug}: valor $${sizeUsd.toFixed(2)} abaixo do mínimo $${minOrderUsd.toFixed(2)}.`
      );
      return null;
    }

    if (input.isDryRun && this.currentConfig?.availableCash) {
      const cash = this.currentConfig.availableCash();
      if (cash < sizeUsd) {
        console.log(
          'PASSIVE_MM',
          `[SIMULATION] ❌ Cotação ${input.side} ignorada em ${input.slug}: caixa insuficiente ($${cash.toFixed(2)}) para $${sizeUsd.toFixed(2)}.`
        );
        return null;
      }
      this.currentConfig.onReserveCash?.(sizeUsd);
    }

    const id = `pmm_${++this.orderSeq}`;
    let exchangeOrderId: string | undefined;

    if (!input.isDryRun) {
      if (!this.tradingService?.createLimitOrder) {
        console.warn('PASSIVE_MM', `⚠️ [LIVE] tradingService.createLimitOrder indisponível para ${id}.`);
        return null;
      }

      const res = await this.tradingService.createLimitOrder({
        tokenId: input.tokenId,
        side: 'BUY',
        price: input.price,
        size: shares,
        orderType: 'GTC',
      });

      if (!res.success) {
        console.warn(
          'PASSIVE_MM',
          `❌ [LIVE] Falha ao colocar limit order ${this.orderSideLabel(input.side)} em ${input.slug} @ $${input.price.toFixed(3)} (${shares} sh / $${sizeUsd.toFixed(2)}): ${res.errorMsg ?? 'erro desconhecido'}`
        );
        return null;
      }

      exchangeOrderId = res.orderId;
    }

    const order: DryRunQuoteOrder = {
      id,
      slug: input.slug,
      conditionId: input.conditionId,
      question: input.question,
      endDate: input.endDate,
      side: input.side,
      outcome: input.outcome,
      tokenId: input.tokenId,
      price: input.price,
      sizeUsd,
      shares,
      createdAt: Date.now(),
      status: 'OPEN',
      ...(exchangeOrderId ? { orderId: exchangeOrderId } : {}),
    };

    this.orders.set(id, order);

    const prefix = input.isDryRun ? '🧪 [DRY RUN]' : '🟢 [LIVE LIMIT]';
    const refTag = exchangeOrderId ? ` | clobId: ${exchangeOrderId}` : '';
    const cashAfterOpen = this.currentConfig?.availableCash?.() ?? 0;
    console.log(
      'PASSIVE_MM',
      `${prefix} Ordem aberta ${id}${refTag} | ${order.slug} | ${order.side} @ $${order.price.toFixed(3)} (${order.shares} sh / $${order.sizeUsd.toFixed(2)}) | Caixa: $${cashAfterOpen.toFixed(2)}`
    );

    return order;
  }

  private async handleOrderFill(
    order: DryRunQuoteOrder,
    market: PassiveMarketCandidate,
    isDryRun: boolean,
    callbacks: PassiveQuotingCallbacks
  ): Promise<void> {
    const syntheticTrade: SmartMoneyTrade = {
      traderAddress: `PassiveMM-${order.side}`,
      marketSlug: order.slug,
      side: 'BUY',
      size: order.shares,
      price: order.price,
      tokenId: order.tokenId,
      conditionId: order.conditionId,
      traderName: `PassiveMM (${order.side})`,
      timestamp: Date.now(),
      isSmartMoney: false,
      endDate: order.endDate ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      outcome: order.outcome,
      strategy: 'MARKET_MAKING',
    };

    if (isDryRun) {
      console.log(
        'SIGNAL',
        `🧪 [DRY RUN] Fill Passive MM (${order.side}) em ${(market.question || order.slug).slice(0, 35)} @ $${order.price.toFixed(3)}`
      );
      await this.applyFilledOrder(order, market, order.shares, true, callbacks);
      await callbacks.onTrade?.(syntheticTrade, { success: true });
      return;
    }

    await this.applyFilledOrder(order, market, order.shares, false, callbacks);
    await callbacks.onTrade?.(syntheticTrade, { success: true });
  }

  private async applyFilledOrder(
    order: DryRunQuoteOrder,
    market: PassiveMarketCandidate | undefined,
    actualShares: number,
    isDryRun: boolean,
    callbacks: PassiveQuotingCallbacks
  ): Promise<void> {
    const shares = Number(Math.max(0, actualShares).toFixed(4));
    const costUsd = Number((shares * order.price).toFixed(4));

    order.status = 'FILLED';
    order.filledAt = Date.now();
    order.shares = shares;
    order.sizeUsd = costUsd;

    const inv = this.getOrCreateInventory(order.slug);
    if (order.conditionId ?? market?.conditionId) {
      inv.conditionId = order.conditionId ?? market?.conditionId;
    }
    if (market?.yesTokenId) inv.yesTokenId = market.yesTokenId;
    if (market?.noTokenId) inv.noTokenId = market.noTokenId;

    if (order.side === 'BUY_YES') {
      if (inv.yesShares <= 1e-4) inv.yesOpenedAt = order.filledAt;
      inv.yesShares = Number((inv.yesShares + shares).toFixed(4));
      inv.yesCostUsd = Number((inv.yesCostUsd + costUsd).toFixed(4));
    } else {
      if (inv.noShares <= 1e-4) inv.noOpenedAt = order.filledAt;
      inv.noShares = Number((inv.noShares + shares).toFixed(4));
      inv.noCostUsd = Number((inv.noCostUsd + costUsd).toFixed(4));
    }

    let mergeEvent: PassivePairMergeEvent | null = null;
    const matchedShares = Math.min(inv.yesShares, inv.noShares);

    if (matchedShares > 0) {
      const avgYesPrice = inv.yesShares > 0 ? inv.yesCostUsd / inv.yesShares : 0;
      const avgNoPrice = inv.noShares > 0 ? inv.noCostUsd / inv.noShares : 0;
      const pairCost = Number((matchedShares * (avgYesPrice + avgNoPrice)).toFixed(4));
      const pairPayout = Number(matchedShares.toFixed(4));
      const pairPnl = Number((pairPayout - pairCost).toFixed(4));

      inv.yesShares = Number((inv.yesShares - matchedShares).toFixed(4));
      inv.noShares = Number((inv.noShares - matchedShares).toFixed(4));
      inv.yesCostUsd =
        inv.yesShares <= 1e-4
          ? 0
          : Math.max(0, Number((inv.yesCostUsd - matchedShares * avgYesPrice).toFixed(4)));
      inv.noCostUsd =
        inv.noShares <= 1e-4
          ? 0
          : Math.max(0, Number((inv.noCostUsd - matchedShares * avgNoPrice).toFixed(4)));
      if (inv.yesShares <= 1e-4) inv.yesOpenedAt = undefined;
      if (inv.noShares <= 1e-4) inv.noOpenedAt = undefined;

      inv.completedPairs = Number((inv.completedPairs + matchedShares).toFixed(4));
      inv.realizedPairPnlUsd = Number((inv.realizedPairPnlUsd + pairPnl).toFixed(4));

      this.markRecentMerge(order.slug);

      mergeEvent = {
        slug: order.slug,
        conditionId: order.conditionId ?? market?.conditionId ?? inv.conditionId,
        question: order.question ?? market?.question,
        yesTokenId:
          market?.yesTokenId ?? inv.yesTokenId ?? this.findTokenIdFromHistory(order.slug, 'Yes'),
        noTokenId:
          market?.noTokenId ?? inv.noTokenId ?? this.findTokenIdFromHistory(order.slug, 'No'),
        matchedShares,
        avgYesPrice: Number(avgYesPrice.toFixed(4)),
        avgNoPrice: Number(avgNoPrice.toFixed(4)),
        pairCostUsd: pairCost,
        payoutUsd: pairPayout,
        realizedPnlUsd: pairPnl,
        isDryRun,
      };
    }

    if (mergeEvent) {
      await callbacks.onPairMerged?.(mergeEvent);
    }
  }

  private async cancelOrder(order: DryRunQuoteOrder, reason: string): Promise<void> {
    const wasOpen = order.status === 'OPEN';
    const isDryRun = this.currentConfig?.dryRun ?? true;

    if (!isDryRun && wasOpen && order.orderId && this.tradingService?.cancelOrder) {
      try {
        const res = await this.tradingService.cancelOrder(order.orderId);
        if (res && res.success === false) {
          console.warn(
            'PASSIVE_MM',
            `⚠️ [LIVE] Cancelamento de ${order.id} (${order.orderId}) devolveu false: ${res.errorMsg ?? 'sem detalhe'}`
          );
          return;
        }
      } catch (err) {
        console.warn(
          'PASSIVE_MM',
          `⚠️ [LIVE] Erro ao cancelar ${order.id} (${order.orderId}): ${err instanceof Error ? err.message : String(err)}`
        );
        return;
      }
    }

    order.status = 'CANCELLED';
    order.cancelReason = reason;

    if (wasOpen && isDryRun) {
      this.currentConfig?.onReleaseCash?.(order.sizeUsd);
    }

    console.log(
      'PASSIVE_MM',
      `🗑️ Cancelada ${order.id} | ${order.slug} | ${order.side} | Motivo: ${reason}`
    );
  }

  private getOrCreateInventory(slug: string): PassiveMarketInventory {
    let inv = this.inventories.get(slug);
    if (!inv) {
      const candidate = this.candidates.get(slug);
      inv = {
        slug,
        conditionId: candidate?.conditionId,
        yesTokenId: candidate?.yesTokenId,
        noTokenId: candidate?.noTokenId,
        yesShares: 0,
        noShares: 0,
        yesCostUsd: 0,
        noCostUsd: 0,
        completedPairs: 0,
        realizedPairPnlUsd: 0,
      };
      this.inventories.set(slug, inv);
    }
    return inv;
  }

  private roundPrice(value: number): number {
    return Number(Math.max(0.001, Math.min(0.999, value)).toFixed(3));
  }

  private async syncLiveOrders(): Promise<void> {
    const hasGetOrder = typeof this.tradingService?.getOrder === 'function';
    const hasGetOpenOrders = typeof this.tradingService?.getOpenOrders === 'function';
    if (!hasGetOrder && !hasGetOpenOrders) return;

    const openOrdersFromApi = hasGetOpenOrders
      ? await this.tradingService!.getOpenOrders!().catch(() => null)
      : null;
    const openIdsSet = openOrdersFromApi
      ? new Set(openOrdersFromApi.map((o) => o.id))
      : null;

    for (const [localId, order] of Array.from(this.orders.entries())) {
      const extOrderId = order.orderId;
      if (order.status !== 'OPEN' || !extOrderId) continue;

      if (openIdsSet && openIdsSet.has(extOrderId)) {
        const remoteOpen = openOrdersFromApi!.find((o) => o.id === extOrderId);
        if (remoteOpen && remoteOpen.filledSize > 0) {
          if (remoteOpen.remainingSize <= 1e-6) {
            await this.finalizeLiveFill(order, remoteOpen.filledSize);
          } else {
            const prevFilled = (order as any).partialFilledShares ?? 0;
            const deltaFilled = Number((remoteOpen.filledSize - prevFilled).toFixed(4));
            if (deltaFilled > 1e-4) {
              (order as any).partialFilledShares = remoteOpen.filledSize;
              order.shares = Number(Math.max(0, remoteOpen.remainingSize).toFixed(4));
              order.sizeUsd = Number((order.shares * order.price).toFixed(4));
              const inv = this.getOrCreateInventory(order.slug);
              const deltaCost = Number((deltaFilled * order.price).toFixed(4));
              if (order.side === 'BUY_YES') {
                if (inv.yesShares <= 1e-4) inv.yesOpenedAt = Date.now();
                inv.yesShares = Number((inv.yesShares + deltaFilled).toFixed(4));
                inv.yesCostUsd = Number((inv.yesCostUsd + deltaCost).toFixed(4));
              } else {
                if (inv.noShares <= 1e-4) inv.noOpenedAt = Date.now();
                inv.noShares = Number((inv.noShares + deltaFilled).toFixed(4));
                inv.noCostUsd = Number((inv.noCostUsd + deltaCost).toFixed(4));
              }
            }
          }
        }
        continue;
      }

      if (hasGetOrder) {
        const remoteOrder = await this.tradingService!.getOrder!(extOrderId);
        if (remoteOrder) {
          const st = remoteOrder.status.toUpperCase();

          if (
            st === 'MATCHED' ||
            st === 'FILLED' ||
            (remoteOrder.originalSize > 0 && remoteOrder.filledSize >= remoteOrder.originalSize - 1e-6)
          ) {
            const prevFilled = (order as any).partialFilledShares ?? 0;
            const finalShares =
              remoteOrder.filledSize > 0
                ? Number(Math.max(0, remoteOrder.filledSize - prevFilled).toFixed(4))
                : order.shares;
            if (finalShares > 0) {
              await this.finalizeLiveFill(order, finalShares);
            } else {
              order.status = 'FILLED';
              order.filledAt = Date.now();
            }
            continue;
          }

          if (st === 'CANCELLED' || st === 'CANCELED' || st === 'EXPIRED') {
            order.status = 'CANCELLED';
            const existingSuppressUntil = this.suppressedLegUntil.get(`${order.slug}:${order.side}`) ?? 0;
            if (existingSuppressUntil <= Date.now()) {
              this.suppressedLegUntil.set(`${order.slug}:${order.side}`, Date.now() + 15 * 60 * 1000);
            }
            this.orders.delete(localId);
            console.log(
              'PASSIVE_MM',
              `🗑️ [LIVE LIMIT] Ordem ${localId} (${extOrderId}) fechada como ${st}.`
            );
            continue;
          }
        }
      }
    }
  }

  private async finalizeLiveFill(order: DryRunQuoteOrder, filledShares: number): Promise<void> {
    if (order.status === 'FILLED') return;

    const actualShares = Number(Math.max(0, filledShares).toFixed(4));
    const actualCostUsd = Number((actualShares * order.price).toFixed(4));
    const market = this.candidates.get(order.slug);

    const syntheticTrade: SmartMoneyTrade = {
      traderAddress: `PassiveMM-${order.side}`,
      marketSlug: order.slug,
      side: 'BUY',
      size: actualShares,
      price: order.price,
      tokenId: order.tokenId,
      conditionId: order.conditionId ?? market?.conditionId,
      traderName: `PassiveMM (${order.side})`,
      timestamp: Date.now(),
      isSmartMoney: false,
      endDate: order.endDate ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      outcome: order.outcome,
      strategy: 'MARKET_MAKING',
    };

    console.log(
      'PASSIVE_MM',
      `✅ [LIVE LIMIT FILLED] ${order.id} | ${order.slug} | ${order.side} | ${actualShares} sh @ $${order.price.toFixed(3)} ($${actualCostUsd.toFixed(2)})`
    );

    await this.applyFilledOrder(order, market, actualShares, false, this.currentCallbacks);
    await this.currentCallbacks.onTrade?.(syntheticTrade, { success: true });
  }

  private logStatus(): void {
    const openOrders = Array.from(this.orders.values()).filter((o) => o.status === 'OPEN');
    const openCount = openOrders.length;
    const filledCount = Array.from(this.orders.values()).filter((o) => o.status === 'FILLED').length;
    const totalRealizedPnl = Array.from(this.inventories.values()).reduce(
      (acc, i) => acc + i.realizedPairPnlUsd,
      0
    );

    const openDetails = openOrders.map((o) => {
      const outcome = o.outcome.toUpperCase();
      const tok = o.tokenId ? o.tokenId.slice(-8) : 'none';
      const entry = o.tokenId ? this.bookCache.get(o.tokenId) : undefined;
      const askStr =
        typeof entry?.bestAsk === 'number' && entry.bestAsk > 0 ? `$${entry.bestAsk.toFixed(3)}` : 'N/A';
      const bidStr =
        typeof entry?.bestBid === 'number' && entry.bestBid > 0 ? `$${entry.bestBid.toFixed(3)}` : 'N/A';
      const diffSuffix =
        typeof entry?.bestAsk === 'number' && entry.bestAsk > 0
          ? ` (dif: $${(entry.bestAsk - o.price).toFixed(3)})`
          : '';

      return `${o.slug} [${outcome} ${o.shares.toFixed(1)} @ $${o.price.toFixed(3)} | tok:${tok} | WS bid/ask: ${bidStr}/${askStr}${diffSuffix}]`;
    });

    const pendingDetails: string[] = [];
    for (const inv of this.inventories.values()) {
      const diff = Number((inv.yesShares - inv.noShares).toFixed(4));
      if (Math.abs(diff) <= 1e-4) continue;

      const missingSide: 'BUY_YES' | 'BUY_NO' = diff > 0 ? 'BUY_NO' : 'BUY_YES';
      const missingOutcome = missingSide === 'BUY_YES' ? 'YES' : 'NO';
      const missingQty = Math.abs(diff);

      const openLeg = openOrders.find((o) => o.slug === inv.slug && o.side === missingSide);
      const tokenId =
        openLeg?.tokenId ??
        (missingSide === 'BUY_YES'
          ? inv.yesTokenId ?? this.candidates.get(inv.slug)?.yesTokenId ?? this.findTokenIdFromHistory(inv.slug, 'Yes')
          : inv.noTokenId ?? this.candidates.get(inv.slug)?.noTokenId ?? this.findTokenIdFromHistory(inv.slug, 'No'));

      const tok = tokenId ? tokenId.slice(-8) : 'none';
      const entry = tokenId ? this.bookCache.get(tokenId) : undefined;
      const orderStr = openLeg ? `$${openLeg.price.toFixed(3)}` : 'sem ordem';
      const askStr =
        typeof entry?.bestAsk === 'number' && entry.bestAsk > 0 ? `$${entry.bestAsk.toFixed(3)}` : 'N/A';
      const bidStr =
        typeof entry?.bestBid === 'number' && entry.bestBid > 0 ? `$${entry.bestBid.toFixed(3)}` : 'N/A';

      pendingDetails.push(
        `${inv.slug} [falta ${missingQty.toFixed(1)} ${missingOutcome} | tok:${tok} | ordem: ${orderStr} | WS bid/ask: ${bidStr}/${askStr}]`
      );
    }

    const openSuffix = openDetails.length > 0 ? ` | Abertas: ${openDetails.join(' ; ')}` : '';
    const pendingSuffix = pendingDetails.length > 0 ? ` | Pendentes: ${pendingDetails.join(' ; ')}` : '';

    console.log(
      'PASSIVE_MM',
      `📈 Estado: ${openCount} abertas | ${filledCount} preenchidas | PnL pares fechado: $${totalRealizedPnl.toFixed(4)} | WS eventos: ${this.wsEventsCount}${openSuffix}${pendingSuffix}`
    );
  }

  private async rehydrateExistingState(config: PassiveQuotingConfig): Promise<void> {
    const positionsMap = typeof config.positions === 'function' ? config.positions() : null;
    const activeMmSlugs = new Set<string>();
    const slugByTokenOrCondition = new Map<string, string>();

    if (positionsMap && positionsMap.size > 0) {
      for (const [key, rawPos] of positionsMap.entries()) {
        const pos = rawPos as any;
        const posSlug = String(pos?.marketSlug ?? pos?.slug ?? '').trim();
        const posToken = String(pos?.tokenId ?? pos?.asset ?? '').trim();
        const posCond = String(pos?.conditionId ?? pos?.market ?? '').trim();
        if (posSlug && posToken) slugByTokenOrCondition.set(posToken, posSlug);
        if (posSlug && posCond) slugByTokenOrCondition.set(posCond, posSlug);

        const isMmPos =
          pos?.strategy === 'MARKET_MAKING' ||
          String(pos?.traderAddress ?? '').startsWith('PassiveMM-') ||
          String(key).includes('PassiveMM');

        if (!isMmPos) continue;

        const slug = posSlug;
        const shares = Number(pos?.size ?? 0);
        const avgPrice = Number(pos?.avgEntryPrice ?? pos?.avgPrice ?? 0);
        const outcomeRaw = String(pos?.outcome ?? '').toLowerCase();
        const isNo =
          outcomeRaw === 'no' ||
          outcomeRaw === 'down' ||
          String(key).toLowerCase().endsWith('-no');
        const outcome: 'Yes' | 'No' = isNo ? 'No' : 'Yes';
        const side: 'BUY_YES' | 'BUY_NO' = isNo ? 'BUY_NO' : 'BUY_YES';

        if (!slug || shares <= 0) continue;
        activeMmSlugs.add(slug);

        const inv = this.getOrCreateInventory(slug);

        const resolvedTokenId =
          posToken ||
          (outcome === 'Yes'
            ? this.candidates.get(slug)?.yesTokenId ?? this.findTokenIdFromHistory(slug, 'Yes') ?? ''
            : this.candidates.get(slug)?.noTokenId ?? this.findTokenIdFromHistory(slug, 'No') ?? '');

        if (resolvedTokenId) {
          if (outcome === 'Yes' && !inv.yesTokenId) inv.yesTokenId = resolvedTokenId;
          if (outcome === 'No' && !inv.noTokenId) inv.noTokenId = resolvedTokenId;
          slugByTokenOrCondition.set(resolvedTokenId, slug);
        }

        const existingSideShares = outcome === 'Yes' ? inv.yesShares : inv.noShares;

        // Se o inventário em memória está inflacionado face à posição real, corrige para baixo
        if (!(config.dryRun ?? true) && existingSideShares > shares + 1e-4) {
          const ratio = shares / existingSideShares;
          if (outcome === 'Yes') {
            inv.yesShares = Number(shares.toFixed(4));
            inv.yesCostUsd = Number((inv.yesCostUsd * ratio).toFixed(4));
          } else {
            inv.noShares = Number(shares.toFixed(4));
            inv.noCostUsd = Number((inv.noCostUsd * ratio).toFixed(4));
          }
          console.log(
            'PASSIVE_MM',
            `🔧 Inventário ajustado para posição real: ${slug} [${outcome} ${existingSideShares.toFixed(2)} -> ${shares.toFixed(2)}]`
          );
          continue;
        }

        if (existingSideShares >= shares - 1e-4) {
          continue;
        }

        const missingSharesToSync = Number((shares - existingSideShares).toFixed(4));
        const costUsd = Number((missingSharesToSync * avgPrice).toFixed(4));
        const openedAt = Number(pos?.openedAt ?? pos?.timestamp ?? Date.now());

        if (outcome === 'Yes') {
          if (!inv.yesOpenedAt) inv.yesOpenedAt = openedAt;
          inv.yesShares = Number((inv.yesShares + missingSharesToSync).toFixed(4));
          inv.yesCostUsd = Number((inv.yesCostUsd + costUsd).toFixed(4));
        } else {
          if (!inv.noOpenedAt) inv.noOpenedAt = openedAt;
          inv.noShares = Number((inv.noShares + missingSharesToSync).toFixed(4));
          inv.noCostUsd = Number((inv.noCostUsd + costUsd).toFixed(4));
        }

        const id = `pmm_rehydrated_${++this.orderSeq}`;
        this.orders.set(id, {
          id,
          slug,
          conditionId: posCond || undefined,
          side,
          outcome,
          tokenId: resolvedTokenId,
          price: avgPrice,
          sizeUsd: costUsd,
          shares: missingSharesToSync,
          createdAt: openedAt,
          filledAt: openedAt,
          status: 'FILLED',
        });

        console.log(
          'PASSIVE_MM',
          `♻️ Rehidratada posição FILLED: ${slug} [${outcome} ${missingSharesToSync.toFixed(2)} @ $${avgPrice.toFixed(3)}]`
        );
      }
    }

    if (!(config.dryRun ?? true) && positionsMap !== null) {
      for (const [slug, inv] of this.inventories.entries()) {
        if ((inv.yesShares > 1e-4 || inv.noShares > 1e-4) && !activeMmSlugs.has(slug)) {
          inv.yesShares = 0;
          inv.noShares = 0;
          inv.yesCostUsd = 0;
          inv.noCostUsd = 0;
          inv.yesOpenedAt = undefined;
          inv.noOpenedAt = undefined;
          console.log(
            'PASSIVE_MM',
            `🧹 Inventário limpo para ${slug}: posição já não existe na carteira.`
          );
        }
      }
    }

    if (!this.hasRehydratedOpenOrders && !(config.dryRun ?? true)) {
      const getOpenFn =
        (this.tradingService as any)?.getOpenOrders ??
        (this.tradingService as any)?.getOrders;

      if (typeof getOpenFn !== 'function') {
        this.hasRehydratedOpenOrders = true;
        console.warn('PASSIVE_MM', '⚠️ tradingService não expõe getOpenOrders/getOrders para rehidratar.');
        return;
      }

      try {
        const openOrders = await getOpenFn.call(this.tradingService);

        if (Array.isArray(openOrders)) {
          console.log('PASSIVE_MM', `🔎 Encontradas ${openOrders.length} ordem(ns) aberta(s) na CLOB.`);
          const existingOrdersList = Array.from(this.orders.values());
          const rehydratedFilledOrders = existingOrdersList.filter((o) => o.status === 'FILLED');
          let unresolvedCount = 0;

          for (const remote of openOrders as any[]) {
            const extId = String(remote?.id ?? remote?.orderId ?? remote?.order_id ?? '').trim();
            if (!extId) continue;

            const alreadyTracked = Array.from(this.orders.values()).some(
              (o) => o.orderId === extId || o.id === extId
            );
            if (alreadyTracked) continue;

            const tokenId = String(
              remote?.asset_id ?? remote?.tokenId ?? remote?.token_id ?? remote?.asset ?? ''
            ).trim();
            if (!tokenId) continue;

            const remoteConditionId = String(
              remote?.market ?? remote?.conditionId ?? remote?.condition_id ?? ''
            ).trim();

            const matchedCandidate = Array.from(this.candidates.values()).find(
              (c) =>
                c.yesTokenId === tokenId ||
                c.noTokenId === tokenId ||
                (remoteConditionId && c.conditionId === remoteConditionId)
            );

            const matchedExistingOrder = existingOrdersList.find(
              (o) =>
                (o.tokenId && o.tokenId === tokenId) ||
                (remoteConditionId && o.conditionId && o.conditionId === remoteConditionId)
            );

            const matchedFilledOrder =
              rehydratedFilledOrders.find(
                (o) =>
                  (remote?.marketSlug && o.slug === String(remote.marketSlug).trim()) ||
                  (remote?.slug && o.slug === String(remote.slug).trim()) ||
                  (remoteConditionId && o.conditionId && o.conditionId === remoteConditionId) ||
                  (o.tokenId && o.tokenId === tokenId)
              ) ??
              rehydratedFilledOrders.find((o) => {
                if (!matchedCandidate) return false;
                return (
                  (matchedCandidate.yesTokenId === o.tokenId || matchedCandidate.noTokenId === o.tokenId) &&
                  (matchedCandidate.yesTokenId === tokenId || matchedCandidate.noTokenId === tokenId)
                );
              });

            let resolvedSlug = String(
              remote?.marketSlug ??
              remote?.slug ??
              remote?.market_slug ??
              matchedCandidate?.slug ??
              matchedExistingOrder?.slug ??
              matchedFilledOrder?.slug ??
              slugByTokenOrCondition.get(tokenId) ??
              (remoteConditionId ? slugByTokenOrCondition.get(remoteConditionId) : '') ??
              ''
            ).trim();

            if (!resolvedSlug && tokenId) {
              try {
                const url = `https://gamma-api.polymarket.com/markets?clob_token_ids=${encodeURIComponent(tokenId)}`;
                const data = await this.safeFetchJson<any[]>(url);
                const m = Array.isArray(data) ? data[0] : null;
                if (m) {
                  if (m?.slug) {
                    resolvedSlug = String(m.slug).trim();
                    const rawTokens = m?.clobTokenIds;
                    const tokenIds: string[] = Array.isArray(rawTokens)
                      ? rawTokens.map((t: unknown) => String(t ?? '').trim()).filter(Boolean)
                      : typeof rawTokens === 'string'
                        ? JSON.parse(rawTokens).map((t: unknown) => String(t ?? '').trim()).filter(Boolean)
                        : [];

                    const inv = this.getOrCreateInventory(resolvedSlug);
                    if (m?.conditionId && !inv.conditionId) inv.conditionId = String(m.conditionId).trim();
                    if (tokenIds[0] && !inv.yesTokenId) inv.yesTokenId = tokenIds[0];
                    if (tokenIds[1] && !inv.noTokenId) inv.noTokenId = tokenIds[1];

                    slugByTokenOrCondition.set(tokenId, resolvedSlug);
                    if (m?.conditionId) {
                      slugByTokenOrCondition.set(String(m.conditionId).trim(), resolvedSlug);
                    }
                  }
                }
              } catch {
                // Ignora falha pontual de rede e segue para a verificação seguinte
              }
            }

            if (!resolvedSlug) {
              unresolvedCount++;
              console.warn(
                'PASSIVE_MM',
                `⚠️ Ordem OPEN ignorada na rehidratação por falta de slug legível (tokenId=${tokenId.slice(0, 14)}..., id=${extId})`
              );
              continue;
            }
            const slug = resolvedSlug;

            const invForSlug = this.inventories.get(slug);
            const outcomeRaw = String(remote?.outcome ?? '').trim().toLowerCase();
            let outcome: 'Yes' | 'No';
            if (
              matchedCandidate?.noTokenId === tokenId ||
              invForSlug?.noTokenId === tokenId ||
              outcomeRaw === 'no' ||
              outcomeRaw === 'down'
            ) {
              outcome = 'No';
            } else if (
              matchedCandidate?.yesTokenId === tokenId ||
              invForSlug?.yesTokenId === tokenId ||
              outcomeRaw === 'yes' ||
              outcomeRaw === 'up'
            ) {
              outcome = 'Yes';
            } else if (matchedFilledOrder && matchedFilledOrder.tokenId && matchedFilledOrder.tokenId !== tokenId) {
              outcome = matchedFilledOrder.outcome === 'Yes' ? 'No' : 'Yes';
            } else if (matchedFilledOrder && matchedFilledOrder.tokenId === tokenId) {
              outcome = matchedFilledOrder.outcome;
            } else {
              outcome = 'Yes';
            }

            const side: 'BUY_YES' | 'BUY_NO' = outcome === 'No' ? 'BUY_NO' : 'BUY_YES';

            const duplicateOpenOrder = Array.from(this.orders.values()).some(
              (o) =>
                o.status === 'OPEN' &&
                (o.tokenId === tokenId || (o.slug === slug && o.side === side))
            );
            if (duplicateOpenOrder) {
              console.log(
                'PASSIVE_MM',
                `⏭️ Ordem OPEN duplicada ignorada na rehidratação: ${slug} [${outcome} | tok:${tokenId.slice(-8)} | id:${extId}]`
              );
              continue;
            }

            const price = Number(remote?.price ?? 0);
            const shares = Number(
              remote?.remainingSize ??
              remote?.size_remaining ??
              remote?.originalSize ??
              remote?.original_size ??
              remote?.size ??
              0
            );
            if (price <= 0 || shares <= 0) continue;

            const sizeUsd = Number((shares * price).toFixed(4));
            const id = `pmm_open_${++this.orderSeq}`;

            const cachedForToken = this.bookCache.get(tokenId);
            console.log(
              'PASSIVE_MM',
              `🔍 [REHYDRATE_DEBUG] slug=${slug} | outcome=${outcome} (${side}) | tokenId=...${tokenId.slice(-8)} | cand=${Boolean(matchedCandidate)} | remotePrice=${price} | cacheAsk=${cachedForToken?.bestAsk ?? 'N/A'} | cacheBid=${cachedForToken?.bestBid ?? 'N/A'}`
            );

            this.orders.set(id, {
              id,
              orderId: extId,
              slug,
              conditionId: matchedCandidate?.conditionId ?? invForSlug?.conditionId ?? (remoteConditionId || undefined),
              question: matchedCandidate?.question,
              side,
              outcome,
              tokenId,
              price,
              sizeUsd,
              shares,
              createdAt: Date.now(),
              status: 'OPEN',
            });

            console.log(
              'PASSIVE_MM',
              `♻️ Rehidratada ordem OPEN: ${slug} [${outcome} ${shares.toFixed(2)} @ $${price.toFixed(3)} | id: ${extId}]`
            );
          }

          if (unresolvedCount === 0) {
            this.hasRehydratedOpenOrders = true;
          }
        } else {
          this.hasRehydratedOpenOrders = true;
        }
      } catch (err) {
        console.warn(
          'PASSIVE_MM',
          `⚠️ Falha ao rehidratar ordens abertas: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const extraTokens: string[] = [];
    for (const inv of this.inventories.values()) {
      if (inv.yesTokenId) extraTokens.push(inv.yesTokenId);
      if (inv.noTokenId) extraTokens.push(inv.noTokenId);
    }
    for (const ord of this.orders.values()) {
      if (ord.status === 'OPEN' && ord.tokenId) extraTokens.push(ord.tokenId);
    }
    if (extraTokens.length > 0) {
      this.subscribeAssets(extraTokens);
    }
  }

  public markRecentMerge(slug: string): void {
    this.recentMergeAt.set(slug, Date.now());
  }

  public hasMarket(slug: string): boolean {
    if (!slug) return false;
    if (this.candidates.has(slug)) return true;
    const inv = this.inventories.get(slug);
    if (inv && (inv.yesShares > 1e-4 || inv.noShares > 1e-4 || inv.completedPairs > 0)) {
      return true;
    }
    return Array.from(this.orders.values()).some((o) => o.slug === slug && o.status === 'OPEN');
  }

  private async ensureInventoryTokens(inv: PassiveMarketInventory): Promise<void> {
    const candidate = this.candidates.get(inv.slug);
    if (candidate?.conditionId && !inv.conditionId) inv.conditionId = candidate.conditionId;
    if (candidate?.yesTokenId && !inv.yesTokenId) inv.yesTokenId = candidate.yesTokenId;
    if (candidate?.noTokenId && !inv.noTokenId) inv.noTokenId = candidate.noTokenId;

    if (!inv.yesTokenId) {
      inv.yesTokenId = this.findTokenIdFromHistory(inv.slug, 'Yes');
    }
    if (!inv.noTokenId) {
      inv.noTokenId = this.findTokenIdFromHistory(inv.slug, 'No');
    }

    if (!inv.yesTokenId || !inv.noTokenId) {
      try {
        const url = `https://gamma-api.polymarket.com/markets?slug=${encodeURIComponent(inv.slug)}`;
        const data = await this.safeFetchJson<any[]>(url);
        const market = Array.isArray(data) ? data[0] : null;
        if (market) {
          const rawTokens = market?.clobTokenIds;
          const tokenIds: string[] = Array.isArray(rawTokens)
            ? rawTokens.map((t: unknown) => String(t ?? '').trim()).filter(Boolean)
            : typeof rawTokens === 'string'
              ? JSON.parse(rawTokens).map((t: unknown) => String(t ?? '').trim()).filter(Boolean)
              : [];

          if (!inv.conditionId && market?.conditionId) {
            inv.conditionId = String(market.conditionId).trim();
          }
          if (!inv.yesTokenId && tokenIds[0]) {
            inv.yesTokenId = tokenIds[0];
          }
          if (!inv.noTokenId && tokenIds[1]) {
            inv.noTokenId = tokenIds[1];
          }
        }
      } catch {
        // Falha pontual de rede: segue sem bloquear o tick
      }
    }

    const tokensToWatch = [inv.yesTokenId, inv.noTokenId].filter((t): t is string => Boolean(t));
    if (tokensToWatch.length > 0) {
      this.subscribeAssets(tokensToWatch);
    }
  }

  private async safeFetchJson<T = unknown>(url: string): Promise<T | null> {
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const raw = await res.text();
      if (!raw || !raw.trim()) return null;
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
}