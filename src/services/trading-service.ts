/**
 * TradingService
 *
 * Trading service using official @polymarket/clob-client.
 *
 * Provides:
 * - Order creation (limit, market)
 * - Order management (cancel, query)
 * - Rewards tracking
 * - Balance management
 *
 * Note: Market data methods have been moved to MarketService.
 */

import {
  Chain,
  ClobClient,
  OrderType as ClobOrderType,
  Side as ClobSide,
  type Trade as ClobTrade,
  type OpenOrder,
  type TickSize,
} from '@polymarket/clob-client-v2';

import { Wallet } from 'ethers';
import { createWalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { polygon } from 'viem/chains';
import { http } from 'viem/tempo';
import { CTFClient } from '../clients/ctf-client.js';
import { ErrorCode, PolymarketError } from '../core/errors.js';
import { ApiType, RateLimiter } from '../core/rate-limiter.js';
import type { Side } from '../core/types.js';
import type { UnifiedCache } from '../core/unified-cache.js';

// Chain IDs
export const POLYGON_MAINNET = 137;
export const POLYGON_AMOY = 80002;

// CLOB Host
const CLOB_HOST = 'https://clob.polymarket.com';

// ============================================================================
// Polymarket Order Minimums
// ============================================================================
// These are enforced by Polymarket's CLOB API. Orders below these limits will
// be rejected with errors like:
// - "invalid amount for a marketable BUY order ($X), min size: $1"
// - "Size (X) lower than the minimum: 5"
//
// Strategies should ensure orders meet these requirements BEFORE sending.
// ============================================================================

/** Minimum order value in USDC (price * size >= MIN_ORDER_VALUE) */
export const MIN_ORDER_VALUE_USDC = 1;

/** Minimum order size in shares */
export const MIN_ORDER_SIZE_SHARES = 5;

// ============================================================================
// Types
// ============================================================================

// Side and OrderType are imported from core/types.ts
// Re-export for backward compatibility
export type { OrderType, Side } from '../core/types.js';

export interface ApiCredentials {
  key: string;
  secret: string;
  passphrase: string;
}

export interface TradingServiceConfig {

  /** Private key for signing */
  privateKey: string;
  /** RPC URL for CTF operations */
  rpcUrl?: string;
  /** Chain ID (default: Polygon mainnet 137) */
  chainId?: number;
  /** Pre-generated API credentials (optional) */
  credentials?: ApiCredentials;
  funderAddress?: string;
}

// Order types
export interface LimitOrderParams {
  tokenId: string;
  side: Side;
  price: number;
  size: number;
  orderType?: 'GTC' | 'GTD';
  expiration?: number;
}

export interface MarketOrderParams {
  tokenId: string;
  side: Side;
  amount: number;
  price?: number;
  orderType?: 'FOK' | 'FAK';
}

export interface Order {
  id: string;
  status: string;
  tokenId: string;
  side: Side;
  price: number;
  originalSize: number;
  filledSize: number;
  remainingSize: number;
  associateTrades: string[];
  createdAt: number;
}

export interface OrderResult {
  success: boolean;
  orderId?: string;
  orderIds?: string[];
  errorMsg?: string;
  transactionHashes?: string[];
}

export interface TradeInfo {
  id: string;
  tokenId: string;
  side: Side;
  price: number;
  size: number;
  fee: number;
  timestamp: number;
}

// Rewards types
export interface UserEarning {
  date: string;
  conditionId: string;
  assetAddress: string;
  makerAddress: string;
  earnings: number;
  assetRate: number;
}

export interface MarketReward {
  conditionId: string;
  question: string;
  marketSlug: string;
  eventSlug: string;
  rewardsMaxSpread: number;
  rewardsMinSize: number;
  tokens: Array<{ tokenId: string; outcome: string; price: number }>;
  rewardsConfig: Array<{
    assetAddress: string;
    startDate: string;
    endDate: string;
    ratePerDay: number;
    totalRewards: number;
  }>;
}

export interface PolymarketBalances {
  freeBalance: string;
  positionsBalance: string;
  pnlBalance: string;
  wins: number;
  losses: number;
  consecutiveLosses: number;
  consecutiveWins: number;
  cryptoPnl: string;
  nonCryptoPnl: string;
}

// ============================================================================
// TradingService Implementation
// ============================================================================

export class TradingService {
  private clobClient: ClobClient | null = null;
  private wallet: Wallet;
  private chainId: Chain;
  private credentials: ApiCredentials | null = null;
  private initialized = false;
  private tickSizeCache: Map<string, string> = new Map();
  private negRiskCache: Map<string, boolean> = new Map();
  private privateKey: string;
  private funderAddress?: string;
  private rpc?: string;
  private ctf: CTFClient | null = null;

  constructor(
    private rateLimiter: RateLimiter,
    private cache: UnifiedCache,
    private config: TradingServiceConfig
  ) {
    this.wallet = new Wallet(config.privateKey);
    this.chainId = (config.chainId || POLYGON_MAINNET) as Chain;
    this.credentials = config.credentials || null;
    this.privateKey = config.privateKey
    this.funderAddress = config.funderAddress
    this.rpc = config.rpcUrl
  }

  // ============================================================================
  // Initialization
  // ============================================================================
  async initialize_(): Promise<void> {
    if (this.initialized) return;

    const host = 'https://clob.polymarket.com';
    const chainId = 137;

    // Configurar a conta e o signatário com Viem
    const privateKey = this.privateKey || process.env.PRIVATE_KEY;
    if (!privateKey) {
      throw new Error('❌ Chave privada não encontrada na configuração ou variáveis de ambiente.');
    }
    const account = privateKeyToAccount(privateKey as `0x${string}`);
    const walletClient = createWalletClient({
      account,
      chain: polygon,
      transport: http(),
    });

    // 1. Cliente L1 apenas com o signer para derivar/criar as credenciais da API
    const tempClient = new ClobClient({
      host,
      chain: chainId,
      signer: walletClient,
    });

    if (!this.credentials) {
      // Deriva ou cria as credenciais oficiais da V2
      const creds = await tempClient.createOrDeriveApiKey();
      this.credentials = {
        key: creds.key,
        secret: creds.secret,
        passphrase: creds.passphrase,
      };
    }

    // 2. Instancia o cliente definitivo com autenticação L1 (signer) e L2 (creds)
    this.clobClient = new ClobClient({
      host,
      chain: chainId,
      signer: walletClient,
      creds: {
        key: this.credentials.key,
        secret: this.credentials.secret,
        passphrase: this.credentials.passphrase,
      },
    });

    this.initialized = true;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    const host = 'https://clob.polymarket.com';
    const chainId = 137;

    const privateKey = this.privateKey || process.env.PRIVATE_KEY;
    if (!privateKey) {
      throw new Error('❌ Chave privada não encontrada na configuração ou variáveis de ambiente.');
    }
    const account = privateKeyToAccount(privateKey as `0x${string}`);
    const walletClient = createWalletClient({
      account,
      chain: polygon,
      transport: http(),
    });

    // Podes colocar o endereço da tua Proxy/Deposit Wallet diretamente aqui ou ler de uma variável de ambiente (ex: process.env.FUNDER_ADDRESS)
    //const funderAddress = process.env.FUNDER_ADDRESS || '0xA54565850546fA81E11880F493749c7a07Aa7eDF'; // <--- COLOCA AQUI O ENDEREÇO DA PROXY WALLET
    const signatureType = 3; // 1 para Poly Proxy (ou 2 se for Gnosis Safe)

    // 1. Cliente L1 com o funder e signatureType
    const tempClient = new ClobClient({
      host,
      chain: chainId,
      signer: walletClient,
      signatureType: signatureType,
      funderAddress: this.funderAddress,
    });

    if (!this.credentials) {
      const creds = await tempClient.createOrDeriveApiKey();
      this.credentials = {
        key: creds.key,
        secret: creds.secret,
        passphrase: creds.passphrase,
      };
    }
    console.log('🔍 [DEBUG CONEXÃO POLYMARKET]', {
      host,
      chainId,
      signerAddress: account.address,
      signatureType,
      funderAddress: this.funderAddress,
      hasExistingCreds: !!this.credentials,
    });

    // 2. Instancia o cliente definitivo também com o funder e signatureType
    this.clobClient = new ClobClient({
      host,
      chain: chainId,
      signer: walletClient,
      creds: {
        key: this.credentials.key,
        secret: this.credentials.secret,
        passphrase: this.credentials.passphrase,
      },
      signatureType: signatureType,
      funderAddress: this.funderAddress,
    });

    this.initialized = true;
  }

  /**
   * Try to derive existing API key first, create new one if not exists.
   * This is the reverse of official createOrDeriveApiKey() to avoid
   * 400 "Could not create api key" error log for existing keys.
   */
  private async deriveOrCreateApiKey(): Promise<{ key: string; secret: string; passphrase: string }> {
    // First try to derive existing key (most common case for existing users)
    const derived = await this.clobClient!.deriveApiKey();
    if (derived.key) {
      return derived;
    }

    // Derive failed (key doesn't exist), create new key (first-time users)
    const created = await this.clobClient!.createApiKey();
    if (!created.key) {
      throw new PolymarketError(
        ErrorCode.AUTH_FAILED,
        'Failed to create or derive API key. Wallet may not be registered on Polymarket.'
      );
    }
    return created;
  }

  private async ensureInitialized(): Promise<ClobClient> {
    if (!this.initialized || !this.clobClient) {
      await this.initialize();
    }
    return this.clobClient!;
  }

  // ============================================================================
  // Trading Helpers
  // ============================================================================

  /**
   * Get tick size for a token
   */
  async getTickSize(tokenId: string): Promise<TickSize> {
    if (this.tickSizeCache.has(tokenId)) {
      return this.tickSizeCache.get(tokenId)! as TickSize;
    }

    const client = await this.ensureInitialized();
    const tickSize = await client.getTickSize(tokenId);
    this.tickSizeCache.set(tokenId, tickSize);
    return tickSize;
  }

  /**
   * Check if token is neg risk
   */
  async isNegRisk(tokenId: string): Promise<boolean> {
    if (this.negRiskCache.has(tokenId)) {
      return this.negRiskCache.get(tokenId)!;
    }

    const client = await this.ensureInitialized();
    const negRisk = await client.getNegRisk(tokenId);
    this.negRiskCache.set(tokenId, negRisk);
    return negRisk;
  }

  // ============================================================================
  // Order Creation
  // ============================================================================

  /**
   * Create and post a limit order
   *
   * Note: Polymarket enforces minimum order requirements:
   * - Minimum size: 5 shares (MIN_ORDER_SIZE_SHARES)
   * - Minimum value: $1 USDC (MIN_ORDER_VALUE_USDC)
   *
   * Orders below these limits will be rejected by the API.
   */
  async createLimitOrder(params: LimitOrderParams): Promise<OrderResult> {
    if (params.size < MIN_ORDER_SIZE_SHARES) {
      return {
        success: false,
        errorMsg: `Order size (${params.size}) is below Polymarket minimum (${MIN_ORDER_SIZE_SHARES} shares)`,
      };
    }

    const orderValue = params.price * params.size;
    if (orderValue < MIN_ORDER_VALUE_USDC) {
      return {
        success: false,
        errorMsg: `Order value ($${orderValue.toFixed(2)}) is below Polymarket minimum ($${MIN_ORDER_VALUE_USDC})`,
      };
    }

    const client = await this.ensureInitialized();

    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      try {
        const [tickSize, negRisk] = await Promise.all([
          this.getTickSize(params.tokenId),
          this.isNegRisk(params.tokenId),
        ]);

        const orderType = params.orderType === 'GTD' ? ClobOrderType.GTD : ClobOrderType.GTC;

        const result = await client.createAndPostOrder(
          {
            tokenID: params.tokenId,
            side: params.side === 'BUY' ? ClobSide.BUY : ClobSide.SELL,
            price: params.price,
            size: params.size,
            expiration: params.expiration || 0,
          },
          { tickSize, negRisk },
          orderType
        );

        const success = result.success === true ||
          (result.success !== false &&
            (result.orderID !== undefined && result.orderID !== ''));

        return {
          success,
          orderId: result.orderID,
          errorMsg: result.errorMsg,
          transactionHashes: result.transactionsHashes || [],
        };
      } catch (error) {
        return {
          success: false,
          errorMsg: `Order failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    });
  }

  /**
   * Create and post a market order
   *
   * Note: Polymarket enforces minimum order requirements:
   * - Minimum value: $1 USDC (MIN_ORDER_VALUE_USDC)
   *
   * Market orders below this limit will be rejected by the API.
   */
  async createMarketOrder(params: MarketOrderParams): Promise<OrderResult> {
    if (params.amount < MIN_ORDER_VALUE_USDC) {
      return {
        success: false,
        errorMsg: `Order amount ($${params.amount.toFixed(2)}) is below Polymarket minimum ($${MIN_ORDER_VALUE_USDC})`,
      };
    }

    const client = await this.ensureInitialized();

    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      try {
        const [tickSize, negRisk] = await Promise.all([
          this.getTickSize(params.tokenId),
          this.isNegRisk(params.tokenId),
        ]);

        const orderType = params.orderType === 'FAK' ? ClobOrderType.FAK : ClobOrderType.FOK;

        const result = await client.createAndPostMarketOrder(
          {
            tokenID: params.tokenId,
            side: params.side === 'BUY' ? ClobSide.BUY : ClobSide.SELL,
            amount: params.amount,
            price: params.price,
          },
          { tickSize, negRisk },
          orderType
        );

        // Adiciona este log temporário para inspecionar o que a API devolve
        if (!result || result.success !== true) {
          console.error("DEBUG_CLOB_RESULT:", JSON.stringify(result, null, 2));
        }

        /** 
        const success = result.success === true ||
          (result.success !== false &&
            (result.orderID !== undefined && result.orderID !== ''));

        **/

        // --- CORREÇÃO AQUI ---
        // Garante que se houver um campo 'error' ou um status de erro (ex: 400), nunca pode ser considerado sucesso
        const statusCode = result.status !== undefined ? Number(result.status) : 200;
        // Se o status for 400 ou superior, consideramos imediatamente que houve erro
        const hasError = statusCode >= 400 || result.success === false;
        const success = !hasError && (result.success === true || (result.orderID !== undefined && result.orderID !== ''));

        return {
          success,
          orderId: result.orderID,
          errorMsg: result.errorMsg,
          transactionHashes: result.transactionsHashes || [],
        };
      } catch (error) {
        console.error("DEBUG_CATCH_ERROR:", error);
        return {
          success: false,
          errorMsg: `Market order failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    });
  }

  // ============================================================================
  // Order Management
  // ============================================================================

  async cancelOrder(orderId: string): Promise<OrderResult> {
    const client = await this.ensureInitialized();

    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      try {
        const result = await client.cancelOrder({ orderID: orderId });
        return { success: result.canceled ?? false, orderId };
      } catch (error) {
        throw new PolymarketError(
          ErrorCode.ORDER_FAILED,
          `Cancel failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
  }

  async cancelOrders(orderIds: string[]): Promise<OrderResult> {
    const client = await this.ensureInitialized();

    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      try {
        const result = await client.cancelOrders(orderIds);
        return { success: result.canceled ?? false, orderIds };
      } catch (error) {
        throw new PolymarketError(
          ErrorCode.ORDER_FAILED,
          `Cancel orders failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
  }

  async cancelAllOrders(): Promise<OrderResult> {
    const client = await this.ensureInitialized();

    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      try {
        const result = await client.cancelAll();
        return { success: result.canceled ?? false };
      } catch (error) {
        throw new PolymarketError(
          ErrorCode.ORDER_FAILED,
          `Cancel all failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
  }

  async getOpenOrders(marketId?: string): Promise<Order[]> {
    const client = await this.ensureInitialized();

    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      const orders = await client.getOpenOrders(marketId ? { market: marketId } : undefined);

      return orders.map((o: OpenOrder) => {
        const originalSize = Number(o.original_size) || 0;
        const filledSize = Number(o.size_matched) || 0;
        return {
          id: o.id,
          status: o.status,
          tokenId: o.asset_id,
          side: o.side.toUpperCase() as Side,
          price: Number(o.price) || 0,
          originalSize,
          filledSize,
          remainingSize: originalSize - filledSize,
          associateTrades: o.associate_trades || [],
          createdAt: o.created_at,
        };
      });
    });
  }

  async getTrades(marketId?: string): Promise<TradeInfo[]> {
    const client = await this.ensureInitialized();

    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      const trades = await client.getTrades(marketId ? { market: marketId } : undefined);

      return trades.map((t: ClobTrade) => ({
        id: t.id,
        tokenId: t.asset_id,
        side: t.side as Side,
        price: Number(t.price) || 0,
        size: Number(t.size) || 0,
        fee: Number(t.fee_rate_bps) || 0,
        timestamp: Number(t.match_time) || Date.now(),
      }));
    });
  }

  // ============================================================================
  // Rewards
  // ============================================================================

  async isOrderScoring(orderId: string): Promise<boolean> {
    const client = await this.ensureInitialized();
    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      const result = await client.isOrderScoring({ order_id: orderId });
      return result.scoring;
    });
  }

  async areOrdersScoring(orderIds: string[]): Promise<Record<string, boolean>> {
    const client = await this.ensureInitialized();
    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      return await client.areOrdersScoring({ orderIds });
    });
  }

  async getEarningsForDay(date: string): Promise<UserEarning[]> {
    const client = await this.ensureInitialized();
    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      const earnings = await client.getEarningsForUserForDay(date);
      return earnings.map(e => ({
        date: e.date,
        conditionId: e.condition_id,
        assetAddress: e.asset_address,
        makerAddress: e.maker_address,
        earnings: e.earnings,
        assetRate: e.asset_rate,
      }));
    });
  }

  async getCurrentRewards(): Promise<MarketReward[]> {
    const client = await this.ensureInitialized();
    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      const rewards = await client.getCurrentRewards();
      return rewards.map(r => ({
        conditionId: r.condition_id,
        question: r.question,
        marketSlug: r.market_slug,
        eventSlug: r.event_slug,
        rewardsMaxSpread: r.rewards_max_spread,
        rewardsMinSize: r.rewards_min_size,
        tokens: r.tokens.map(t => ({
          tokenId: t.token_id,
          outcome: t.outcome,
          price: t.price,
        })),
        rewardsConfig: r.rewards_config.map(c => ({
          assetAddress: c.asset_address,
          startDate: c.start_date,
          endDate: c.end_date,
          ratePerDay: c.rate_per_day,
          totalRewards: c.total_rewards,
        })),
      }));
    });
  }

  // ============================================================================
  // Balance & Allowance
  // ============================================================================

  async getBalanceAllowance(
    assetType?: 'COLLATERAL' | 'CONDITIONAL',
    tokenId?: string
  ): Promise<{ balance: string; allowances: any }> {
    const client = await this.ensureInitialized();
    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      const result = await client.getBalanceAllowance({
        asset_type: assetType as any,
        token_id: tokenId,
      });
      return {
        balance: result?.balance || '0',
        allowances: result?.allowances || {}
      };
    });
  }


  async updateBalanceAllowance(
    assetType: 'COLLATERAL' | 'CONDITIONAL',
    tokenId?: string
  ): Promise<void> {
    const client = await this.ensureInitialized();
    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      await client.updateBalanceAllowance({
        asset_type: assetType as any,
        token_id: tokenId,
      });
    });
  }

  // ============================================================================
  // Account Info
  // ============================================================================

  getAddress(): string {
    return this.wallet.address;
  }

  getWallet(): Wallet {
    return this.wallet;
  }

  getCredentials(): ApiCredentials | null {
    return this.credentials;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  getClobClient(): ClobClient | null {
    return this.clobClient;
  }

  getFunderAddress(): string {
    return this.funderAddress || '';
  }
  /**
  async getPolymarketBalances__(): Promise<PolymarketBalances> {
    const proxyWallet = this.funderAddress;

    // 1. Buscar saldo livre, posições ativas e estatísticas globais em paralelo
    const [balanceResponse, positionsRes, statsRes] = await Promise.all([
      this.getBalanceAllowance('COLLATERAL'),
      fetch(`https://data-api.polymarket.com/positions?user=${proxyWallet}`),
      fetch(`https://data-api.polymarket.com/v2/user-stats?user=${proxyWallet}`)
    ]);

    const freeCash = (Number(balanceResponse?.balance) || 0) / 1e6;
    const apiPositions = await positionsRes.json();
    const userStats = (await statsRes.json()) as {
      data?: {
        all_time_pnl?: {
          realized_pnl?: number;
          unrealized_pnl?: number;
        };
      };
    };

    let totalCurrentValue = 0;
    let unrealizedPnl = 0;

    if (Array.isArray(apiPositions)) {
      for (const pos of apiPositions) {
        totalCurrentValue += Number(pos.currentValue) || 0;
        unrealizedPnl += Number(pos.cashPnl) || 0;
      }
    }

    // 2. Obter o PnL realizado acumulado (funciona mesmo sem posições abertas)
    const realizedPnl = Number(userStats?.data?.all_time_pnl?.realized_pnl) || 0;

    // PnL Total = Lucro/Prejuízo fechado no passado + Lucro/Prejuízo das posições correntes
    const totalCombinedPnl = realizedPnl + unrealizedPnl;
    const totalPortfolioValue = freeCash + totalCurrentValue;

    console.log(`💵 Saldo Livre: $${freeCash.toFixed(2)}`);
    console.log(`📈 Valor Atual das Posições: $${totalCurrentValue.toFixed(2)}`);
    console.log(`💰 Património Total (Livre + Posições): $${totalPortfolioValue.toFixed(2)}`);
    console.log(`📊 PnL Consolidado (Realizado + Ativo): $${totalCombinedPnl.toFixed(2)}`);

    return {
      freeBalance: freeCash.toFixed(2),
      positionsBalance: totalCurrentValue.toFixed(2),
      pnlBalance: totalCombinedPnl.toFixed(2)
    };
  }
  **/


  isCryptoPosition(title?: string, slug?: string, eventSlug?: string): boolean {
    const titleText = title || '';
    const safeSlug = slug || eventSlug || '';

    // Junta o título e o slug numa string única em minúsculas
    const searchableText = `${safeSlug} ${titleText}`.toLowerCase();

    const cryptoKeywords = [
      'crypto', 'bitcoin', 'btc', 'ethereum', 'eth', 'solana', 'sol',
      'cardano', 'ada', 'ripple', 'xrp', 'dogecoin', 'doge', 'web3',
      'token', 'price-above', 'up-down', 'altcoin', 'bull', 'bear'
    ];

    return cryptoKeywords.some(keyword => searchableText.includes(keyword));
  }

  async getPolymarketBalances__(): Promise<PolymarketBalances> {
    const proxyWallet = this.funderAddress;

    // 1. Buscar saldo livre, posições ativas, estatísticas globais e atividade recente em paralelo
    const [balanceResponse, positionsRes, statsRes, activityRes] = await Promise.all([
      this.getBalanceAllowance('COLLATERAL'),
      fetch(`https://data-api.polymarket.com/v2/positions?user=${proxyWallet}`),
      fetch(`https://data-api.polymarket.com/v2/user-stats?user=${proxyWallet}`),
      fetch(`https://data-api.polymarket.com/v2/activity?user=${proxyWallet}&limit=500&exclude_deposits_withdrawals=true`)
    ]);

    const freeCash = (Number(balanceResponse?.balance) || 0) / 1e6;
    const apiPositions = await positionsRes.json();
    const userStats = (await statsRes.json()) as any;

    let totalCurrentValue = 0;
    let unrealizedPnl = 0;

    if (Array.isArray(apiPositions)) {
      for (const pos of apiPositions) {
        totalCurrentValue += Number(pos.currentValue) || 0;
        unrealizedPnl += Number(pos.cashPnl) || 0;
      }
    }

    const realizedPnl = Number(userStats?.data?.all_time_pnl?.realized_pnl) || 0;
    const totalCombinedPnl = realizedPnl + unrealizedPnl;

    // 2. Processar atividade para calcular Wins, Losses e Segmentar por Cripto vs Restante
    let wins = 0;
    let losses = 0;
    let consecutiveLosses = 0;
    let consecutiveWins = 0;

    let cryptoNetPnl = 0;
    let nonCryptoNetPnl = 0;

    try {
      const activityData = (await activityRes.json()) as any;
      const items = activityData?.data || activityData;

      if (Array.isArray(items) && items.length > 0) {
        const sortedItems = [...items].sort((a: any, b: any) => Number(a.timestamp || 0) - Number(b.timestamp || 0));

        const marketNetFlow = new Map<string, number>();
        const marketTimestamps = new Map<string, number>();
        const marketIsCrypto = new Map<string, boolean>();

        for (const item of sortedItems) {
          const slug = item.slug || item.event_slug;
          if (!slug) continue;

          const currentFlow = marketNetFlow.get(slug) || 0;
          const usdcSize = Number(item.usdc_size) || 0;
          const timestamp = Number(item.timestamp || 0);

          marketTimestamps.set(slug, timestamp);

          // Usa a tua função auxiliar existente para detetar se é cripto com base no título ou slug
          const isCrypto = this.isCryptoPosition(item.title, slug, item.event_slug);
          marketIsCrypto.set(slug, isCrypto);

          if (item.side === 'BUY') {
            marketNetFlow.set(slug, currentFlow - usdcSize);
          } else if (item.side === 'SELL' || item.type === 'REDEEM') {
            marketNetFlow.set(slug, currentFlow + usdcSize);
          }
        }

        const sortedMarkets = Array.from(marketNetFlow.entries()).sort((a, b) => {
          const timeA = marketTimestamps.get(a[0]) || 0;
          const timeB = marketTimestamps.get(b[0]) || 0;
          return timeA - timeB;
        });

        for (const [slug, netFlow] of sortedMarkets) {
          const isWin = netFlow > 0;
          const isCryptoMarket = marketIsCrypto.get(slug) || false;

          // Acumula o PnL por categoria
          if (isCryptoMarket) {
            cryptoNetPnl += netFlow;
          } else {
            nonCryptoNetPnl += netFlow;
          }

          if (isWin) {
            wins++;
            consecutiveWins++;
            consecutiveLosses = 0;
          } else {
            losses++;
            consecutiveLosses++;
            consecutiveWins = 0;
          }
        }
      }
    } catch (err) {
      console.warn(`[Stats] Não foi possível segmentar o PnL por categoria: ${err}`);
    }

    return {
      freeBalance: freeCash.toFixed(2),
      positionsBalance: totalCurrentValue.toFixed(2),
      pnlBalance: totalCombinedPnl.toFixed(2),
      wins,
      losses,
      consecutiveLosses,
      consecutiveWins,
      cryptoPnl: cryptoNetPnl.toFixed(2),
      nonCryptoPnl: nonCryptoNetPnl.toFixed(2)
    };
  }

  async getPolymarketBalances(): Promise<PolymarketBalances> {
    const proxyWallet = this.funderAddress;

    // 1. Buscar saldo livre, posições ativas, estatísticas globais e atividade recente em paralelo
    const [balanceResponse, positionsRes, statsRes, activityRes] = await Promise.all([
      this.getBalanceAllowance('COLLATERAL'),
      fetch(`https://data-api.polymarket.com/v2/positions?user=${proxyWallet}`),
      fetch(`https://data-api.polymarket.com/v2/user-stats?user=${proxyWallet}`),
      fetch(`https://data-api.polymarket.com/v2/activity?user=${proxyWallet}&limit=500&exclude_deposits_withdrawals=true`)
    ]);

    const freeCash = (Number(balanceResponse?.balance) || 0) / 1e6;
    const apiPositions = await positionsRes.json();
    const userStats = (await statsRes.json()) as any;

    let totalCurrentValue = 0;
    let unrealizedPnl = 0;
    const openSlugs = new Set<string>();

    if (Array.isArray(apiPositions)) {
      for (const pos of apiPositions) {
        const currentVal = Number(pos.currentValue) || 0;
        const size = Number(pos.size) || 0;
        totalCurrentValue += currentVal;
        unrealizedPnl += Number(pos.cashPnl) || 0;

        const posSlug = pos.slug || pos.marketSlug || pos.eventSlug;
        if (posSlug && (currentVal > 0.01 || size > 1e-4)) {
          openSlugs.add(posSlug);
        }
      }
    }

    const realizedPnl = Number(userStats?.data?.all_time_pnl?.realized_pnl) || 0;
    const totalCombinedPnl = realizedPnl + unrealizedPnl;

    // 2. Processar atividade para calcular Wins, Losses e Segmentar por Cripto vs Restante
    let wins = 0;
    let losses = 0;
    let consecutiveLosses = 0;
    let consecutiveWins = 0;

    let cryptoNetPnl = 0;
    let nonCryptoNetPnl = 0;

    try {
      const activityData = (await activityRes.json()) as any;
      const items = activityData?.data || activityData;

      if (Array.isArray(items) && items.length > 0) {
        const sortedItems = [...items].sort((a: any, b: any) => Number(a.timestamp || 0) - Number(b.timestamp || 0));

        const marketNetFlow = new Map<string, number>();
        const marketTimestamps = new Map<string, number>();
        const marketIsCrypto = new Map<string, boolean>();

        for (const item of sortedItems) {
          const slug = item.slug || item.event_slug || item.eventSlug;
          if (!slug) continue;

          const currentFlow = marketNetFlow.get(slug) || 0;
          const usdcSize = Number(item.usdc_size ?? item.usdcSize ?? 0);
          const timestamp = Number(item.timestamp || 0);
          const side = String(item.side ?? '').toUpperCase();
          const type = String(item.type ?? '').toUpperCase();

          marketTimestamps.set(slug, timestamp);

          // Usa a tua função auxiliar existente para detetar se é cripto com base no título ou slug
          const isCrypto = this.isCryptoPosition(item.title, slug, item.event_slug || item.eventSlug);
          marketIsCrypto.set(slug, isCrypto);

          if (side === 'BUY' || type === 'BUY') {
            marketNetFlow.set(slug, currentFlow - usdcSize);
          } else if (
            side === 'SELL' ||
            type === 'SELL' ||
            type === 'REDEEM' ||
            type === 'MERGE' ||
            type === 'POSITION_MERGE'
          ) {
            marketNetFlow.set(slug, currentFlow + usdcSize);
          }
        }

        const sortedMarkets = Array.from(marketNetFlow.entries()).sort((a, b) => {
          const timeA = marketTimestamps.get(a[0]) || 0;
          const timeB = marketTimestamps.get(b[0]) || 0;
          return timeA - timeB;
        });

        for (const [slug, netFlow] of sortedMarkets) {
          const isCryptoMarket = marketIsCrypto.get(slug) || false;

          // Acumula o PnL líquido realizado/de fluxo por categoria
          if (isCryptoMarket) {
            cryptoNetPnl += netFlow;
          } else {
            nonCryptoNetPnl += netFlow;
          }

          // Evita contar mercados ainda abertos como derrota antes de encerrarem
          if (openSlugs.has(slug)) {
            continue;
          }

          // Ignora ruído microscópico próximo de zero
          if (Math.abs(netFlow) < 1e-4) {
            continue;
          }

          if (netFlow > 0) {
            wins++;
            consecutiveWins++;
            consecutiveLosses = 0;
          } else {
            losses++;
            consecutiveLosses++;
            consecutiveWins = 0;
          }
        }
      }
    } catch (err) {
      console.warn(`[Stats] Não foi possível segmentar o PnL por categoria: ${err}`);
    }

    return {
      freeBalance: freeCash.toFixed(2),
      positionsBalance: totalCurrentValue.toFixed(2),
      pnlBalance: totalCombinedPnl.toFixed(2),
      wins,
      losses,
      consecutiveLosses,
      consecutiveWins,
      cryptoPnl: cryptoNetPnl.toFixed(2),
      nonCryptoPnl: nonCryptoNetPnl.toFixed(2)
    };
  }

  async getOrder(orderId: string): Promise<Order | null> {
    const client = await this.ensureInitialized();

    return this.rateLimiter.execute(ApiType.CLOB_API, async () => {
      try {
        const o: any = await (client as any).getOrder?.(orderId);
        if (!o || !o.id) return null;

        const originalSize = Number(o.original_size ?? o.size) || 0;
        const filledSize = Number(o.size_matched ?? o.filled_size) || 0;

        return {
          id: String(o.id),
          status: String(o.status ?? '').toUpperCase(),
          tokenId: String(o.asset_id ?? o.tokenId ?? ''),
          side: String(o.side ?? 'BUY').toUpperCase() as Side,
          price: Number(o.price) || 0,
          originalSize,
          filledSize,
          remainingSize: Math.max(0, originalSize - filledSize),
          associateTrades: Array.isArray(o.associate_trades) ? o.associate_trades : [],
          createdAt: Number(o.created_at ?? Date.now()),
        };
      } catch {
        return null;
      }
    });
  }

  async safeCancelOrder(orderId: string): Promise<OrderResult> {
    try {
      return await this.cancelOrder(orderId);
    } catch (error) {
      return {
        success: false,
        orderId,
        errorMsg: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async mergePassivePair__(params: {
    conditionId?: string;
    yesTokenId?: string;
    noTokenId?: string;
    amount: number;
  }): Promise<{ success: boolean; txHash?: string; errorMsg?: string }> {
    const { conditionId, yesTokenId, noTokenId, amount } = params;

    if (!conditionId) {
      return { success: false, errorMsg: 'conditionId em falta para executar merge on-chain' };
    }
    if (!yesTokenId || !noTokenId) {
      return { success: false, errorMsg: 'yesTokenId ou noTokenId em falta para mergeByTokenIds' };
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return { success: false, errorMsg: `Quantidade inválida para merge: ${amount}` };
    }

    const rpcCandidates = [
      this.rpc,
      process.env.POLYGON_RPC,
      process.env.RPC_URL,
      'https://polygon-bor-rpc.publicnode.com',
      'https://polygon-rpc.com',
    ].filter((u): u is string => Boolean(u && u.trim()));

    const chainId = Number(this.chainId || POLYGON_MAINNET);
    const formattedAmount = amount.toFixed(4);
    if (Number(formattedAmount) <= 0) {
      return { success: false, errorMsg: `Quantidade demasiado pequena após arredondar: ${amount}` };
    }

    let lastError = 'Erro desconhecido ao executar merge';

    for (const rpcUrl of rpcCandidates) {
      try {
        const ctf = new CTFClient({
          privateKey: this.config.privateKey,
          rpcUrl,
          chainId,
        });
        this.ctf = ctf;

        const check = await ctf.canMergeWithTokenIds(
          conditionId,
          { yesTokenId, noTokenId },
          formattedAmount
        );

        if (!check.canMerge) {
          return {
            success: false,
            errorMsg: check.reason || 'Saldo insuficiente de YES/NO para merge',
          };
        }

        const res = await ctf.mergeByTokenIds(
          conditionId,
          { yesTokenId, noTokenId },
          formattedAmount
        );

        if (res.success) {
          return {
            success: true,
            txHash: res.txHash,
          };
        }

        lastError = 'mergeByTokenIds devolveu success=false';
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        const isNetworkIssue =
          /network|detect network|timeout|fetch failed|econnrefused|enotfound|502|503|504/i.test(
            lastError
          );
        if (!isNetworkIssue) {
          return { success: false, errorMsg: lastError };
        }
      }
    }

    return {
      success: false,
      errorMsg: lastError,
    };
  }


  private relayerClientPromise?: Promise<
    Awaited<ReturnType<(typeof import('@polymarket/client'))['createSecureClient']>>
  >;

  private async getRelayerClient(walletAddress: string) {
    if (!this.relayerClientPromise) {
      this.relayerClientPromise = (async () => {
        const signerKey =
          process.env.SIGNER_PRIVATE_KEY ||
          process.env.POLYMARKET_PRIVATE_KEY ||
          process.env.PRIVATE_KEY ||
          this.config?.privateKey;
        const apiKey = process.env.POLYMARKET_RELAYER_API_KEY;
        const apiKeyAddress = process.env.POLYMARKET_RELAYER_API_KEY_ADDRESS;

        if (!signerKey) {
          throw new Error('Chave privada do signer não configurada para o Relayer');
        }
        if (!apiKey || !apiKeyAddress) {
          throw new Error(
            'POLYMARKET_RELAYER_API_KEY ou POLYMARKET_RELAYER_API_KEY_ADDRESS em falta no ambiente'
          );
        }

        const { createSecureClient, relayerApiKey } = await import('@polymarket/client');
        const { privateKey } = await import('@polymarket/client/viem');

        return createSecureClient({
          signer: privateKey(signerKey as `0x${string}`),
          wallet: walletAddress as `0x${string}`,
          apiKey: relayerApiKey({
            key: apiKey,
            address: apiKeyAddress as `0x${string}`,
          }),
        });
      })().catch((err) => {
        this.relayerClientPromise = undefined;
        throw err;
      });
    }

    return this.relayerClientPromise;
  }

  async mergePassivePair(params: {
    conditionId?: string;
    yesTokenId?: string;
    noTokenId?: string;
    amount: number;
  }): Promise<{ success: boolean; txHash?: string; errorMsg?: string }> {
    const { conditionId, yesTokenId, noTokenId, amount } = params;

    if (!conditionId) {
      return { success: false, errorMsg: 'conditionId em falta para executar merge on-chain' };
    }
    if (!yesTokenId || !noTokenId) {
      return { success: false, errorMsg: 'yesTokenId ou noTokenId em falta para mergeByTokenIds' };
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return { success: false, errorMsg: `Quantidade inválida para merge: ${amount}` };
    }

    const formattedAmount = amount.toFixed(4);
    if (Number(formattedAmount) <= 0) {
      return { success: false, errorMsg: `Quantidade demasiado pequena após arredondar: ${amount}` };
    }

    const rpcCandidates = [
      this.rpc,
      process.env.POLYGON_RPC,
      process.env.RPC_URL,
      'https://polygon-bor-rpc.publicnode.com',
      'https://polygon-rpc.com',
    ].filter((u): u is string => Boolean(u && u.trim()));

    const chainId = Number(this.chainId || POLYGON_MAINNET);
    const holderAddress = (
      this.funderAddress ||
      process.env.POLYMARKET_FUNDER_ADDRESS ||
      process.env.POLYMARKET_WALLET_ADDRESS ||
      this.wallet.address
    ).trim();
    const isDirectEoa = holderAddress.toLowerCase() === this.wallet.address.toLowerCase();

    const CTF_ADDR = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
    const NEG_RISK_ADAPTER_ADDR = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';

    let negRisk = false;
    try {
      negRisk = await this.isNegRisk(yesTokenId);
    } catch {
      negRisk = false;
    }

    const targetContract = negRisk ? NEG_RISK_ADAPTER_ADDR : CTF_ADDR;
    const neededWei = BigInt(Math.round(Number(formattedAmount) * 1e6));

    let lastError = 'Erro desconhecido ao executar merge';

    for (const rpcUrl of rpcCandidates) {
      try {
        const { ethers } = await import('ethers');
        const provider = new ethers.providers.JsonRpcProvider(rpcUrl, {
          name: 'matic',
          chainId,
        });
        const erc1155 = new ethers.Contract(
          CTF_ADDR,
          ['function balanceOf(address account, uint256 id) view returns (uint256)'],
          provider
        );

        const [yesRaw, noRaw] = await Promise.all([
          erc1155.balanceOf(holderAddress, yesTokenId),
          erc1155.balanceOf(holderAddress, noTokenId),
        ]);

        const yesBal = BigInt(yesRaw.toString());
        const noBal = BigInt(noRaw.toString());

        if (yesBal < neededWei) {
          return {
            success: false,
            errorMsg: `Saldo YES insuficiente em ${holderAddress} (negRisk=${negRisk}, alvo=${targetContract}). Tem: ${Number(yesBal) / 1e6}, Precisa: ${formattedAmount}`,
          };
        }
        if (noBal < neededWei) {
          return {
            success: false,
            errorMsg: `Saldo NO insuficiente em ${holderAddress} (negRisk=${negRisk}, alvo=${targetContract}). Tem: ${Number(noBal) / 1e6}, Precisa: ${formattedAmount}`,
          };
        }

        if (!isDirectEoa) {
          const relayerClient = await this.getRelayerClient(holderAddress);
          const txResult = (await relayerClient.mergePositions({
            conditionId,
            amount: neededWei,
          })) as { transactionHash?: string; txHash?: string; transactionId?: string } | undefined;

          const txHash = txResult?.transactionHash || txResult?.txHash;
          if (!txHash && !txResult?.transactionId) {
            return {
              success: false,
              errorMsg: `Relayer não devolveu transactionHash nem transactionId para ${conditionId} (negRisk=${negRisk}, alvo=${targetContract})`,
            };
          }

          if (!txHash) {
            return {
              success: true,
              errorMsg: `Submetido no relayer (transactionId=${txResult?.transactionId}) sem txHash imediato`,
            };
          }

          try {
            const receipt = await provider.waitForTransaction(txHash, 1, 60_000);
            if (!receipt || receipt.status !== 1) {
              return {
                success: false,
                txHash,
                errorMsg: `Transação de merge revertida ou sem recibo válido (txHash=${txHash}, status=${receipt?.status})`,
              };
            }
          } catch (waitErr) {
            const waitMsg = waitErr instanceof Error ? waitErr.message : String(waitErr);
            return {
              success: false,
              txHash,
              errorMsg: `Falha ou timeout ao aguardar recibo da tx ${txHash}: ${waitMsg}`,
            };
          }

          return {
            success: true,
            txHash,
          };
        }

        const ctf = new CTFClient({
          privateKey: this.config.privateKey,
          rpcUrl,
          chainId,
        });
        this.ctf = ctf;

        const res = await ctf.mergeByTokenIds(
          conditionId,
          { yesTokenId, noTokenId },
          formattedAmount
        );

        if (res.success) {
          return {
            success: true,
            txHash: res.txHash,
          };
        }

        lastError = 'mergeByTokenIds devolveu success=false';
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        const isNetworkIssue =
          /network|detect network|timeout|fetch failed|econnrefused|enotfound|502|503|504/i.test(
            lastError
          );
        if (!isNetworkIssue) {
          return { success: false, errorMsg: lastError };
        }
      }
    }

    return {
      success: false,
      errorMsg: lastError,
    };
  }
}
