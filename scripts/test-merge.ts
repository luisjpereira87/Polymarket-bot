import 'dotenv/config';
import { ethers } from 'ethers';
import { RateLimiter } from '../src/core/rate-limiter';
import { UnifiedCache } from '../src/core/unified-cache';
import { TradingService } from '../src/services/trading-service';

async function main() {
    const testProvider = new ethers.providers.JsonRpcProvider(
        process.env.POLYGON_RPC || 'https://polygon-bor-rpc.publicnode.com',
        { name: 'matic', chainId: 137 }
    );

    const net = await testProvider.getNetwork();
    const block = await testProvider.getBlockNumber();
    console.log('Rede RPC OK:', net, 'Bloco:', block);

    const rateLimiter = new RateLimiter();
    const cache = {} as UnifiedCache;

    const trading = new TradingService(rateLimiter, cache, {
        privateKey: process.env.POLYMARKET_PRIVATE_KEY!,
        rpcUrl: process.env.POLYGON_RPC,
        chainId: 137,
        funderAddress: process.env.POLYMARKET_FUNDER_ADDRESS,
    });

    // Substitui pelos valores de um mercado onde tenhas YES e NO
    const conditionId = '0x63f07199fbe0180b93fbdd7b241d6121736957e3ea6bff098808e0f1152b365d';
    const yesTokenId = '106674207754016762707641426758066871769363803953741545682782048336184327384954';
    const noTokenId = '97980069664837648806759822273765362652497196025386236076872627221060414754460';
    const amount = 5; // testa primeiro com valor pequeno

    const res = await trading.mergePassivePair({
        conditionId,
        yesTokenId,
        noTokenId,
        amount,
    });

    console.log('Resultado mergePassivePair:', res);
}

main().catch(console.error);