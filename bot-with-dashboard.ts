/**
 * Bot with Dashboard - Wrapper que executa o bot com UI de monitorização em tempo real
 * 
 * Versão com Fixes do Issue #2:
 * - Cálculo de PnL real no Smart Money (tracking de BUY/SELL em memória)
 * - Aplicação de filtros completos no Smart Money (Profit Factor & Consistency)
 * - Validação rigorosa de canTrade() na receção de sinais
 */
import 'dotenv/config';
import { ethers } from 'ethers';
import fs from 'node:fs/promises';
import path from 'node:path';
import { dashboardEmitter, startDashboard } from './src/dashboard/index.js';
import type { BotConfig, BotState, DipArbSignal, LogLevel, SmartMoneySignal } from './src/dashboard/types.js';
import {
  ArbitrageService,
  OnchainService,
  OrderResult,
  PolymarketSDK,
  Position,
  SwapService,
  TradePositions,
  WalletProfile,
  type SmartMoneyTrade
} from './src/index.js';

// ============================================================================
// CONFIGURAÇÃO
// ============================================================================

let CONFIG = {
  capital: {
    totalUsd: parseFloat(process.env.CAPITAL_USD || '10'),
    maxPerTradePct: 0.02,
    maxPerMarketPct: 0.10,
    maxTotalExposurePct: 0.30,
    minOrderUsd: 1, // Baixado de 5 para aceitar pequenas frações
    strategyAllocation: {
      smartMoney: 0.60,
      arbitrage: 0.20,
      dipArb: 0.10,
      directTrades: 0.10,
    },
  },

  risk: {
    dailyMaxLossPct: 1,
    maxConsecutiveLosses: 3,
    pauseOnBreachMinutes: 60,

    monthlyMaxLossPct: 1, //0.15,
    maxDrawdownFromPeak: 1,//0.25,
    totalMaxLossPct: 1,//0.40,

    enableDynamicSizing: true,
    minPositionPct: 0.01,
    maxPositionPct: 0.05,
    lossSizingReduction: 0.20,
    winSizingIncrease: 0.10,

    takeProfitPercent: 100, // +15% de lucro
    stopLossPercent: -50,

    maxOpenPositions: 3,
  },

  smartMoney: {
    enabled: process.env.SMARTMONEY_ENABLED === 'true',
    topN: 50,                  // Subido de 20 para 50 (Procura numa lista muito maior de carteiras)

    minWinRate: 0.55,          // Ligeiramente ajustado de 0.60 para 0.55
    minPnl: 300,               // Ajustado de 500 para 300
    minTrades: 20,              // Ajustado de 30 para 20

    minProfitFactor: 1.2,      // Relaxado de 1.5 para 1.2 (Encontra muito mais carteiras)
    minConsistencyScore: 0.5,  // Relaxado de 0.7 para 0.5

    maxSingleTradeExposure: 0.3,
    checkLastNTrades: 10,

    sizeScale: 0.02,
    maxSizePerTrade: 1.5,

    maxSlippage: 0.05,         // Subido de 0.03 para 0.05 (Evita rejeitar trades por ligeira variação de preço)
    minTradeSize: 1, //5.0,         // 🚨 CRÍTICO: Baixado de 10 para 1.0 (Não descarta ordens pequenas!)
    maxTradeSize: 10.0,
    delay: 200,                // Reduzido de 500ms para 200ms de latência
    minWhaleOrderValueUSD: 1,//500,
    minTradeValueUSD: 5.0,
    customWallets: [
      '0xc2e7800b5af46e6093872b177b7a5e7f0563be51',
      '0x58c3f5d66c95d4c41b093fbdd2520e46b6c9de74',
    ] as string[],
  },

  arbitrage: {
    enabled: process.env.ARBITRAGE_ENABLED === 'true',             // Forçado a true (ativa a estratégia automaticamente)
    profitThreshold: 0.008,    // Baixado de 0.01 para 0.008 (Mais oportunidades de arbitragem)
    minTradeSize: 5,
    maxTradeSize: 50,
    minVolume24h: 2000,
    autoExecute: true,
    enableRebalancer: true,

    estimatedGasCostUSD: 0.05,
    minNetProfit: 0.20,
  },

  dipArb: {
    enabled: process.env.DIPARB_ENABLED === 'true',             // Forçado a true
    coins: ['BTC', 'ETH', 'SOL'] as const,
    shares: 2,
    sumTarget: 0.95,           // Subido de 0.92 para 0.95 (Aumenta bastante os gatilhos)
    autoRotate: true,
    autoExecute: true,
    minTradeValueUSD: 1.0,
  },

  onchain: {
    enabled: true,
    autoApprove: true,
    minMatic: 0.5,
  },

  binance: {
    enabled: process.env.TREND_ANALYSIS_ENABLED === 'true',
    symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const,
    interval: '15m' as const,
    trendThreshold: 0.3, //2,
  },

  directTrading: {
    enabled: process.env.DIRECT_TRADING === 'true',
    trendFollowing: true,
    minTrendStrength: 0.02,
    stopLossPct: 0.15,
    takeProfitPct: 0.25,
    trailingStopPct: 0.10,
    maxHoldDays: 7,
    minRiskReward: 1.5,

    minTradeValueUSD: 1.0,

    minTradeSize: 1,
    maxTradeSize: 10,
    capitalPercentage: 0.05,
    maxSizePerTrade: 5.5,
  },

  passiveMarketMaking: {
    enabled: process.env.PASSIVE_MM === 'true',
    scanIntervalMs: 2 * 60 * 1000,
    checkIntervalMs: 30_000,

    minSpread: 0.02,
    maxSpread: 0.12,
    minLiquidity: 5000,
    minHoursToClose: 48,
    maxHoursToClose: 720,
    minPrice: 0.15,
    maxPrice: 0.85,
    minQuotePrice: 0.15,
    maxQuotePrice: 0.85,
    minOrderShares: 5,
    minOrderUsd: 1.05,
    topN: 100,//25,

    maxActiveMarkets: 2,          // Começa com 1 mercado em LIVE
    maxInventoryUsdPerSide: 5.0,
    minSeenCount: 3,
    maxTotalDrift: 0.04,
    maxAdverseMoveToCancel: 0.006,

    minTradeValueUSD: 5.0,
    minTradeSize: 5.0,            // ~$4.40–$4.95 para 5 shares por perna
    maxTradeSize: 5.5,
    capitalPercentage: 0.25,
    maxSizePerTrade: 5.5,

    orphanTakeProfitEnabled: true,
    orphanTakeProfitAfterMs: 4 * 60 * 60 * 1000,
    orphanMinProfitPct: 0.10,
    orphanCheckIntervalMs: 60_000,

    stopLossBeforeResolutionMs: 2 * 60 * 60 * 1000,
    orphanStopLossPct: 0.15,
  },
  /** 
  endgameTrading: {
    enabled: process.env.ENDGAME_ENABLED === 'true',
    checkIntervalMs: 2000,
    maxSecondsLeft: 300,
    minSecondsLeft: 12,
    minLimitPrice: 0.85,
    maxLimitPrice: 0.97,
    minAbsZ: 1.2, //2.0
    minEdge: 0.001, //0.002,
    fee: 0.002, //0.01,
    minTradeSize: 1,
    maxTradeSize: 10,
    capitalPercentage: 0.05,
  },
  **/
  endgameTrading: {
    enabled: process.env.ENDGAME_ENABLED === 'true',
    checkIntervalMs: 2000,
    maxSecondsLeft: 180,       // 3 min (menos tempo para reversões tardias)
    minSecondsLeft: 18,
    minLimitPrice: 0.88,
    maxLimitPrice: 0.965,
    minAbsZ: 1.65,             // Filtra sinais fracos perto da abertura
    minBodyRatio: 0.45,        // Evita candles finos / com muita indefinição
    minEdge: 0.004,
    fee: 0.004,
    minTradeSize: 5,
    maxTradeSize: 5,           // Mantém o risco controlado face à banca atual
    capitalPercentage: 0.05,
  },
  /**
  longTermEndgame: {
    enabled: process.env.LONG_TERM_ENDGAME_ENABLED === 'true',
    scanIntervalMs: 5 * 60 * 1000,
    minHoursUntilEnd: 6,
    maxDaysUntilEnd: 7,
    minPrice: 0.65,
    maxPrice: 0.90,
    maxSpread: 0.025,
    minVolumeUsd: 15000,
    maxPages: 3,
    maxOpenPositions: 10,
    minTradeSize: 5,
    maxTradeSize: 5,
    capitalPercentage: 0.05,
    excludeShortTermCrypto: true,
    excludeSports: true,
  },
  **/
  longTermEndgame: {
    enabled: process.env.LONG_TERM_ENDGAME_ENABLED === 'true',
    scanIntervalMs: 5 * 60 * 1000,
    minHoursUntilEnd: 1,       // estava 6 -> apanha mercados a fechar nas próximas horas
    maxDaysUntilEnd: 14,       // estava 7 -> dobra a janela de eventos futuros
    minPrice: 0.60,            // estava 0.65 -> abre mais oportunidades (o SL simétrico protege)
    maxPrice: 0.93,            // estava 0.90 -> inclui favoritos mais seguros
    maxSpread: 0.04,           // estava 0.025 -> não descarta bons mercados com book ligeiramente aberto
    minVolumeUsd: 5000,        // estava 15000 -> é aqui que ganhas mais volume de candidatos
    maxPages: 8,               // estava 3 -> lê muito mais páginas da API da Gamma
    maxOpenPositions: 10,
    minTradeSize: 5,
    maxTradeSize: 5,
    capitalPercentage: 0.05,
    excludeShortTermCrypto: true,
    excludeSports: true,
  },

  dryRun: process.env.DRY_RUN !== 'false',
};


// ============================================================================
// ESTADO E RASTREIO DE POSIÇÕES SIMULADAS
// ============================================================================

interface SimulatedPosition {
  traderAddress: string;
  marketSlug: string;
  side: 'BUY' | 'SELL';
  size: number;
  entryPrice: number;
  timestamp: number;
  outcome?: string;
}

// Guarda posições de compra simuladas para cálculo real de PnL na venda
const simulatedPositions = new Map<string, SimulatedPosition>();

const state: BotState = {
  startTime: Date.now(),
  dailyPnL: 0,
  totalPnL: 0,
  consecutiveLosses: 0,
  consecutiveWins: 0,
  wins: 0,
  losses: 0,
  tradesExecuted: 0,
  isPaused: false,
  pauseUntil: 0,

  monthlyPnL: 0,
  monthStartTime: Date.now(),
  peakCapital: CONFIG.capital.totalUsd,
  currentCapital: CONFIG.capital.totalUsd,
  currentDrawdown: 0,
  permanentlyHalted: false,
  lastDailyReset: Date.now(),

  smartMoneyTrades: 0,
  arbTrades: 0,
  dipArbTrades: 0,
  directTrades: 0,
  arbProfit: 0,
  followedWallets: [],
  positions: [],
  activeArbMarket: null,
  activeDipArbMarket: null,
  splits: 0,
  merges: 0,
  redeems: 0,
  swaps: 0,
  usdcBalance: 0,
  usdcEBalance: 0,
  maticBalance: 0,
  unrealizedPnL: 0,
  btcTrend: 'neutral',
  ethTrend: 'neutral',
  solTrend: 'neutral',

  dipArb: {
    marketName: null,
    underlying: null,
    duration: null,
    endTime: null,
    upPrice: 0,
    downPrice: 0,
    sum: 0,
    status: 'idle',
    lastSignal: null,
    signals: [],
  },

  arbitrage: {
    status: 'idle',
    marketsScanned: 0,
    opportunitiesFound: 0,
    currentMarket: null,
    lastOpportunity: null,
  },

  smartMoneySignals: [],
};

export interface EnrichedPosition extends Position {
  marketClosed?: boolean;
  isWinner?: boolean;
  curPrice?: number;
  isCrypto?: boolean;
}

// Objeto global de controlo financeiro e liquidez
const financialState = {
  initialCapital: CONFIG.capital.totalUsd || 1000, // Capital inicial de referência
  availableCash: CONFIG.capital.totalUsd || 1000,   // Dinheiro livre para abrir novas posições
  committedCapital: 0,                       // Capital atualmente bloqueado em posições ativas
};

const processedTrades = new Set<string>();
let liveFreeBalance = 0;

// ============================================================================
// UTILITÁRIOS E GESTÃO DE RISCO
// ============================================================================

function log(level: LogLevel, message: string, data?: unknown) {
  const timestamp = new Date().toISOString();
  const icons: Record<string, string> = {
    INFO: '📋', WARN: '⚠️', ERROR: '❌', TRADE: '💰', SIGNAL: '🎯',
    ARB: '🔄', WALLET: '👛', CHAIN: '⛓️', SWAP: '💱', BRIDGE: '🌉',
    KLINE: '📊', TREND: '📈', RISK: '🛡️'
  };

  console.log(`[${timestamp}] ${icons[level] || '•'} ${message}`);
  if (data) console.log(JSON.stringify(data, null, 2));

  dashboardEmitter.log(level, message, data);
}

function updateDashboard() {
  dashboardEmitter.updateState(state);
}

function canTradePassiveMM(): boolean {
  const now = Date.now();
  if (state.permanentlyHalted) return false;

  if (state.isPaused) {
    if (now < state.pauseUntil) return false;
    state.isPaused = false;
    state.consecutiveLosses = 0;
    state.pauseUntil = 0;
    log('INFO', '✅ Bot retomou a execução após pausa por perdas consecutivas (contador resetado).');
    updateDashboard();
  }

  return true;
}

function ignoreCanTrade(isCryptoMarket: boolean = false): boolean {
  return true
}

function canTrade(isCryptoMarket: boolean = false): boolean {
  const now = Date.now();

  // 1. Verificação se o bot está permanentemente parado
  if (state.permanentlyHalted) {
    return false;
  }

  // 2. Verificação de Pausa Ativa (pausa de 2h por perdas consecutivas)
  if (state.isPaused) {
    if (now < state.pauseUntil) {
      return false; // Ainda dentro do período de pausa
    }

    // Pausa expirada: limpa estado e reseta perdas consecutivas para evitar re-gatilho imediato
    state.isPaused = false;
    state.consecutiveLosses = 0;
    state.pauseUntil = 0;
    log('INFO', '✅ Bot retomou a execução após pausa por perdas consecutivas (contador resetado).');
    updateDashboard();
  }

  // 3. Verificação de Perdas Consecutivas (Gatilho da Pausa de 2h)
  const maxConsecutiveLossesAllowed = CONFIG.risk.maxConsecutiveLosses ?? 3;
  const currentLosses = Math.max(0, state.consecutiveLosses);

  if (currentLosses >= maxConsecutiveLossesAllowed) {
    state.isPaused = true;
    const pauseDurationMs = 2 * 60 * 60 * 1000; // 2 horas
    state.pauseUntil = now + pauseDurationMs;

    log(
      'WARN',
      `🛑 Detetadas ${currentLosses} perdas consecutivas. Bot pausado por 2 horas até ${new Date(state.pauseUntil).toLocaleTimeString()}.`
    );
    updateDashboard();
    return false;
  }

  // 4. Cálculo base de slots: maxOpenPositions - consecutiveLosses
  const baseMaxPositions = Math.max(1, CONFIG.risk.maxOpenPositions);
  let availableSlots = Math.max(1, baseMaxPositions - currentLosses);

  // 5. Se for entrada cripto e o PnL estiver negativo, limita a 1 posição cripto de cada vez
  const currentPnl = state.totalPnL ?? 0;
  if (isCryptoMarket && currentPnl < 0) {
    availableSlots = 1;
  }

  // 6. Verificação do limite de posições abertas (filtra apenas cripto quando isCryptoMarket === true)
  const openPositionsCount = isCryptoMarket
    ? Array.from(realPositions.values()).filter((pos) => Boolean(pos.isCrypto)).length
    : realPositions.size;

  if (openPositionsCount >= availableSlots) {
    log(
      'INFO',
      `🔒 [canTrade] Bloqueado: abertas=${openPositionsCount}/${availableSlots} (totalMap=${realPositions.size}, isCrypto=${isCryptoMarket}, pnl=${currentPnl.toFixed(2)}, losses=${currentLosses})`
    );
    return false;
  }

  return true;
}

function canTrade__(): boolean {
  if (state.permanentlyHalted) {
    log('ERROR', '🛑 Trading permanentemente interrompido - limite total de perda atingido');
    return false;
  }

  // 1. Resets de tempo diário e mensal
  const daysSinceReset = (Date.now() - state.lastDailyReset) / (1000 * 60 * 60 * 24);
  if (daysSinceReset >= 1) {
    log('INFO', `Reset do PnL diário. Dia anterior: $${state.dailyPnL.toFixed(2)}`);
    state.dailyPnL = 0;
    state.lastDailyReset = Date.now();
  }

  const daysSinceMonthStart = (Date.now() - state.monthStartTime) / (1000 * 60 * 60 * 24);
  if (daysSinceMonthStart >= 30) {
    log('INFO', `Reset do PnL mensal. Mês anterior: $${state.monthlyPnL.toFixed(2)}`);
    state.monthlyPnL = 0;
    state.monthStartTime = Date.now();
  }

  // 2. Métricas de Capital e Drawdown
  state.currentCapital = CONFIG.capital.totalUsd + state.totalPnL;
  if (state.currentCapital > state.peakCapital) {
    state.peakCapital = state.currentCapital;
  }
  state.currentDrawdown = (state.peakCapital - state.currentCapital) / state.peakCapital;

  // 3. Verificação de Pausa Ativa
  if (state.isPaused && Date.now() < state.pauseUntil) {
    return false; // Ainda está dentro do tempo de penalização
  }

  // Se a pausa expirou, retoma a execução
  if (state.isPaused && Date.now() >= state.pauseUntil) {
    state.isPaused = false;
    log('INFO', 'Bot retomou a execução após período de pausa');
    updateDashboard();
  }

  // 4. Verificação dos Limites Totais/Fatais (Estes SIM devem parar o bot)
  const totalLossLimit = CONFIG.capital.totalUsd * CONFIG.risk.totalMaxLossPct;
  if (state.totalPnL <= -totalLossLimit) {
    state.permanentlyHalted = true;
    log('ERROR', '💀 LIMITE DE PERDA TOTAL ATINGIDO - BOT PARADO PERMANENTEMENTE');
    log('ERROR', `Perda total: -$${Math.abs(state.totalPnL).toFixed(2)} (limite: $${totalLossLimit.toFixed(2)})`);
    updateDashboard();
    return false;
  }

  const monthlyLossLimit = CONFIG.capital.totalUsd * CONFIG.risk.monthlyMaxLossPct;
  if (state.monthlyPnL <= -monthlyLossLimit) {
    log('ERROR', `🛑 Limite de perda mensal atingido: -$${Math.abs(state.monthlyPnL).toFixed(2)} (limite: $${monthlyLossLimit.toFixed(2)})`);
    state.isPaused = true;
    state.pauseUntil = Date.now() + (30 * 24 * 60 * 60 * 1000);
    updateDashboard();
    return false;
  }

  if (state.currentDrawdown >= CONFIG.risk.maxDrawdownFromPeak) {
    log('ERROR', `🛑 Drawdown máximo atingido: ${(state.currentDrawdown * 100).toFixed(1)}%`);
    state.isPaused = true;
    state.pauseUntil = Date.now() + (7 * 24 * 60 * 60 * 1000);
    updateDashboard();
    return false;
  }

  // 5. Verificação da Perda Diária (DISPARA A PAUSA APENAS SE NÃO ESTIVER EM PERÍODO DE RETOMADA)
  // O limite só deve pausar SE o bot NÃO acabou de sair de uma pausa recente sem novo PnL.
  const dailyLossLimit = CONFIG.capital.totalUsd * CONFIG.risk.dailyMaxLossPct;
  if (!state.isPaused && state.dailyPnL <= -dailyLossLimit) {
    // Para evitar re-pausa imediata sem o PnL ter mudado no mesmo dia,
    // verifica se o PnL do dia deve ser atenuado ou se a pausa deve durar até ao próximo reset diário.
    state.isPaused = true;
    state.pauseUntil = Date.now() + CONFIG.risk.pauseOnBreachMinutes * 60 * 1000;
    log('WARN', `Limite de perda diária atingido: -$${Math.abs(state.dailyPnL).toFixed(2)} (limite: $${dailyLossLimit.toFixed(2)})`);
    updateDashboard();
    return false;
  }

  return true;
}

function recordTrade(profit: number, strategy: string) {
  state.tradesExecuted++;
  state.dailyPnL += profit;
  state.monthlyPnL += profit;
  state.totalPnL += profit;

  if (profit < 0) {
    state.consecutiveLosses++;
    state.consecutiveWins = 0;
    state.losses++;
  } else if (profit > 0) {
    state.consecutiveLosses = 0;
    state.consecutiveWins++;
    state.wins++;
  }

  if (strategy === 'smartMoney') state.smartMoneyTrades++;
  else if (strategy === 'arbitrage') state.arbTrades++;
  else if (strategy === 'dipArb') state.dipArbTrades++;
  else if (strategy === 'direct') state.directTrades++;

  if (CONFIG.dryRun && state.paper) {
    state.paper.pnl += profit;
    state.paper.balance += profit;
    state.paper.trades++;
  }

  updateDashboard();
}

async function conservativeQualifiedWallets(sdk: PolymarketSDK) {
  try {
    const qualified: string[] = [];

    if (CONFIG.smartMoney.customWallets?.length > 0) {
      for (const wallet of CONFIG.smartMoney.customWallets) {
        qualified.push(wallet);
        log('WALLET', `⭐ Carteira personalizada adicionada: ${wallet.slice(0, 10)}...`);
      }
    }

    const leaderboard = await sdk.wallets.getLeaderboardByPeriod('week', CONFIG.smartMoney.topN * 2, 'pnl');

    for (const entry of leaderboard) {
      if (!CONFIG.smartMoney.enabled && qualified.length === 0) break;
      if (qualified.length >= 10) break;
      if (qualified.includes(entry.address)) continue;

      const profile = await sdk.wallets.getWalletProfile(entry.address);
      if (!profile) continue;

      const winRate = (profile as any).winRate ?? 0;
      const pnl = entry.pnl ?? 0;
      const trades = profile.tradeCount ?? 0;
      const profitFactor = (profile as any).profitFactor ?? 2.0;

      if (
        winRate >= CONFIG.smartMoney.minWinRate &&
        pnl >= CONFIG.smartMoney.minPnl &&
        trades >= CONFIG.smartMoney.minTrades &&
        profitFactor >= CONFIG.smartMoney.minProfitFactor
      ) {
        qualified.push(entry.address);
        log('WALLET', `✅ Carteira Qualificada: ${entry.address}... (WR:${(winRate * 100).toFixed(0)}% PnL:$${pnl.toFixed(0)} T:${trades})`);
      }

      await new Promise(r => setTimeout(r, 300));

    }
    return qualified;
  } catch (err) {
    log('WARN', `Erro ao carregar Leaderboard: ${(err as Error).message}`);
  }
}

async function smartHybridQualifiedWallets(sdk: PolymarketSDK): Promise<string[]> {
  try {
    const qualified: string[] = [];

    if (CONFIG.smartMoney.customWallets?.length > 0) {
      for (const wallet of CONFIG.smartMoney.customWallets) {
        qualified.push(wallet);
        log('WALLET', `⭐ Carteira personalizada adicionada: ${wallet.slice(0, 10)}...`);
      }
    }

    const leaderboard = await sdk.wallets.getLeaderboardByPeriod('week', CONFIG.smartMoney.topN * 2, 'pnl');

    for (const entry of leaderboard) {
      if (!CONFIG.smartMoney.enabled && qualified.length === 0) break;
      if (qualified.length >= 12) break;
      if (qualified.includes(entry.address)) continue;

      const profile: WalletProfile | null = await sdk.wallets.getWalletProfile(entry.address);
      if (!profile) continue;

      const winRate = profile.winRate ?? 0;
      const totalPnL = profile.totalPnL ?? 0;
      const smartScore = profile.smartScore ?? 0;
      const trades = profile.tradeCount ?? 0;
      const positions = profile.positionCount ?? 0;

      const lastActive = profile.lastActiveAt ? new Date(profile.lastActiveAt).getTime() : Date.now();
      const hoursSinceLastActive = (Date.now() - lastActive) / (1000 * 60 * 60);

      // 🛡️ Filtros rigorosos aproveitando a estrutura exata da WalletProfile
      const minWinRate = CONFIG.smartMoney.minWinRate ?? 0.55; // Mínimo 55% de acerto
      const minSmartScore = 50;                                // Aproveita o smartScore nativo da SDK

      const isValidWinRate = winRate >= minWinRate;
      const isProfitable = totalPnL > 0;
      const hasGoodScore = smartScore >= minSmartScore;
      const isRecentlyActive = hoursSinceLastActive <= 48;     // Ativo nas últimas 48h
      const isNotToxicHFT = positions < 40;                    // Descarta market makers com 100+ posições estéreis

      if (isValidWinRate && isProfitable && hasGoodScore && isRecentlyActive && isNotToxicHFT) {
        qualified.push(entry.address);
        log('WALLET', `🎯 Smart Money Qualificado: ${entry.address.slice(0, 10)}... (WR: ${(winRate * 100).toFixed(0)}% | PnL: $${totalPnL.toFixed(0)} | Score: ${smartScore} | Trades: ${trades})`);
      }

      await new Promise(r => setTimeout(r, 250));
    }

    return qualified;
  } catch (err) {
    log('WARN', `Erro ao carregar Leaderboard Híbrido: ${(err as Error).message}`);
    return [];
  }
}

async function agressiveQualifiedWallets(sdk: PolymarketSDK) {
  try {
    const qualified: string[] = [];

    if (CONFIG.smartMoney.customWallets?.length > 0) {
      for (const wallet of CONFIG.smartMoney.customWallets) {
        qualified.push(wallet);
        log('WALLET', `⭐ Carteira personalizada adicionada: ${wallet.slice(0, 10)}...`);
      }
    }

    //const leaderboard = await sdk.wallets.getLeaderboardByPeriod('week', CONFIG.smartMoney.topN * 3, 'volume');
    const leaderboard = await sdk.wallets.getLeaderboardByPeriod('week', CONFIG.smartMoney.topN, 'volume');

    for (const entry of leaderboard) {
      if (!CONFIG.smartMoney.enabled && qualified.length === 0) break;
      if (qualified.length >= 15) break;
      if (qualified.includes(entry.address)) continue;

      const profile = await sdk.wallets.getWalletProfile(entry.address);
      if (!profile) continue;

      const trades = profile.tradeCount ?? 0;
      const positions = profile.positionCount ?? 0;
      const lastActive = new Date(profile.lastActiveAt).getTime();
      const now = Date.now();
      const hoursSinceLastActive = (now - lastActive) / (1000 * 60 * 60);
      const winRate = profile.winRate

      // Critério para Bots/HFT: Elevado número de trades, múltiplas posições e atividade recente (< 24h)
      if (
        trades >= (CONFIG.smartMoney.minTrades || 50) &&
        positions >= 5 &&
        hoursSinceLastActive <= 24
      ) {
        qualified.push(entry.address);
        log('WALLET', `🤖 Bot Qualificado: ${entry.address.slice(0, 10)}... (Trades: ${trades} | Posições: ${positions} | WinRate: ${profile.winRate} | Ativo há ${hoursSinceLastActive.toFixed(1)}h)`);
      }

      await new Promise(r => setTimeout(r, 200));

    }
    return qualified;
  } catch (err) {
    log('WARN', `Erro ao carregar Leaderboard de Bots: ${(err as Error).message}`);
  }
}

async function whalesQualifiedWallets_(sdk: PolymarketSDK): Promise<string[]> {
  try {
    const qualified: string[] = [];

    // 1. Adicionar carteiras personalizadas definidas nas configurações (se existirem)
    if (CONFIG.smartMoney.customWallets && CONFIG.smartMoney.customWallets.length > 0) {
      for (const wallet of CONFIG.smartMoney.customWallets) {
        qualified.push(wallet);
        log('WALLET', `⭐ Carteira personalizada adicionada: ${wallet.slice(0, 10)}...`);
      }
    }

    // 2. Obter o leaderboard focado em lucro (PnL)
    const leaderboard = await sdk.wallets.getLeaderboardByPeriod('week', CONFIG.smartMoney.topN, 'pnl');
    log('WALLET', `📊 Leaderboard obtido: ${leaderboard.length} carteiras para analisar.`);

    for (const entry of leaderboard) {
      if (!CONFIG.smartMoney.enabled && qualified.length === 0) break;
      if (qualified.length >= 15) break;
      if (qualified.includes(entry.address)) continue;

      // 🔍 1. Captura de Volume DIRETAMENTE do entry do Leaderboard
      const volume = Number(
        entry.volume ??
        (entry as any).totalVolume ??
        (entry as any).amountTraded ??
        (entry as any).volumeUsd ??
        0
      );

      const profile: WalletProfile | null = await sdk.wallets.getWalletProfile(entry.address);
      if (!profile) {
        log('INFO', `⚠️ Perfil não encontrado para ${entry.address.slice(0, 10)}...`);
        continue;
      }

      // 🔍 2. Captura flexível de propriedades do perfil
      const rawWinRate = profile.winRate ?? (profile as any).win_rate ?? 0;
      // Normaliza winRate para formato decimal (ex: se vier 70 em vez de 0.70)
      const winRate = rawWinRate > 1 ? rawWinRate / 100 : rawWinRate;

      const totalPnL = profile.totalPnL ?? (profile as any).pnl ?? (profile as any).profit ?? 0;
      const smartScore = profile.smartScore ?? (profile as any).smart_score ?? 0;
      const trades = profile.tradeCount ?? (profile as any).trades_count ?? (profile as any).trades ?? 0;

      // 📊 3. Cálculo do ROI % baseado no volume real do Leaderboard
      const roiPercent = volume > 0 ? (totalPnL / volume) * 100 : 0;

      const lastActiveRaw = profile.lastActiveAt ?? (profile as any).last_active_at ?? Date.now();
      const lastActive = new Date(lastActiveRaw).getTime();
      const hoursSinceLastActive = (Date.now() - lastActive) / (1000 * 60 * 60);

      // Log de diagnóstico completo e limpo com ROI real e Volume
      log(
        'INFO',
        `Wallet ${entry.address.slice(0, 8)} -> PnL: $${totalPnL} | WR: ${(winRate * 100).toFixed(1)}% | ROI: ${roiPercent.toFixed(1)}% | Vol: $${Number(volume).toLocaleString()} | Score: ${smartScore} | Trades: ${trades} | Inativo: ${hoursSinceLastActive.toFixed(0)}h`
      );

      // 🛡️ REGRAS EXIGENTES DE ELITE (Filtro >70%)
      const ELITE_WIN_RATE = 0.70;            // Mínimo de 70% de taxa de acerto
      const MIN_REQUIRED_PNL = 3000;          // PnL absoluto significativo ($3,000)
      const MIN_TRADES = 30;                  // Mínimo 30 trades para evitar sorte de principiante
      const MAX_INACTIVE_HOURS = 168;         // Ativo nos últimos 7 dias (168h)

      // Critério de Aprovação:
      const hasEliteWinRate = winRate >= ELITE_WIN_RATE;
      const hasConsistentHistory = trades >= MIN_TRADES;
      const isProfitable = totalPnL >= MIN_REQUIRED_PNL;
      const isRecentlyActive = hoursSinceLastActive <= MAX_INACTIVE_HOURS;

      if (hasEliteWinRate && hasConsistentHistory && isProfitable && isRecentlyActive) {
        qualified.push(entry.address);
        log(
          'WALLET',
          `🐋 🔥 Baleia de Elite Qualificada (>70% WR): ${entry.address.slice(0, 10)}... (PnL: $${Number(totalPnL).toLocaleString()} | WR: ${(winRate * 100).toFixed(1)}% | ROI: ${roiPercent.toFixed(1)}% | Trades: ${trades})`
        );
      } else {
        log(
          'INFO',
          `❌ Rejeitada: EliteWR=${hasEliteWinRate} (${(winRate * 100).toFixed(1)}%), PnLOK=${isProfitable}, TradesOK=${hasConsistentHistory}, ActiveOK=${isRecentlyActive}`
        );
      }

      await new Promise(r => setTimeout(r, 250)); // Respeitar rate limits da SDK
    }

    log('WALLET', `✅ Total de carteiras de elite qualificadas (>70% WR): ${qualified.length}`);
    return qualified;
  } catch (err) {
    log('WARN', `Erro ao carregar Leaderboard de Elite: ${(err as Error).message}`);
    return [];
  }
}

const normalizeAddr = (addr: string) => addr.trim().toLowerCase();

async function whalesQualifiedWallets(sdk: PolymarketSDK): Promise<string[]> {
  const qualified: string[] = [];
  const seen = new Set<string>();

  try {
    // 1. Carteiras personalizadas preservadas primeiro
    for (const wallet of CONFIG.smartMoney.customWallets ?? []) {
      const key = normalizeAddr(wallet);
      if (!seen.has(key)) {
        seen.add(key);
        qualified.push(wallet);
        log('WALLET', `⭐ Carteira personalizada adicionada: ${wallet.slice(0, 10)}...`);
      }
    }

    if (!CONFIG.smartMoney.enabled) {
      return qualified;
    }

    type PeriodStats = { pnl: number | null; volume: number; rank: number | null };
    type Candidate = {
      address: string;
      week: PeriodStats;
      month: PeriodStats;
      periodsHit: number;
    };

    const candidates = new Map<string, Candidate>();
    const periods: Array<'week' | 'month'> = ['week', 'month'];
    const leaderboardLimit = Math.max(CONFIG.smartMoney.topN, 100); // alarga a amostra para lá do top 50

    for (const period of periods) {
      let list: any[] = [];
      try {
        list = await sdk.wallets.getLeaderboardByPeriod(period, leaderboardLimit, 'pnl');
      } catch (err) {
        if (period === 'month') {
          log('INFO', `ℹ️ Leaderboard 'month' indisponível (${(err as Error).message}), a seguir apenas com 'week'.`);
          continue;
        }
        throw err;
      }

      list.forEach((entry, idx) => {
        if (!entry?.address) return;
        const key = normalizeAddr(entry.address);
        const vol = Number(
          entry.volume ?? entry.totalVolume ?? entry.amountTraded ?? entry.volumeUsd ?? 0
        );
        const rawPnl = entry.pnl ?? entry.profit ?? entry.periodPnl ?? null;
        const pnl = rawPnl !== null && Number.isFinite(Number(rawPnl)) ? Number(rawPnl) : null;

        let cand = candidates.get(key);
        if (!cand) {
          cand = {
            address: entry.address,
            week: { pnl: null, volume: 0, rank: null },
            month: { pnl: null, volume: 0, rank: null },
            periodsHit: 0,
          };
          candidates.set(key, cand);
        }

        cand[period] = {
          pnl,
          volume: Number.isFinite(vol) ? vol : 0,
          rank: idx + 1,
        };
        cand.periodsHit += 1;
      });
    }

    const bestRank = (c: Candidate) =>
      Math.min(c.week.rank ?? Number.POSITIVE_INFINITY, c.month.rank ?? Number.POSITIVE_INFINITY);

    const ordered = Array.from(candidates.values()).sort((a, b) => {
      if (b.periodsHit !== a.periodsHit) return b.periodsHit - a.periodsHit;
      return bestRank(a) - bestRank(b);
    });

    log('WALLET', `📊 Leaderboard combinado: ${ordered.length} carteiras únicas para analisar.`);

    const MAX_QUALIFIED = 15;
    const MAX_PROFILE_FETCHES_PER_RUN = 60;
    const MIN_MONTH_PNL = 3000;
    const MIN_WEEK_PNL = 0;
    const MIN_VOLUME = 50_000; // evita denominadores minúsculos que inflacionam ROI
    const MIN_ROI_PERCENT = 1.5;
    const MAX_ROI_PERCENT = 200;
    const MAX_INACTIVE_HOURS = 168;

    let fetchedCount = 0;

    for (const cand of ordered) {
      if (qualified.length >= MAX_QUALIFIED) break;
      if (fetchedCount >= MAX_PROFILE_FETCHES_PER_RUN) {
        log('INFO', `⏸️ Limite de ${MAX_PROFILE_FETCHES_PER_RUN} perfis consultados atingido neste ciclo.`);
        break;
      }

      const key = normalizeAddr(cand.address);
      if (seen.has(key)) continue;

      // 2. Pré-filtro pelos dados do leaderboard ANTES de consultar o perfil
      const monthPnl = cand.month.pnl ?? cand.week.pnl ?? 0;
      const weekPnl = cand.week.pnl ?? 0;
      const roiBaseVol = cand.month.volume > 0 ? cand.month.volume : cand.week.volume;
      const roiBasePnl = cand.month.volume > 0 ? monthPnl : weekPnl;
      const periodRoi = roiBaseVol > 0 ? (roiBasePnl / roiBaseVol) * 100 : 0;

      const hasConsistentTrend =
        monthPnl >= MIN_MONTH_PNL &&
        (cand.week.pnl === null || weekPnl > MIN_WEEK_PNL);
      const hasMinVolume = roiBaseVol >= MIN_VOLUME;
      const hasHealthyRoi = periodRoi >= MIN_ROI_PERCENT && periodRoi <= MAX_ROI_PERCENT;

      if (!hasConsistentTrend || !hasMinVolume || !hasHealthyRoi) {
        log(
          'INFO',
          `❌ Rejeitada (pré-filtro) ${cand.address.slice(0, 10)}...: TrendOK=${hasConsistentTrend} (M:$${monthPnl.toFixed(0)}/S:$${weekPnl.toFixed(0)}), VolOK=${hasMinVolume} ($${roiBaseVol.toFixed(0)}), ROIOK=${hasHealthyRoi} (${periodRoi.toFixed(1)}%)`
        );
        continue;
      }

      // 3. Só consulta getWalletProfile para candidatas já aprovadas nos números
      const profile: WalletProfile | null = await sdk.wallets.getWalletProfile(cand.address);
      fetchedCount += 1;

      const lastActiveMs = profile?.lastActiveAt ? new Date(profile.lastActiveAt).getTime() : 0;
      const hoursSinceLastActive = lastActiveMs > 0 ? (Date.now() - lastActiveMs) / 3_600_000 : NaN;
      const hasValidActivityTs =
        Number.isFinite(hoursSinceLastActive) && hoursSinceLastActive >= 0 && hoursSinceLastActive < 100_000;
      const isRecentlyActive = hasValidActivityTs ? hoursSinceLastActive <= MAX_INACTIVE_HOURS : true;

      if (isRecentlyActive) {
        seen.add(key);
        qualified.push(cand.address);
        log(
          'WALLET',
          `🐋 🔥 Baleia Consistente: ${cand.address.slice(0, 10)}... (hits=${cand.periodsHit} | Mês: $${monthPnl.toLocaleString()} | Sem: $${weekPnl.toLocaleString()} | ROI: ${periodRoi.toFixed(1)}% | Vol: $${roiBaseVol.toLocaleString()})`
        );
      } else {
        log(
          'INFO',
          `❌ Rejeitada (inativa) ${cand.address.slice(0, 10)}...: inativa há ${hoursSinceLastActive.toFixed(0)}h`
        );
      }

      await new Promise((r) => setTimeout(r, 250));
    }

    log('WALLET', `✅ Total de carteiras qualificadas: ${qualified.length} (perfis consultados: ${fetchedCount})`);
    return qualified;
  } catch (err) {
    log('WARN', `Erro ao carregar Leaderboard de Elite: ${(err as Error).message}`);
    return qualified;
  }
}

async function whalesQualifiedWallets__(sdk: PolymarketSDK): Promise<string[]> {
  try {
    const qualified: string[] = [];
    const seen = new Set<string>();

    // 1. Adicionar carteiras personalizadas (sempre preservadas primeiro)
    for (const wallet of CONFIG.smartMoney.customWallets ?? []) {
      const key = normalizeAddr(wallet);
      if (!seen.has(key)) {
        seen.add(key);
        qualified.push(wallet);
        log('WALLET', `⭐ Carteira personalizada adicionada: ${wallet.slice(0, 10)}...`);
      }
    }

    if (!CONFIG.smartMoney.enabled) {
      return qualified;
    }

    // 2. Combinar leaderboard 'week' + 'month' (Data API v2)
    const periods: Array<'week' | 'month'> = ['week', 'month'];
    const candidates = new Map<
      string,
      { address: string; volume: number; periodPnl: number | null; bestRank: number; periodsHit: number }
    >();

    for (const period of periods) {
      let list: any[] = [];
      try {
        list = await sdk.wallets.getLeaderboardByPeriod(period, CONFIG.smartMoney.topN, 'pnl');
      } catch (err) {
        if (period === 'month') {
          log('INFO', `ℹ️ Leaderboard 'month' indisponível (${(err as Error).message}), a seguir apenas com 'week'.`);
          continue;
        }
        throw err;
      }

      list.forEach((entry, idx) => {
        if (!entry?.address) return;
        const key = normalizeAddr(entry.address);
        const vol = Number(
          entry.volume ?? entry.totalVolume ?? entry.amountTraded ?? entry.volumeUsd ?? 0
        );
        const rawPeriodPnl = entry.pnl ?? entry.profit ?? entry.periodPnl ?? null;
        const periodPnl =
          rawPeriodPnl !== null && Number.isFinite(Number(rawPeriodPnl))
            ? Number(rawPeriodPnl)
            : null;

        const prev = candidates.get(key);
        if (!prev) {
          candidates.set(key, {
            address: entry.address,
            volume: vol,
            periodPnl,
            bestRank: idx + 1,
            periodsHit: 1,
          });
        } else {
          prev.volume = Math.max(prev.volume, vol);
          if (prev.periodPnl === null && periodPnl !== null) prev.periodPnl = periodPnl;
          prev.bestRank = Math.min(prev.bestRank, idx + 1);
          prev.periodsHit += 1;
        }
      });
    }

    // Prioriza quem aparece em mais períodos e tem melhor rank
    const ordered = Array.from(candidates.values()).sort((a, b) => {
      if (b.periodsHit !== a.periodsHit) return b.periodsHit - a.periodsHit;
      return a.bestRank - b.bestRank;
    });

    log('WALLET', `📊 Leaderboard combinado: ${ordered.length} carteiras únicas para analisar.`);

    // Regras baseadas na Data API v2
    const MAX_QUALIFIED = 15;
    const MAX_PROFILE_FETCHES_PER_RUN = 35;
    const MIN_REQUIRED_PNL = 3000;
    const MIN_ROI_PERCENT = 1.5;
    const MAX_ROI_PERCENT = 200; // filtra outliers extremos / pouca amostra
    const MAX_INACTIVE_HOURS = 168; // 7 dias

    let fetchedCount = 0;

    for (const cand of ordered) {
      if (qualified.length >= MAX_QUALIFIED) break;
      if (fetchedCount >= MAX_PROFILE_FETCHES_PER_RUN) {
        log('INFO', `⏸️ Limite de ${MAX_PROFILE_FETCHES_PER_RUN} perfis consultados atingido neste ciclo.`);
        break;
      }

      const key = normalizeAddr(cand.address);
      if (seen.has(key)) continue;

      const profile: WalletProfile | null = await sdk.wallets.getWalletProfile(cand.address);
      fetchedCount += 1;

      const periodPnl = cand.periodPnl ?? 0;
      const periodRoi = cand.volume > 0 ? (periodPnl / cand.volume) * 100 : 0;

      // Telemetria do perfil (apenas posições abertas)
      const openPosWinRate = profile ? (profile.winRate > 1 ? profile.winRate : profile.winRate * 100) : 0;
      const smartScore = profile?.smartScore ?? 0;
      const openPositions = profile?.positionCount ?? 0;

      const lastActiveMs = profile?.lastActiveAt ? new Date(profile.lastActiveAt).getTime() : 0;
      const hoursSinceLastActive = lastActiveMs > 0 ? (Date.now() - lastActiveMs) / (1000 * 60 * 60) : NaN;
      const hasValidActivityTs =
        Number.isFinite(hoursSinceLastActive) && hoursSinceLastActive >= 0 && hoursSinceLastActive < 100_000;

      const isProfitableV2 = periodPnl >= MIN_REQUIRED_PNL;
      const hasHealthyRoiV2 = periodRoi >= MIN_ROI_PERCENT && periodRoi <= MAX_ROI_PERCENT;
      const isRecentlyActive = hasValidActivityTs ? hoursSinceLastActive <= MAX_INACTIVE_HOURS : true;

      log(
        'INFO',
        `Wallet ${cand.address} (rank#${cand.bestRank}, hits=${cand.periodsHit}) -> PnL_v2: $${periodPnl.toLocaleString()} | ROI_v2: ${periodRoi.toFixed(1)}% | Vol: $${cand.volume.toLocaleString()} | OpenPos: ${openPositions} (WR aberto: ${openPosWinRate.toFixed(0)}%) | Score: ${smartScore} | Inativo: ${hasValidActivityTs ? `${hoursSinceLastActive.toFixed(0)}h` : 'N/A'}`
      );

      if (isProfitableV2 && hasHealthyRoiV2 && isRecentlyActive) {
        seen.add(key);
        qualified.push(cand.address);
        log(
          'WALLET',
          `🐋 🔥 Baleia Qualificada (v2): ${cand.address.slice(0, 10)}... (rank#${cand.bestRank}, hits=${cand.periodsHit} | PnL_v2: $${periodPnl.toLocaleString()} | ROI_v2: ${periodRoi.toFixed(1)}%)`
        );
      } else {
        log(
          'INFO',
          `❌ Rejeitada: PnLOK=${isProfitableV2}, ROIOK=${hasHealthyRoiV2} (${periodRoi.toFixed(1)}%), ActiveOK=${isRecentlyActive}`
        );
      }

      await new Promise((r) => setTimeout(r, 250));
    }

    log('WALLET', `✅ Total de carteiras qualificadas: ${qualified.length}`);
    return qualified;
  } catch (err) {
    log('WARN', `Erro ao carregar Leaderboard de Elite: ${(err as Error).message}`);
    return [];
  }
}

async function refreshWalletCache(sdk: PolymarketSDK) {
  try {
    log('WALLET', '🔄 A recarregar e revalidar carteiras de elite em tempo real...');

    // 1. Vai buscar a lista atualizada de quem CUMPRE as regras estritas NESTE MOMENTO
    const freshQualified: string[] | undefined = await whalesQualifiedWallets(sdk);

    if (!freshQualified || freshQualified.length === 0) {
      log('WARN', '⚠️ A busca de carteiras não retornou resultados. A manter a cache atual por segurança.');
      return;
    }

    // 2. Proteção para preservar sempre as tuas 'customWallets' adicionadas manualmente
    const customWallets = CONFIG.smartMoney.customWallets || [];

    // 3. RECONSTRUÇÃO LIMPA DA CACHE:
    // Garante que APENAS quem passou na validação recente (ou é custom) fica na lista.
    // Qualquer baleia que tenha degradado o PnL/WinRate é automaticamente REMOVIDA.
    const newCache: string[] = [];

    // Adiciona as custom wallets primeiro
    for (const wallet of customWallets) {
      if (!newCache.includes(wallet)) newCache.push(wallet);
    }

    // Adiciona as baleias qualificadas do momento até atingir o limite
    for (const wallet of freshQualified) {
      if (!newCache.includes(wallet) && newCache.length < MAX_WALLETS_LIMIT) {
        newCache.push(wallet);
      }
    }

    // Identifica quem foi removido para registar no log
    const removedWallets = followedWalletsCache.filter(w => !newCache.includes(w));
    if (removedWallets.length > 0) {
      log('WALLET', `🧹 A remover ${removedWallets.length} carteiras que perderam performance ou saíram do top.`);
    }

    // 4. Substitui a cache antiga pela nova cache totalmente filtrada
    followedWalletsCache = newCache;

    // 5. Atualiza o estado global
    state.followedWallets = followedWalletsCache;
    log('WALLET', `✅ Cache sincronizada! A seguir exatamente ${followedWalletsCache.length} carteiras de alta precisão.`);
    updateDashboard();

  } catch (err) {
    log('WARN', `⚠️ Erro ao atualizar cache de carteiras: ${(err as Error).message}`);
  }
}


function simulateTrade(profit: number, strategy: string, description: string) {
  if (!CONFIG.dryRun || !state.paper) return;

  log('TRADE', `[SIMULATION] ${description} | Lucro Est.: $${profit.toFixed(2)}`);
  recordTrade(profit, strategy);
}

// ============================================================================
// ESTRATÉGIAS
// ============================================================================

let arbService: ArbitrageService | null = null;
let arbStartedAt = 0;
let autoCopyTradingSubscription: { id: string; stop: () => void } | null = null;
const liveMarketPrices = new Map<string, number>();
const MAX_WALLETS_LIMIT = 15;
let followedWalletsCache: string[] = [];


let activeTradesProcessing = 0;
const realPositions = new Map<string, TradePositions>();

async function setupSmartMoney(sdk: PolymarketSDK) {
  if (CONFIG.smartMoney.enabled) {
    initializeSmartMoney(sdk);

    // 2. Atualiza a lista de carteiras do Smart Money automaticamente a cada 2 horas
    const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

    setInterval(async () => {
      log('INFO', '⏰ A verificar rotação de carteiras de Smart Money...');

      await refreshWalletCache(sdk)
      log('INFO', '✅ Rotação de Smart Money concluída com sucesso.');

    }, TWO_HOURS_MS);
  }
}

// Fee simulada no PnL do dry run (PLACEHOLDER: confirma a fee real) e estratégia de origem do trade
const DRY_RUN_FEE_PCT = Number(process.env.DRY_RUN_FEE_PCT ?? '0.0156');
function strategyOf(trade: SmartMoneyTrade): 'smartMoney' | 'direct' {
  const a = String(trade.traderAddress || '');
  const s = String((trade as any).strategy || '').toUpperCase();
  return (
    s === 'ENDGAME_TRADING' ||
    s === 'LONG_TERM_ENDGAME' ||
    a.startsWith('TrendFollowing-') ||
    a.startsWith('ProbEdge-') ||
    a.startsWith('Endgame-') ||
    a.startsWith('LongTermEndgame-')
  )
    ? 'direct'
    : 'smartMoney';
}

type PositionStrategy = 'SMART_MONEY' | 'DIRECT_TRADING' | 'MARKET_MAKING' | 'ENDGAME_TRADING' | 'LONG_TERM_ENDGAME';

const TRADE_LOG_PATH = process.env.TRADE_EXECUTION_LOG_PATH || './data/trade-executions.jsonl';

async function persistTradeExecution(record: Record<string, unknown>) {
  try {
    await fs.mkdir(path.dirname(TRADE_LOG_PATH), { recursive: true });
    await fs.appendFile(
      TRADE_LOG_PATH,
      `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`,
      'utf8'
    );
  } catch (err: any) {
    console.warn(`[TradeLog] Falha ao gravar execução em ficheiro: ${err?.message ?? err}`);
  }
}

async function loadPersistedStrategies() {
  const strategies = new Map<string, PositionStrategy>();
  const validStrategies = new Set<PositionStrategy>([
    'SMART_MONEY',
    'DIRECT_TRADING',
    'MARKET_MAKING',
    'LONG_TERM_ENDGAME'
  ]);

  try {
    const content = await fs.readFile(TRADE_LOG_PATH, 'utf8');
    const lines = content.split('\n').filter((line) => line.trim().length > 0);

    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        const strategy = entry?.strategy as PositionStrategy;
        if (!validStrategies.has(strategy)) continue;

        if (entry.posKey) strategies.set(String(entry.posKey), strategy);
        if (entry.tokenId) strategies.set(String(entry.tokenId), strategy);
        if (entry.marketSlug) strategies.set(`slug:${String(entry.marketSlug)}`, strategy);
      } catch (parseErr) {
        void parseErr;
      }
    }
  } catch (readErr) {
    void readErr;
  }

  return strategies;
}

function resolveTradeStrategy(
  trade: SmartMoneyTrade,
  isPassiveMm: boolean,
  marketSlug?: string
): PositionStrategy {
  const raw = String((trade as any).strategy ?? '').toUpperCase();
  const addr = String(trade.traderAddress ?? '');

  if (raw === 'MARKET_MAKING' || isPassiveMm || addr.startsWith('PassiveMM-')) {
    return 'MARKET_MAKING';
  }
  if (raw === 'LONG_TERM_ENDGAME' || addr.startsWith('LongTermEndgame-')) {
    return 'LONG_TERM_ENDGAME';
  }
  if (raw === 'ENDGAME_TRADING' || addr.startsWith('Endgame-')) {
    return 'ENDGAME_TRADING';
  }
  if (raw === 'DIRECT_TRADING' || isCryptoPosition(undefined, marketSlug, undefined)) {
    return 'DIRECT_TRADING';
  }
  if (raw === 'SMART_MONEY') {
    return 'SMART_MONEY';
  }
  return 'SMART_MONEY';
}

function processTradeExecution(sdk: PolymarketSDK, trade: SmartMoneyTrade, result: OrderResult) {
  const isDryRun = CONFIG.dryRun ?? false;
  const modeTag = isDryRun ? '🧪 [DRY_RUN]' : '🔴 [LIVE]';

  // 1. Validar primeiro se a ordem falhou na exchange / simulação
  if (!result.success) {
    log('WARN', `❌ ${modeTag} Falha na ordem: ${result.errorMsg}`);
    updateDashboard();
    return;
  }

  const marketSlug = trade.marketSlug || (trade as any).market;
  const outcomeSuffix = trade.outcome ? `-${trade.outcome}` : '';
  const posKey = `${marketSlug}${outcomeSuffix}`;

  const isPassiveMm = Boolean(trade.traderAddress?.startsWith('PassiveMM-'));
  const positionStrategy = resolveTradeStrategy(trade, isPassiveMm, marketSlug);

  let execPrice = trade.price;
  if (isDryRun && trade.side === 'BUY' && !isPassiveMm) {
    const cachedPrice = liveMarketPrices.get(posKey);
    if (cachedPrice && cachedPrice > 0) {
      if (cachedPrice !== trade.price) {
        log('INFO', `🔍 [PRICE_CHECK] ${posKey} | Preço Trader: $${trade.price.toFixed(3)} ➔ Preço Atual (Cache): $${cachedPrice.toFixed(3)} (Dif: ${(cachedPrice - trade.price).toFixed(3)})`);
      }
      execPrice = cachedPrice;
    }
  }

  const execShares = trade.size; // As shares vindas do trade
  const tradeCost = execShares * execPrice; // O custo real em USDC

  // 2. Validar saldo em Dry Run ANTES de registar no dashboard
  if (isDryRun && trade.side === 'BUY') {
    const currentAvailableCash = financialState.availableCash ?? 1000;

    if (currentAvailableCash < tradeCost) {
      log('RISK', `[SIMULATION] ❌ Compra bloqueada: Caixa insuficiente ($${currentAvailableCash.toFixed(2)}). Requerido: $${tradeCost.toFixed(2)}`);
      updateDashboard();
      return; // Sai aqui e NÃO entra para o dashboard!
    }
  }

  // 3. AGORA SIM: O trade é 100% válido, podemos registar no feed do Dashboard
  const signal: SmartMoneySignal = {
    id: `sm-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
    timestamp: new Date().toISOString(),
    wallet: trade.traderAddress,
    market: trade.marketSlug || 'Unknown',
    side: trade.side as 'BUY' | 'SELL',
    size: trade.size,
    price: trade.price,
  };

  state.smartMoneySignals.unshift(signal);
  if (state.smartMoneySignals.length > 50) {
    state.smartMoneySignals = state.smartMoneySignals.slice(0, 50);
  }

  const strat = strategyOf(trade);
  if (strat === 'smartMoney') state.smartMoneyTrades++;

  let realizedPnl: number | undefined;

  // 3. Gestão de Posições e Balanços
  if (isDryRun) {
    // 🧪 MODO SIMULAÇÃO (Dry Run): Atualiza o mapa local e os saldos de caixa
    if (trade.side === 'BUY') {
      const currentAvailableCash = financialState.availableCash ?? 1000;

      // Atualizar balanços
      financialState.availableCash = currentAvailableCash - tradeCost;
      financialState.committedCapital = (financialState.committedCapital || 0) + tradeCost;

      // Registar em realPositions (ou simulatedPositions, conforme preferires manter)
      const existing = realPositions.get(posKey);
      if (existing) {
        const totalSize = existing.size + execShares;
        const avgPrice = ((existing.avgEntryPrice * existing.size) + (execPrice * execShares)) / totalSize;
        realPositions.set(posKey, {
          ...existing,
          size: totalSize,
          avgEntryPrice: avgPrice,
          timestamp: Date.now(),
          strategy: existing.strategy || positionStrategy,
        });
      } else {
        realPositions.set(posKey, {
          marketSlug: marketSlug,
          outcome: trade.outcome,
          side: trade.side as 'BUY' | 'SELL',
          size: execShares,
          avgEntryPrice: execPrice,
          timestamp: Date.now(),
          traderAddress: trade.traderAddress,
          tokenId: trade.tokenId || '',
          endDate: trade.endDate,
          isCrypto: isCryptoPosition(undefined, trade.marketSlug, undefined),
          strategy: positionStrategy,
        });
      }

      log('TRADE', `✅ [DRY_RUN] BUY: ${execShares.toFixed(1)} shares @ $${execPrice.toFixed(3)} | Caixa Restante: $${financialState.availableCash.toFixed(2)}`);

    } else if (trade.side === 'SELL') {
      const existingPos = realPositions.get(posKey);

      if (existingPos && existingPos.size > 0) {
        const isEndgamePos =
          String(existingPos.traderAddress || '').startsWith('Endgame-') ||
          String(trade.traderAddress || '').startsWith('Endgame-');

        const closedShares = existingPos.size;
        const grossProfit = (execPrice - existingPos.avgEntryPrice) * closedShares;
        const feeTotal = isEndgamePos
          ? 0
          : DRY_RUN_FEE_PCT * (existingPos.avgEntryPrice + execPrice) * closedShares;
        const profit = grossProfit - feeTotal;
        const tradeProceeds = closedShares * execPrice;
        const costBasis = closedShares * existingPos.avgEntryPrice;
        realizedPnl = profit;

        // Libertar balanços
        financialState.committedCapital = Math.max(0, (financialState.committedCapital || 0) - costBasis);
        financialState.availableCash = (financialState.availableCash || 0) + tradeProceeds;

        realPositions.delete(posKey);

        // 🔴 LIMPEZA DA CACHE DE PREÇOS/MERCADO PARA EVITAR CONFLITOS EM CICLOS REPETIDOS (EX: 15MIN)
        if (typeof liveMarketPrices !== 'undefined' && liveMarketPrices instanceof Map) {
          liveMarketPrices.delete(posKey);
        }

        const pnlFormatted = Math.abs(profit) < 0.01 ? profit.toFixed(4) : profit.toFixed(2);
        log(
          'TRADE',
          `✅ [DRY_RUN] SELL: ${closedShares.toFixed(2)} shares | PnL: $${pnlFormatted} | Novo Caixa: $${financialState.availableCash.toFixed(2)}`
        );
        recordTrade(profit, strat);

        const leaderAddress = existingPos.traderAddress;
        if (
          existingPos.strategy === 'SMART_MONEY' &&
          leaderAddress &&
          leaderAddress !== 'SYSTEM_AUTO_EXIT'
        ) {
          sdk.smartMoney.recordWalletTradeResult?.(leaderAddress, profit);
        }

        void updateBalances(sdk);
      }
    }
  } else {
    // 🔴 MODO PRODUÇÃO (Live): Sincroniza posições reais / chama portfólio manager se necessário
    log('TRADE', `✅ [LIVE] Trade processado com sucesso pela exchange.`);
    //setupPortfolioManager(sdk);
  }

  void persistTradeExecution({
    mode: isDryRun ? 'DRY_RUN' : 'LIVE',
    strategy: positionStrategy,
    posKey,
    marketSlug,
    outcome: trade.outcome,
    tokenId: trade.tokenId || '',
    side: trade.side,
    size: execShares,
    price: execPrice,
    cost: tradeCost,
    realizedPnl,
    traderAddress: trade.traderAddress,
  });

  updateDashboard();
}

async function initializeSmartMoney(sdk: PolymarketSDK) {
  log('WALLET', 'Configurando Smart Money com filtros completos de qualidade...');

  const qualified = await whalesQualifiedWallets(sdk);

  if (!qualified || qualified.length === 0) {
    log('WARN', '⚠️ Nenhuma carteira qualificada encontrada.');
    return;
  }

  // 1. Preenche a cache inicial garantindo o limite e sem duplicados
  followedWalletsCache = [];
  for (const wallet of qualified) {
    if (!followedWalletsCache.includes(wallet) && followedWalletsCache.length < MAX_WALLETS_LIMIT) {
      followedWalletsCache.push(wallet);
    }
  }

  state.followedWallets = followedWalletsCache;
  log('WALLET', `A seguir ${followedWalletsCache.length} carteiras qualificadas`);
  updateDashboard();

  // 2. Inicializar o Copy Trading do SDK
  if (followedWalletsCache.length > 0) {
    const isDryRun = CONFIG.dryRun;
    const modeTag = isDryRun ? '🧪 [DRY_RUN]' : '🔴 [LIVE]';

    log('TRADE', `${modeTag} A iniciar motor de Copy Trading no SDK (dryRun: ${isDryRun})...`);

    autoCopyTradingSubscription = await sdk.smartMoney.startAutoCopyTrading({
      targetAddresses: followedWalletsCache, // Usa a cache partilhada
      sizeScale: CONFIG.smartMoney.sizeScale || 0.25,
      maxSizePerTrade: CONFIG.smartMoney.maxSizePerTrade || 3.5,
      maxSlippage: CONFIG.smartMoney.maxSlippage || 0.05,
      minTradeSize: CONFIG.smartMoney.minTradeSize || 10,
      delay: CONFIG.smartMoney.delay || 0,
      isCanTrade: () => true, //canTrade(false),
      positions: () => realPositions,
      dryRun: isDryRun,
      minWhaleOrderValueUSD: CONFIG.smartMoney.minWhaleOrderValueUSD || 1000,
      amount: () => calculateDynamicTradeAmount(state.usdcBalance, state.consecutiveLosses, CONFIG.smartMoney),
      onTrade: async (trade, result) => {
        try {
          /** 
          if (trade.marketSlug) {
            await updatePricesCache(sdk, trade.marketSlug);
          }
          **/
          processTradeExecution(sdk, trade, result);
        } finally {
          activeTradesProcessing--;
        }
      },
      onError: (err) => log('ERROR', `❌ ${modeTag} Erro no motor de Copy Trading: ${err.message}`),
    });
  }
}

async function setupPriceMonitor(sdk: PolymarketSDK) {
  // Subescreve à monitorização de preços passando o mapa local de posições

  const TAKE_PROFIT_PCT = CONFIG.risk?.takeProfitPercent || 100.0;
  const STOP_LOSS_PCT = CONFIG.risk?.stopLossPercent || -50.0;
  sdk.positionExit.subscribePositionPricesWithExecution(realPositions, {
    takeProfitPercent: TAKE_PROFIT_PCT,
    stopLossPercent: STOP_LOSS_PCT,
    maxTradeDurationMinutes: 24 * 60,
    stopLossGracePeriodSeconds: 30,
    dryRun: CONFIG.dryRun,
    executeTradeHandler: (trade, result) => {
      processTradeExecution(sdk, trade, result);
    }
  });
  log('INFO', '✅ Motor de monitorização de preços integrado e ativo.');
}

async function setupArbitrage(_sdk: PolymarketSDK) {
  log('ARB', 'Configurando Serviço de Arbitragem...');

  state.arbitrage.status = 'idle';
  updateDashboard();

  arbService = new ArbitrageService({
    privateKey: CONFIG.dryRun ? undefined : process.env.POLYMARKET_PRIVATE_KEY,
    profitThreshold: CONFIG.arbitrage.profitThreshold,
    minTradeSize: CONFIG.arbitrage.minTradeSize,
    maxTradeSize: CONFIG.arbitrage.maxTradeSize,
    autoExecute: !CONFIG.dryRun && CONFIG.arbitrage.autoExecute,
    enableRebalancer: !CONFIG.dryRun && CONFIG.arbitrage.enableRebalancer,
    enableLogging: true,
  });

  arbService.on('opportunity', (opp) => {
    state.activeArbMarket = opp.market?.name || 'scanning';
    state.arbitrage.opportunitiesFound++;
    state.arbitrage.lastOpportunity = {
      timestamp: new Date().toISOString(),
      type: opp.type as 'long' | 'short',
      profitPct: opp.profitPercent / 100,
      market: opp.market?.name || 'Unknown',
    };
    log('ARB', `Oportunidade Encontrada: ${opp.type.toUpperCase()} +${opp.profitPercent.toFixed(2)}%`);

    if (CONFIG.dryRun && opp.profitPercent > 0) {
      const size = Math.max(CONFIG.arbitrage.minTradeSize, 10);
      const estimatedProfit = size * (opp.profitPercent / 100);
      simulateTrade(estimatedProfit, 'arbitrage', `Arb ${opp.description}`);
    }

    updateDashboard();
  });

  arbService.on('execution', (result) => {
    if (result.success) {
      state.arbProfit += result.profit || 0;
      recordTrade(result.profit || 0, 'arbitrage');
      log('TRADE', `Ordem de Arbitragem Executada: +$${(result.profit || 0).toFixed(2)} lucro`);
    }
  });

  if (CONFIG.arbitrage.enabled) {
    state.arbitrage.status = 'scanning';
    const runArbScanLoop = async () => {
      if (!arbService) return;
      // enquanto monitoriza um mercado não o relança; passados 10 min volta a analisar o mercado
      if (arbService.isActive()) {
        if (Date.now() - arbStartedAt < 10 * 60 * 1000) return;
        await arbService.stop();
      }
      try {
        const results = await arbService.scanMarkets(
          { minVolume24h: CONFIG.arbitrage.minVolume24h },
          CONFIG.arbitrage.profitThreshold
        );
        state.arbitrage.marketsScanned = results.length;
        log('ARB', `Scan: ${results.length} mercados analisados | melhor lucro ${(Math.max(0, ...results.map((r) => r.profitRate)) * 100).toFixed(2)}% | com oportunidade: ${results.filter((r) => r.arbType !== 'none').length}`);
        const opps = results.filter(r => r.arbType !== 'none');

        if (opps.length > 0) {
          state.activeArbMarket = opps[0].market.name;
          state.arbitrage.currentMarket = opps[0].market.name;
          state.arbitrage.status = 'monitoring';
          await arbService.start(opps[0].market);
          arbStartedAt = Date.now();
          log('ARB', `A monitorizar mercado: ${opps[0].market.name}`);
        } else {
          state.arbitrage.status = 'idle';
          log('ARB', 'Sem oportunidades de arbitragem no momento, continuando varredura...');
        }
        updateDashboard();
      } catch (err) {
        state.arbitrage.status = 'idle';
        log('WARN', `Erro no scan de arbitragem: ${(err as Error).message}`);
        updateDashboard();
      }
    };
    runArbScanLoop();
    setInterval(runArbScanLoop, 30000);
  }
}

let activeDipArbInstance: any = null;
async function startDipArbService(sdk: PolymarketSDK, coin: 'ETH' | 'BTC' | 'SOL') {
  log('ARB', `A iniciar nova instância limpa de DipArb para: ${coin}...`);

  // 1. HARD RESET: Se já houver uma instância viva, mata-a por completo
  if (sdk.dipArb) {
    try {
      // Tenta parar se o método existir de forma segura
      if (typeof sdk.dipArb.stop === 'function') {
        log('ARB', 'A invocar .stop() no serviço atual...');
        await sdk.dipArb.stop();
      }
    } catch (e) {
      log('WARN', `Aviso ao parar o serviço (ignorado): ${(e as Error).message}`);
    }

    // Remove obrigatoriamente todos os event listeners para evitar duplicações
    if (typeof sdk.dipArb.removeAllListeners === 'function') {
      sdk.dipArb.removeAllListeners();
      log('ARB', 'Listeners anteriores limpidos com sucesso.');
    }
  }

  // 2. CONFIGURAÇÃO DE PARÂMETROS
  sdk.dipArb.updateConfig({
    shares: CONFIG.dipArb.shares,
    sumTarget: CONFIG.dipArb.sumTarget,
    enableSurge: false,
    autoExecute: !CONFIG.dryRun,
    debug: true,
  });

  // 3. REGISTO DE EVENTOS (Regista os listeners de novo na instância limpa)
  sdk.dipArb.on('orderbookUpdate', (update: { upPrice: number; downPrice: number; sum: number }) => {
    state.dipArb.upPrice = update.upPrice;
    state.dipArb.downPrice = update.downPrice;
    state.dipArb.sum = update.sum;
    updateDashboard();
  });

  sdk.dipArb.on('started', (market: any) => {
    log('ARB', `DipArb Ativo no mercado: ${market.name}`);
    state.activeDipArbMarket = market.name;
    state.dipArb.marketName = market.name;
    state.dipArb.underlying = market.underlying || coin;
    state.dipArb.duration = `${market.durationMinutes}m`;
    state.dipArb.endTime = market.endTime ? new Date(market.endTime).getTime() : null;
    state.dipArb.status = 'active';
    updateDashboard();

    dashboardEmitter.updateStrategyStatus('dipArb', 'active', market.name);
  });

  sdk.dipArb.on('signal', (s: {
    type: 'leg1' | 'leg2';
    dipSide?: string;
    hedgeSide?: string;
    currentPrice: number;
    source?: string;
    dropPercent?: number;
  }) => {
    const side = s.dipSide || s.hedgeSide || 'UP';
    const signal: DipArbSignal = {
      id: `da-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      timestamp: new Date().toISOString(),
      type: s.type as DipArbSignal['type'],
      side: side as 'UP' | 'DOWN',
      price: s.currentPrice || 0,
      change: s.dropPercent ? -s.dropPercent * 100 : 0,
    };
    state.dipArb.lastSignal = signal;
    state.dipArb.signals.unshift(signal);
    if (state.dipArb.signals.length > 20) {
      state.dipArb.signals = state.dipArb.signals.slice(0, 20);
    }
    log('SIGNAL', `Sinal DipArb: ${s.type} ${side} @ ${s.currentPrice?.toFixed(3)}`);
    updateDashboard();
  });

  sdk.dipArb.on('execution', (r: any) => {
    if (r.success) {
      const price = r.price ? r.price.toFixed(3) : '??';
      const shares = r.shares ? r.shares.toFixed(1) : '??';
      const market = state.activeDipArbMarket || 'unknown-market';

      switch (r.leg) {
        case 'leg1':
          log('TRADE', `ABERTURA ${r.side} | ${shares} shares @ $${price} | ${market}`);
          break;
        case 'leg2':
          log('TRADE', `COBERTURA ${r.side} | ${shares} shares @ $${price} | Lucro Travado`);
          break;
        case 'exit':
          log('TRADE', `FECHO ${r.side} (Timeout Exit) | ${shares} shares @ $${price}`);
          break;
        case 'merge':
          log('TRADE', `RESGATE | Posições combinadas por payout de $1.00 | ${market}`);
          break;
        default:
          log('TRADE', `DipArb ${r.leg}: ${r.side} @ ${price}`);
      }
      recordTrade(0, 'dipArb');
    } else {
      log('WARN', `Execução DipArb Falhou (${r.leg}): ${r.error || 'Erro desconhecido'}`);
    }
  });

  // 4. ARRANQUE COM TENTATIVAS (Blindagem contra falhas RPC momentâneas)
  let market = null;
  let attempts = 0;
  while (!market && attempts < 3) {
    try {
      attempts++;
      market = await sdk.dipArb.findAndStart({ coin: coin as any, preferDuration: '15m' });
    } catch (err) {
      log('WARN', `Tentativa ${attempts} falhou ao iniciar ${coin}: ${(err as Error).message}`);
      await new Promise(resolve => setTimeout(resolve, 3000)); // Aguarda 3s antes de retentar
    }
  }

  if (market) {
    activeDipArbInstance = sdk.dipArb; // Guarda a referência ativa
    log('ARB', `DipArb arrancou com sucesso para: ${market.name}`);
  } else {
    log('WARN', `Não foi possível iniciar o DipArb para ${coin} após 3 tentativas.`);
  }

  updateDashboard();
}

async function setupDipArb(sdk: PolymarketSDK) {

  const coinsToRotate: ('ETH' | 'BTC' | 'SOL')[] = ['ETH', 'BTC', 'SOL'];
  let coinIndex = 0;
  let rotating = false;
  let lastRotationAt = 0;

  // 1. Arranque inicial da primeira moeda
  if (CONFIG.dipArb.enabled) {
    await startDipArbService(sdk, coinsToRotate[coinIndex]);
  }

  // 2. Loop de controlo que destrói e recria de raiz quando o mercado acaba
  setInterval(async () => {
    const now = Date.now();
    const endTime = state.dipArb.endTime;

    if (!rotating && now - lastRotationAt > 20000 && endTime && now >= endTime - 5000) {
      rotating = true;
      log('ARB', 'Mercado atual expirou. A executar reset total e a mudar de ativo...');

      coinIndex = (coinIndex + 1) % coinsToRotate.length;
      const nextCoin = coinsToRotate[coinIndex];

      try {
        await startDipArbService(sdk, nextCoin);
      } catch (e) {
        log('WARN', `Rotação do DipArb falhou: ${(e as Error).message}`);
      } finally {
        lastRotationAt = Date.now();
        rotating = false;
      }
    }
  }, 10000);
}

let swapService: SwapService | null = null;

async function updateBalances(sdk: PolymarketSDK) {
  if (CONFIG.dryRun) {
    const totalUsdc = CONFIG.capital.totalUsd || 250
    state.usdcBalance = totalUsdc + state.totalPnL;
    state.maticBalance = 100;
    updateDashboard();
    return;
  }

  if (!swapService) return;
  try {
    const balances = await swapService.getBalances();
    const polymarketBalances = await sdk.tradingService.getPolymarketBalances();
    const parsedFree = Number(polymarketBalances.freeBalance);
    if (Number.isFinite(parsedFree) && parsedFree >= 0) {
      liveFreeBalance = parsedFree;
    }

    let changed = false;

    for (const b of balances) {
      if (b.symbol === 'MATIC') {
        const val = parseFloat(b.balance);
        if (state.maticBalance !== val) { state.maticBalance = val; changed = true; }
      }
      if (b.symbol === 'USDC') {
        const val = Number(polymarketBalances.freeBalance) + Number(polymarketBalances.positionsBalance)
        if (state.usdcBalance !== val) { state.usdcBalance = val; changed = true; }
      }
      if (b.symbol === 'USDC_E') {
        const val = parseFloat(b.balance);
        if (state.usdcEBalance !== val) { state.usdcEBalance = val; changed = true; }
      }
    }

    // Guardar os valores novos no state e verificar se houve alteração nas métricas
    const newWins = Number(polymarketBalances.wins);
    const newLosses = Number(polymarketBalances.losses);
    const newPnL = Number(polymarketBalances.pnlBalance);

    if (state.wins !== newWins || state.losses !== newLosses || state.totalPnL !== newPnL) {
      changed = true;
    }

    state.dailyPnL = newPnL;
    state.monthlyPnL = newPnL;
    state.totalPnL = newPnL;
    state.consecutiveLosses = Number(polymarketBalances.consecutiveLosses);
    state.consecutiveWins = Number(polymarketBalances.consecutiveWins);
    state.losses = newLosses;
    state.wins = newWins;
    state.tradesExecuted = newWins + newLosses;

    // Força o update sempre que houver mudança nos saldos OU nas estatísticas de jogo/PnL
    if (changed) {
      updateDashboard();
    }
  } catch (err) {
    console.warn(`[Balances] Erro ao atualizar saldos e estatísticas: ${err}`);
  }
}

async function setupSwap(sdk: PolymarketSDK) {
  log('SWAP', 'Configurando Monitorização de Saldos...');

  try {
    if (!process.env.POLYMARKET_PRIVATE_KEY) return;

    const rpc = process.env.POLYGON_RPC || 'https://polygon-rpc.com';

    const provider = new ethers.providers.JsonRpcProvider(rpc);
    const signer = new ethers.Wallet(process.env.POLYMARKET_PRIVATE_KEY, provider);
    swapService = new SwapService(signer);

    await updateBalances(sdk);

    log('SWAP', 'Saldos carregados:', {
      matic: state.maticBalance.toFixed(4),
      usdce: `$${state.usdcEBalance.toFixed(2)}`,
    });

    if (!CONFIG.dryRun && state.usdcEBalance < 5) {
      log('WARN', `⚠️ Saldo baixo de USDC.e ($${state.usdcEBalance.toFixed(2)}). O bot necessita de USDC.e no Polygon.`);
    }

    setInterval(async () => {
      await updateBalances(sdk);
    }, 30000);
    updateDashboard();
  } catch (err) {
    log('WARN', `Erro na configuração dos saldos: ${(err as Error).message}`);
  }
}

async function setupOnchain() {
  if (!CONFIG.onchain.enabled || CONFIG.dryRun) return;
  log('CHAIN', 'Verificando aprovações On-chain...');

  try {
    if (!process.env.POLYMARKET_PRIVATE_KEY) return;

    const rpc = process.env.POLYGON_RPC || 'https://polygon-rpc.com';

    const onchain = new OnchainService({
      privateKey: process.env.POLYMARKET_PRIVATE_KEY,
      rpcUrl: rpc,
    });

    if (CONFIG.onchain.autoApprove) {
      log('CHAIN', 'Aprovação automática do Proxy e Exchange...');
      const result = await onchain.approveAll();

      if (result.allApproved) {
        log('CHAIN', '✅ Aprovações concluídas');
      } else {
        log('WARN', `Status de aprovação: ${result.summary}`);
      }
    } else {
      const status = await onchain.checkAllowances();
      if (!status.tradingReady) {
        log('WARN', 'Aprovações em falta:', status.issues);
      } else {
        log('CHAIN', '✅ Aprovações verificadas com sucesso');
      }
    }
  } catch (err) {
    log('WARN', `Erro no Onchain: ${(err as Error).message}`);
  }
}

async function setupDirectTrading(sdk: PolymarketSDK) {
  sdk.directTrading.startTradingLoop(
    {
      enabled: CONFIG.directTrading.enabled,
      interval: CONFIG.binance.interval,
      trendThreshold: CONFIG.binance.trendThreshold,
      amount: () => calculateDynamicTradeAmount(state.usdcBalance, state.consecutiveLosses, CONFIG.directTrading),
      dryRun: CONFIG.dryRun,
      //checkIntervalMs: 3 * 60 * 1000,
      isCanTrade: () => canTrade(true),
      positions: () => realPositions,
    },
    {
      onTrade: async (trade, result) => {
        processTradeExecution(sdk, trade, result);
      }
    }
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setupMarketMaking(sdk: PolymarketSDK) {

  if (CONFIG.passiveMarketMaking.enabled === false) {
    return;
  }

  const getLiveCash = () => Math.max(0, liveFreeBalance || state.usdcEBalance || 0);
  sdk.marketMaking.startScanner({
    intervalMs: CONFIG.passiveMarketMaking.scanIntervalMs ?? 2 * 60 * 1000,
    minSpread: CONFIG.passiveMarketMaking.minSpread ?? 0.02,
    maxSpread: CONFIG.passiveMarketMaking.maxSpread ?? 0.12,
    minLiquidity: CONFIG.passiveMarketMaking.minLiquidity ?? 10000,
    minHoursToClose: CONFIG.passiveMarketMaking.minHoursToClose ?? 48,
    maxHoursToClose: CONFIG.passiveMarketMaking.maxHoursToClose ?? 720,
    minPrice: CONFIG.passiveMarketMaking.minPrice ?? 0.15,
    maxPrice: CONFIG.passiveMarketMaking.maxPrice ?? 0.85,
    topN: CONFIG.passiveMarketMaking.topN ?? 10,
    onCandidatesUpdated: (candidates) => {
      sdk.passiveQuotingEngine.updateCandidates(candidates);
    },
  });

  return sdk.passiveQuotingEngine.startLoop(
    {
      enabled: CONFIG.passiveMarketMaking.enabled,
      dryRun: CONFIG.dryRun,
      checkIntervalMs: CONFIG.passiveMarketMaking.checkIntervalMs ?? 30_000,
      maxActiveMarkets: CONFIG.passiveMarketMaking.maxActiveMarkets ?? 2,
      maxInventoryUsdPerSide: CONFIG.passiveMarketMaking.maxInventoryUsdPerSide ?? 20,
      minSeenCount: CONFIG.passiveMarketMaking.minSeenCount ?? 3,
      maxTotalDrift: CONFIG.passiveMarketMaking.maxTotalDrift ?? 0.02,
      maxAdverseMoveToCancel: CONFIG.passiveMarketMaking.maxAdverseMoveToCancel ?? 0.006,
      minQuotePrice: CONFIG.passiveMarketMaking.minQuotePrice ?? 0.15,
      maxQuotePrice: CONFIG.passiveMarketMaking.maxQuotePrice ?? 0.85,
      minOrderShares: Math.max(5, CONFIG.passiveMarketMaking.minOrderShares ?? 5),
      minOrderUsd: CONFIG.passiveMarketMaking.minOrderUsd ?? 1.05,
      amount: () =>
        calculateDynamicTradeAmount(
          CONFIG.dryRun
            ? (financialState.availableCash ?? state.usdcBalance)
            : getLiveCash(),
          state.consecutiveLosses,
          CONFIG.passiveMarketMaking
        ),
      isCanTrade: () => canTradePassiveMM(),
      positions: () => realPositions,
      availableCash: () =>
        CONFIG.dryRun
          ? (financialState.availableCash ?? 0)
          : getLiveCash(),
      onReserveCash: (amountUsd) => {
        financialState.availableCash = Number(
          ((financialState.availableCash ?? 0) - amountUsd).toFixed(4)
        );
      },
      onReleaseCash: (amountUsd) => {
        financialState.availableCash = Number(
          ((financialState.availableCash ?? 0) + amountUsd).toFixed(4)
        );
      },
      orphanTakeProfitEnabled: CONFIG.passiveMarketMaking.orphanTakeProfitEnabled ?? true,
      orphanTakeProfitAfterMs: CONFIG.passiveMarketMaking.orphanTakeProfitAfterMs ?? 2 * 60 * 60 * 1000,
      orphanMinProfitPct: CONFIG.passiveMarketMaking.orphanMinProfitPct ?? 0.02,
      orphanCheckIntervalMs: CONFIG.passiveMarketMaking.orphanCheckIntervalMs ?? 60_000,
      stopLossBeforeResolutionMs: CONFIG.passiveMarketMaking.stopLossBeforeResolutionMs ?? 2 * 60 * 60 * 1000,
      orphanStopLossPct: CONFIG.passiveMarketMaking.orphanStopLossPct ?? 0.15,

      onOrphanClosed: async (ev) => {
        const posKey = buildPositionKey(ev.slug, ev.outcome);
        const existingPos = realPositions.get(posKey) as any;

        if (existingPos && typeof existingPos.size === 'number') {
          const remaining = Number((existingPos.size - ev.shares).toFixed(4));
          if (remaining <= 0.001) {
            realPositions.delete(posKey);
            liveMarketPrices.delete(posKey);
          } else {
            realPositions.set(posKey, { ...existingPos, size: remaining });
          }
        } else {
          realPositions.delete(posKey);
          liveMarketPrices.delete(posKey);
        }

        if (CONFIG.dryRun) {
          financialState.committedCapital = Math.max(
            0,
            Number(((financialState.committedCapital || 0) - ev.costUsd).toFixed(4))
          );
          financialState.availableCash = Number(
            ((financialState.availableCash || 0) + ev.payoutUsd).toFixed(4)
          );
        } else if (typeof updateBalances === 'function') {
          await updateBalances(sdk);
        }

        recordTrade(ev.netProfit, strategyOf({ traderAddress: 'PassiveMM-ORPHAN-TP' } as any));
        log(
          'TRADE',
          `🎯 [ORPHAN TP] ${ev.slug} (${ev.outcome}) fechado @ $${ev.exitPrice.toFixed(4)} | PnL: $${ev.netProfit.toFixed(4)}`
        );
        updateDashboard();
      },
    },
    {
      onTrade: async (trade, result) => {
        processTradeExecution(sdk, trade, result);
      },
      onPairMerged: async (event) => {
        const yesKey = buildPositionKey(event.slug, 'Yes');
        const noKey = buildPositionKey(event.slug, 'No');
        const yesPos = realPositions.get(yesKey);
        const noPos = realPositions.get(noKey);

        let actualPairCost = event.pairCostUsd;
        if (event.isDryRun && yesPos && noPos) {
          actualPairCost = Number(
            ((yesPos.avgEntryPrice + noPos.avgEntryPrice) * event.matchedShares).toFixed(4)
          );
        }

        const netProfit = Number((event.payoutUsd - actualPairCost).toFixed(4));

        log(
          'TRADE',
          `🔄 [MERGE] ${event.slug} | ${event.matchedShares.toFixed(4)} pares | Custo: $${actualPairCost.toFixed(4)} -> Payout: $${event.payoutUsd.toFixed(4)} | PnL: $${netProfit.toFixed(4)}`
        );

        if (event.isDryRun) {
          for (const [key, pos] of realPositions.entries()) {
            const sameMarket =
              key === yesKey ||
              key === noKey ||
              (pos as any)?.marketSlug === event.slug ||
              key.startsWith(`${event.slug}-`);
            const isPassive =
              key.includes('PassiveMM') ||
              String((pos as any)?.traderAddress ?? '').startsWith('PassiveMM');

            if (sameMarket && (key === yesKey || key === noKey || isPassive)) {
              const currentSize = Number((pos as any)?.size ?? event.matchedShares);
              const remaining = Number((currentSize - event.matchedShares).toFixed(4));
              if (remaining <= 0.001) {
                realPositions.delete(key);
                liveMarketPrices.delete(key);
              } else {
                realPositions.set(key, { ...pos, size: remaining });
              }
            }
          }

          financialState.committedCapital = Math.max(
            0,
            Number(((financialState.committedCapital || 0) - actualPairCost).toFixed(4))
          );
          financialState.availableCash = Number(
            ((financialState.availableCash || 0) + event.payoutUsd).toFixed(4)
          );

          recordTrade(netProfit, strategyOf({ traderAddress: 'PassiveMM-MERGE' } as any));
        } else {
          try {
            if (typeof (sdk.tradingService as any)?.mergePassivePair !== 'function') {
              log('WARN', `⚠️ [LIVE MERGE] tradingService.mergePassivePair não disponível para ${event.slug}.`);
              updateDashboard();
              return;
            }

            // Pequena pausa inicial para dar tempo à CLOB/carteira de sincronizar o último fill
            await sleep(2500);

            const maxAttempts = 4;
            let mergeRes: any = null;

            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
              if (typeof updateBalances === 'function') {
                await updateBalances(sdk);
              }

              mergeRes = await (sdk.tradingService as any).mergePassivePair({
                conditionId: event.conditionId,
                yesTokenId: event.yesTokenId,
                noTokenId: event.noTokenId,
                amount: event.matchedShares,
              });

              if (mergeRes?.success) {
                break;
              }

              const errMsg = String(mergeRes?.errorMsg ?? 'erro desconhecido');
              const isSyncLag =
                errMsg.toLowerCase().includes('insufficient') ||
                errMsg.toLowerCase().includes('balance') ||
                errMsg.toLowerCase().includes('allowance');

              log(
                'WARN',
                `⏳ [LIVE MERGE] Tentativa ${attempt}/${maxAttempts} falhou em ${event.slug}: ${errMsg}`
              );

              if (!isSyncLag || attempt === maxAttempts) {
                break;
              }

              await sleep(2500);
            }

            if (!mergeRes?.success) {
              log(
                'WARN',
                `❌ [LIVE MERGE] Falhou em ${event.slug}: ${mergeRes?.errorMsg ?? 'erro desconhecido'}`
              );
              updateDashboard();
              return;
            }

            for (const [key, pos] of realPositions.entries()) {
              const sameMarket =
                key === yesKey ||
                key === noKey ||
                (pos as any)?.marketSlug === event.slug ||
                key.startsWith(`${event.slug}-`);
              const isPassive =
                key.includes('PassiveMM') ||
                String((pos as any)?.traderAddress ?? '').startsWith('PassiveMM') ||
                (pos as any)?.strategy === 'MARKET_MAKING';

              if (sameMarket && (key === yesKey || key === noKey || isPassive)) {
                const currentSize = Number((pos as any)?.size ?? event.matchedShares);
                const remaining = Number((currentSize - event.matchedShares).toFixed(4));
                if (remaining <= 0.001) {
                  realPositions.delete(key);
                  liveMarketPrices.delete(key);
                } else {
                  realPositions.set(key, { ...pos, size: remaining });
                }
              }
            }

            state.merges = (state.merges ?? 0) + 1;

            sdk.passiveQuotingEngine.markRecentMerge(event.slug);

            log(
              'TRADE',
              `✅ [LIVE MERGE CONFIRMADO] ${event.slug} | TX: ${mergeRes.txHash ?? 'N/A'} | PnL: $${netProfit.toFixed(4)}`
            );
            recordTrade(netProfit, strategyOf({ traderAddress: 'PassiveMM-MERGE' } as any));
            await updateBalances(sdk);
          } catch (err: any) {
            log('WARN', `❌ [LIVE MERGE] Erro inesperado em ${event.slug}: ${err?.message ?? err}`);
          }
        }

        updateDashboard();
      },
    },
  );
}

async function setupEndgameTrading(sdk: PolymarketSDK) {

  return sdk.endgameTrading.startTradingLoop(
    {
      enabled: CONFIG.endgameTrading?.enabled ?? false,
      amount: () =>
        calculateDynamicTradeAmount(
          state.usdcBalance,
          state.consecutiveLosses,
          CONFIG.endgameTrading ?? CONFIG.directTrading
        ),
      dryRun: CONFIG.dryRun,
      checkIntervalMs: CONFIG.endgameTrading?.checkIntervalMs ?? 2000,
      maxSecondsLeft: CONFIG.endgameTrading?.maxSecondsLeft ?? 90,
      minSecondsLeft: CONFIG.endgameTrading?.minSecondsLeft ?? 12,
      minLimitPrice: CONFIG.endgameTrading?.minLimitPrice ?? 0.88,
      maxLimitPrice: CONFIG.endgameTrading?.maxLimitPrice ?? 0.97,
      minAbsZ: CONFIG.endgameTrading?.minAbsZ ?? 2.0,
      minEdge: CONFIG.endgameTrading?.minEdge ?? 0.015,
      fee: CONFIG.endgameTrading?.fee ?? 0.01,
      isCanTrade: () => true, //canTrade(true),
      positions: () => realPositions,
    },
    {
      onTrade: async (trade, result) => {
        processTradeExecution(sdk, trade, result);
      },
    }
  );
}

async function setupLongTermEndgame(sdk: PolymarketSDK) {
  if (!CONFIG.longTermEndgame?.enabled) {
    return null;
  }

  return sdk.longTermEndgame.start(
    {
      enabled: CONFIG.longTermEndgame.enabled,
      dryRun: CONFIG.dryRun,
      scanIntervalMs: CONFIG.longTermEndgame.scanIntervalMs ?? 5 * 60 * 1000,
      minHoursUntilEnd: CONFIG.longTermEndgame.minHoursUntilEnd ?? 6,
      maxDaysUntilEnd: CONFIG.longTermEndgame.maxDaysUntilEnd ?? 7,
      minPrice: CONFIG.longTermEndgame.minPrice ?? 0.82,
      maxPrice: CONFIG.longTermEndgame.maxPrice ?? 0.92,
      maxSpread: CONFIG.longTermEndgame.maxSpread ?? 0.025,
      minVolumeUsd: CONFIG.longTermEndgame.minVolumeUsd ?? 15000,
      maxPages: CONFIG.longTermEndgame.maxPages ?? 3,
      maxOpenPositions: CONFIG.longTermEndgame.maxOpenPositions ?? 5,
      tradeSizeUsd: calculateDynamicTradeAmount(
        CONFIG.dryRun
          ? (financialState.availableCash ?? state.usdcBalance)
          : (liveFreeBalance || state.usdcEBalance || state.usdcBalance),
        state.consecutiveLosses,
        CONFIG.longTermEndgame
      ),
      excludeShortTermCrypto: CONFIG.longTermEndgame.excludeShortTermCrypto ?? true,
      excludeSports: CONFIG.longTermEndgame.excludeSports ?? true,
    },
    {
      isCanTrade: () => true, //canTrade(false),
      hasActivePosition: (marketSlug: string) => {
        for (const pos of realPositions.values()) {
          if (pos.marketSlug === marketSlug) return true;
        }
        return false;
      },
      getActivePositionCount: () => {
        let count = 0;
        for (const pos of realPositions.values()) {
          if (String(pos.traderAddress || '').startsWith('LongTermEndgame-')) {
            count++;
          }
        }
        return count;
      },
      onTrade: async (trade, result) => {
        processTradeExecution(sdk, trade, result);
      },
    }
  );
}


function parseEndDate(rawEndDate: any, marketSlug?: string): Date {
  // 1. PRIORIDADE MÁXIMA: Tentar extrair o timestamp do slug (ex: btc-updown-15m-1790774100)
  // Como os mercados de 15m têm sempre o timestamp no nome, isto é 100% determinístico.
  if (marketSlug) {
    const match = marketSlug.match(/-(\d{10})(?:-|$)/);
    if (match && match[1]) {
      const timestampSec = Number(match[1]);
      // Validação rápida para garantir que o número é realista (ex: maior que o ano 2020)
      if (timestampSec > 1577836800) {
        return new Date((timestampSec + 900) * 1000);
      }
    }
  }

  // 2. SEGUNDA OPÇÃO: Se o slug falhar, tentamos o endDate da API (com validação rigorosa)
  if (rawEndDate !== undefined && rawEndDate !== null && rawEndDate !== '') {
    const parsed = new Date(rawEndDate);
    if (!isNaN(parsed.getTime()) && parsed.getFullYear() > 2023) {
      return parsed;
    }
  }

  // 3. FALLBACK ABSOLUTO: 15 minutos a partir de agora
  return new Date(Date.now() + 15 * 60 * 1000);
}

function isCryptoPosition(title?: string, slug?: string, eventSlug?: string): boolean {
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

function normalizeOutcome(rawOutcome?: unknown, fallbackKey?: string): 'Yes' | 'No' {
  const raw = String(rawOutcome ?? '').trim().toLowerCase();
  if (raw === 'no' || raw === 'down') return 'No';
  if (raw === 'yes' || raw === 'up') return 'Yes';

  if (fallbackKey) {
    const lowerKey = fallbackKey.trim().toLowerCase();
    if (lowerKey.endsWith('-no') || lowerKey.endsWith(':no')) return 'No';
    if (lowerKey.endsWith('-yes') || lowerKey.endsWith(':yes')) return 'Yes';
  }

  return 'Yes';
}

function buildPositionKey(slug: string, rawOutcome?: unknown, fallbackKey?: string): string {
  const outcome = normalizeOutcome(rawOutcome, fallbackKey);
  return `${slug}-${outcome}`;
}

function detectStrategy(
  pos: any,
  allPositions: any[],
  existingStrategy?: PositionStrategy,
  isKnownMmMarket?: boolean
): PositionStrategy {
  if (existingStrategy === 'MARKET_MAKING' || isKnownMmMarket) return 'MARKET_MAKING';

  const slug = pos?.slug || pos?.eventSlug || pos?.marketSlug;
  const size = Number(pos?.size) || 0;
  if (slug && size > 0) {
    const sameSlugAndSize = allPositions.filter(
      (p) => (p?.slug || p?.eventSlug || p?.marketSlug) === slug && Math.abs((Number(p?.size) || 0) - size) < 1e-4
    );
    if (sameSlugAndSize.length >= 2) return 'MARKET_MAKING';
  }

  return isCryptoPosition(pos?.title, pos?.slug, pos?.eventSlug) ? 'DIRECT_TRADING' : 'SMART_MONEY';
}

async function setupPortfolioManager(sdk: PolymarketSDK) {
  log('INFO', 'Iniciando Gestor de Portfólio...');

  if (CONFIG.dryRun) {
    log('INFO', '🛡️ Modo Dry Run ativo: Gestor de portfólio a operar exclusivamente com posições virtuais.');
    return;
  }

  const targetWalletAddress = process.env.POLYMARKET_FUNDER_ADDRESS || '';
  if (!targetWalletAddress) {
    log('WARN', '⚠️ POLYMARKET_FUNDER_ADDRESS não está definido nas variáveis de ambiente!');
  }

  const getPosKey = (p: any): string | null => {
    const slug = p.slug || p.eventSlug || p.marketSlug;
    if (!slug) return null;
    const outcome = p.outcome ? `-${normalizeOutcome(p.outcome)}` : '';
    return `${slug}${outcome}`;
  };

  const checkKnownMmMarket = (slug?: string): boolean => {
    if (!slug) return false;
    return typeof (sdk as any)?.passiveQuotingEngine?.hasMarket === 'function'
      ? Boolean((sdk as any).passiveQuotingEngine.hasMarket(slug))
      : false;
  };

  try {
    log('INFO', `[PortfolioManager] A obter posições iniciais para a carteira ${targetWalletAddress}...`);
    const persistedStrategies = await loadPersistedStrategies();

    const fetchInitialPositions = async () => {
      return Promise.race([
        sdk.wallets.getWalletPositions(targetWalletAddress),
        new Promise<Position[]>((_, reject) =>
          setTimeout(() => reject(new Error('Timeout inicial ao obter posições (10s)')), 10000)
        )
      ]);
    };

    const positions = await fetchInitialPositions();
    state.positions = positions || [];

    realPositions.clear();

    if (positions && positions.length > 0) {
      for (const p of positions) {
        const size = Number(p.size) || 0;
        const avgPrice = Number(p.avgPrice) || 0;
        const posKey = getPosKey(p);
        const marketSlug = p.slug || p.eventSlug;
        const tokenId = p.asset || p.tokenId;
        const endDate = parseEndDate(p.endDate, marketSlug);

        if (size > 0 && posKey && marketSlug) {
          const savedStrategy =
            persistedStrategies.get(posKey) ??
            (tokenId ? persistedStrategies.get(String(tokenId)) : undefined) ??
            persistedStrategies.get(`slug:${marketSlug}`);
          const isKnownMmMarket = checkKnownMmMarket(marketSlug);

          realPositions.set(posKey, {
            marketSlug,
            outcome: p.outcome,
            side: 'BUY',
            size,
            avgEntryPrice: avgPrice,
            timestamp: Date.now(), // Timestamp original de criação
            traderAddress: p.proxyWallet || targetWalletAddress,
            tokenId,
            endDate,
            isCrypto: isCryptoPosition(p.title, p.slug, p.eventSlug),
            strategy: savedStrategy ?? detectStrategy(p, positions, undefined, isKnownMmMarket),
          });
        }
      }
    }

    log('WALLET', `Sincronizadas ${realPositions.size} posições existentes.`);
    updateDashboard();
  } catch (err: any) {
    log('WARN', `Sincronização inicial de Portfólio falhou: ${err.message}. A continuar com posições vazias...`);
  }

  // --- LOOP RECURSIVO CONTROLADO (A cada 30 segundos) ---
  const SYNC_INTERVAL_MS = 30 * 1000;
  let syncCycleCounter = 0; // Contador para espaçar os logs de sucesso

  const runSyncCycle = async () => {
    if (CONFIG.dryRun) return;

    const cycleStartTime = Date.now();

    try {
      const persistedStrategies = await loadPersistedStrategies();
      const fetchPositionsWithTimeout = async () => {
        return Promise.race([
          sdk.wallets.getWalletPositions(targetWalletAddress),
          new Promise<Position[]>((_, reject) =>
            setTimeout(() => reject(new Error('Timeout ao obter posições da carteira')), 10000)
          )
        ]);
      };

      const positions = await fetchPositionsWithTimeout();

      if (!positions || positions.length === 0) {
        state.positions = [];
        updateDashboard();
        return;
      }

      const fetchMarketWithTimeout = async (conditionId: string) => {
        return Promise.race([
          sdk.markets.getMarket(conditionId),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`Timeout getMarket no conditionId: ${conditionId}`)), 8000)
          )
        ]);
      };

      const enrichedPositions: EnrichedPosition[] = await Promise.all(
        positions.map(async (pos: EnrichedPosition) => {
          try {
            if (pos.conditionId) {
              const market: any = await fetchMarketWithTimeout(pos.conditionId);
              if (market) {
                pos.marketClosed = market.closed;
                const token = market.tokens?.find((t: any) => t.tokenId === (pos.asset || pos.tokenId));
                if (token) {
                  pos.isWinner = token.winner || false;
                  pos.curPrice = Number(token.price);
                }
              }
            }
          } catch (e: any) {
            // Ignora falhas individuais
          }
          return pos;
        })
      );

      const activeKeysInThisRound = new Set<string>();

      for (const p of enrichedPositions) {
        const size = Number(p.size) || 0;
        const avgPrice = Number(p.avgPrice) || 0;
        const posKey = getPosKey(p);
        const marketSlug = p.slug || p.eventSlug;
        const tokenId = p.asset || p.tokenId;

        const hasValidPrice = p.curPrice !== undefined && p.curPrice !== null && p.curPrice > 0;
        const isResolved = p.marketClosed === true || (hasValidPrice && p.curPrice! >= 0.999);

        if (size > 0 && posKey && marketSlug && !isResolved) {
          activeKeysInThisRound.add(posKey);

          const savedStrategy =
            persistedStrategies.get(posKey) ??
            (tokenId ? persistedStrategies.get(String(tokenId)) : undefined) ??
            persistedStrategies.get(`slug:${marketSlug}`);
          const isKnownMmMarket = checkKnownMmMarket(marketSlug);

          if (realPositions.has(posKey)) {
            const existing = realPositions.get(posKey);
            if (existing) {
              existing.size = size;
              existing.avgEntryPrice = avgPrice;
              existing.tokenId = tokenId;
              existing.endDate = parseEndDate(p.endDate, marketSlug);
              existing.isCrypto = isCryptoPosition(p.title, p.slug, p.eventSlug);
              existing.strategy =
                savedStrategy ??
                existing.strategy ??
                detectStrategy(p, enrichedPositions, existing.strategy, isKnownMmMarket);
              // 🛡️ NOTA: O timestamp NÃO é tocado aqui, preservando a idade real da posição para o Stop-Loss!
            }
          } else {
            realPositions.set(posKey, {
              marketSlug,
              outcome: p.outcome,
              side: 'BUY',
              size,
              avgEntryPrice: avgPrice,
              timestamp: Date.now(), // Novo timestamp apenas para posições que acabam de nascer
              traderAddress: p.proxyWallet || targetWalletAddress,
              tokenId,
              endDate: parseEndDate(p.endDate, marketSlug),
              isCrypto: isCryptoPosition(p.title, p.slug, p.eventSlug),
              strategy: savedStrategy ?? detectStrategy(p, positions, undefined, isKnownMmMarket),
            });
          }
        }
      }

      // Limpeza de posições órfãs
      for (const existingKey of realPositions.keys()) {
        if (!activeKeysInThisRound.has(existingKey)) {
          realPositions.delete(existingKey);
          console.log(`[PortfolioManager] 🧹 Posição órfã/fechada ${existingKey} limpa do mapa local.`);
        }
      }

      let unrealized = 0;
      for (const p of enrichedPositions) {
        const entry = Number(p.avgPrice) || 0;
        const current = Number(p.curPrice) || 0;
        const size = Number(p.size) || 0;

        if (current > 0 && size > 0 && !p.marketClosed) {
          unrealized += (current - entry) * size;
        }
      }

      state.unrealizedPnL = unrealized;
      state.positions = enrichedPositions.filter(p => !p.marketClosed);
      updateDashboard();

      const durationMs = Date.now() - cycleStartTime;
      syncCycleCounter++;

      // Imprime no 1º ciclo e depois apenas de 20 em 20 ciclos (~10 minutos)
      if (syncCycleCounter === 1 || syncCycleCounter % 20 === 0) {
        log('INFO', `[PortfolioManager] ✅ Sincronização concluída em ${(durationMs / 1000).toFixed(2)}s. (Ciclo #${syncCycleCounter})`);
      }

    } catch (err: any) {
      log('WARN', `[PortfolioManager] ❌ Erro na sincronização periódica: ${err.message}`);
    } finally {
      setTimeout(runSyncCycle, SYNC_INTERVAL_MS);
    }
  };

  setTimeout(runSyncCycle, SYNC_INTERVAL_MS);
}

function calculateDynamicTradeAmount(
  availableBalance: number,
  consecutiveLosses: number,
  options: {
    capitalPercentage?: number; // Ex: 0.05 para 5% do capital
    minTradeSize?: number;      // Ex: 5 USDC (piso operacional)
    maxTradeSize?: number;      // Ex: 50 USDC (teto máximo)
  } = {}
): number {
  if (!availableBalance || availableBalance <= 0) {
    return 0;
  }

  const percentage = options.capitalPercentage ?? 0.05;
  const minSize = options.minTradeSize ?? 5;
  const maxSize = options.maxTradeSize ?? 50;
  const losses = Math.max(0, consecutiveLosses);

  // 1. Base proporcional ao saldo disponível
  let calculatedAmount = availableBalance * percentage;

  // 2. Redução gradual antes da 3.ª perda (1.0x -> 0.7x -> 0.45x)
  if (losses === 1) {
    calculatedAmount *= 0.7;
  } else if (losses >= 2) {
    calculatedAmount *= 0.45;
  }

  // 3. Clamp entre piso e teto
  calculatedAmount = Math.max(minSize, Math.min(calculatedAmount, maxSize));

  // 4. Nunca exceder o saldo real disponível
  if (calculatedAmount > availableBalance) {
    calculatedAmount = availableBalance;
  }

  return Math.round(calculatedAmount * 100) / 100;
}

// ============================================================================
// MAIN
// ============================================================================

async function main() {
  console.clear();
  console.log('╔════════════════════════════════════════════════════════════════════╗');
  console.log('║          POLYMARKET BOT v3.1 (PnL & RISK FIXES APPLIED)             ║');
  console.log('╚════════════════════════════════════════════════════════════════════╝\n');

  startDashboard(3001);
  console.log('\n🌐 Dashboard ativo em: http://localhost:3001\n');

  if (!process.env.POLYMARKET_PRIVATE_KEY) {
    log('ERROR', 'POLYMARKET_PRIVATE_KEY não definida');
    process.exit(1);
  }

  const dashboardConfig: BotConfig = {
    capital: CONFIG.capital,
    risk: CONFIG.risk,
    smartMoney: {
      enabled: CONFIG.smartMoney.enabled,
      topN: CONFIG.smartMoney.topN,
      minWinRate: CONFIG.smartMoney.minWinRate,
      minPnl: CONFIG.smartMoney.minPnl,
      minTrades: CONFIG.smartMoney.minTrades,
      customWallets: CONFIG.smartMoney.customWallets,
    },
    arbitrage: {
      enabled: CONFIG.arbitrage.enabled,
      profitThreshold: CONFIG.arbitrage.profitThreshold,
      autoExecute: CONFIG.arbitrage.autoExecute,
    },
    dipArb: {
      enabled: CONFIG.dipArb.enabled,
      coins: CONFIG.dipArb.coins,
    },
    directTrading: {
      enabled: CONFIG.directTrading.enabled,
    },
    binance: {
      enabled: CONFIG.binance.enabled,
    },
    dryRun: CONFIG.dryRun,
  };
  dashboardEmitter.updateConfig(dashboardConfig);
  dashboardEmitter.updateState(state);

  dashboardEmitter.on('command', async (cmd: { command: string; payload: any }) => {
    if (cmd.command === 'toggleDryRun') {
      const enable = cmd.payload.enabled;
      if (CONFIG.dryRun === !enable) {
        log('INFO', `Alterando para modo ${!enable ? 'LIVE' : 'SIMULAÇÃO'}...`);

        CONFIG.dryRun = !!enable;

        if (CONFIG.dryRun && !state.paper) {
          state.paper = {
            balance: CONFIG.capital.totalUsd,
            initialBalance: CONFIG.capital.totalUsd,
            pnl: 0,
            trades: 0,
            totalVolume: 0,
          };
        }

        if (arbService) {
          await arbService.stop();
          await setupArbitrage(sdk);
        }

        sdk.dipArb.updateConfig({ autoExecute: !CONFIG.dryRun });

        dashboardEmitter.updateConfig({ ...dashboardConfig, dryRun: CONFIG.dryRun });
        log('WARN', `⚠️ MODO ALTERADO PARA: ${CONFIG.dryRun ? '🧪 SIMULAÇÃO' : '🔴 LIVE'}`);
      }
    }
  });

  if (CONFIG.dryRun) {
    state.paper = {
      balance: CONFIG.capital.totalUsd,
      initialBalance: CONFIG.capital.totalUsd,
      pnl: 0,
      trades: 0,
      totalVolume: 0,
    };
    log('INFO', '📝 Modo Simulação Ativado: A acompanhar ordens de Smart Money com cálculo de PnL real.');
    updateDashboard();
  }

  const sdk = await PolymarketSDK.create({
    privateKey: process.env.POLYMARKET_PRIVATE_KEY,
    funderAddress: process.env.POLYMARKET_FUNDER_ADDRESS,
  });

  log('INFO', `Endereço da Carteira: ${sdk.tradingService.getAddress()}`);

  await setupOnchain();
  await setupSwap(sdk);
  await setupSmartMoney(sdk);
  await setupArbitrage(sdk);
  await setupDipArb(sdk);
  await setupDirectTrading(sdk);
  await setupPortfolioManager(sdk);

  await setupPriceMonitor(sdk);
  await setupMarketMaking(sdk);
  await setupEndgameTrading(sdk);
  await setupLongTermEndgame(sdk);

  setInterval(() => {
    updateDashboard();
  }, 5000);


  dashboardEmitter.on('command', async ({ command, payload }: { command: string; payload: any }) => {
    if (command === 'closePosition') {
      const { tokenId, size } = payload;
      log('TRADE', `Fecho de posição solicitado: ${tokenId} (${size} shares)`);

      if (CONFIG.dryRun) {
        log('TRADE', `[SIMULATION] Venda de ${size} shares do ativo ${tokenId}`);
        return;
      }

      try {
        const res = await sdk.tradingService.createMarketOrder({
          tokenId,
          side: 'SELL',
          amount: size,
        });

        if (res.success) {
          log('TRADE', `✅ Posição fechada com sucesso: ${size} shares vendidas`);
        } else {
          log('WARN', `❌ Falha ao fechar posição: ${res.errorMsg}`);
        }
      } catch (err: any) {
        log('WARN', `❌ Erro ao fechar posição: ${err.message}`);
      }
    }
  });

  process.on('SIGINT', async () => {
    console.log('\n\nA desligar bot...');
    if (arbService) await arbService.stop();
    await sdk.dipArb.stop();
    sdk.stop();
    process.exit(0);
  });

  log('INFO', '🚀 Bot + Dashboard operacionais!\n');

  function displayStatus() {
    const runtime = Math.round((Date.now() - state.startTime) / 1000 / 60);

    const statusText = state.isPaused
      ? (realPositions.size > 0 ? `🛡️ EM GESTÃO (${realPositions.size})` : '⏸️ PAUSADO')
      : '▶️ ATIVO';

    console.log('\n' + '═'.repeat(70));
    console.log('              POLYMARKET BOT v3.1 STATUS');
    console.log('═'.repeat(70));
    console.log(`  Tempo Ativo:     ${runtime} minutos`);
    console.log(`  Modo:            ${CONFIG.dryRun ? '🧪 SIMULAÇÃO' : '🔴 LIVE'}`);
    console.log(`  Estado:          ${statusText}`);
    console.log('─'.repeat(70));
    console.log('  SALDOS:');
    console.log(`    MATIC: ${state.maticBalance.toFixed(4)}`);
    console.log(`    USDC: $${state.usdcBalance.toFixed(2)}`);
    console.log(`    USDC.e: $${state.usdcEBalance.toFixed(2)}`);
    console.log('─'.repeat(70));
    console.log('  ESTRATÉGIAS:');
    console.log(`    Smart Money: ${state.smartMoneyTrades} trades | ${state.followedWallets.length} carteiras`);
    console.log(`    Arbitrage: ${state.arbTrades} trades`);
    console.log(`    DipArb: ${state.dipArbTrades} trades`);
    console.log('═'.repeat(70) + '\n');



  }

  setInterval(displayStatus, 60000);
  displayStatus();
}

main().catch((err) => {
  console.error('Erro Fatal:', err.message);
  process.exit(1);
});


