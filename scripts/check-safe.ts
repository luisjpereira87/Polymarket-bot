import 'dotenv/config';
import { ethers } from 'ethers';

async function check() {
    const provider = new ethers.providers.JsonRpcProvider(
        process.env.POLYGON_RPC || 'https://polygon-bor-rpc.publicnode.com',
        { name: 'matic', chainId: 137 }
    );

    const funder = '0xA54565850546fA81E11880F493749c7a07Aa7eDF';
    const privateKey = process.env.POLYMARKET_PRIVATE_KEY || process.env.PRIVATE_KEY;

    if (!privateKey) {
        console.log('❌ Chave privada não encontrada no .env (POLYMARKET_PRIVATE_KEY ou PRIVATE_KEY)');
        return;
    }

    const signer = new ethers.Wallet(privateKey).address;
    const code = await provider.getCode(funder);
    console.log('É contrato?', code !== '0x');

    const safe = new ethers.Contract(
        funder,
        [
            'function getOwners() view returns (address[])',
            'function getThreshold() view returns (uint256)',
            'function VERSION() view returns (string)',
        ],
        provider
    );

    try {
        const [owners, threshold, version] = await Promise.all([
            safe.getOwners(),
            safe.getThreshold(),
            safe.VERSION(),
        ]);
        console.log('✅ É Gnosis Safe!', {
            version,
            threshold: threshold.toString(),
            owners,
            signerIsOwner: owners.map((o: string) => o.toLowerCase()).includes(signer.toLowerCase()),
        });
    } catch (e) {
        console.log('❌ Não respondeu como Gnosis Safe:', (e as Error).message);
    }
}

check().catch(console.error);