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
    const conditionId = '0x3ed1fb66b2f288a9a9c9136f3397ee0e873f41d1738552023c2ed7331bd431dd';
    const yesTokenId = '62845494883943448502954249509053840821436994077471843976879370057139209353900';
    const noTokenId = '91772918242741712779969720552516813432521852104884471141197034015648118123677';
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