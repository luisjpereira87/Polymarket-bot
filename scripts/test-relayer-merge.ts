import { createSecureClient, relayerApiKey } from '@polymarket/client';
import { privateKey } from '@polymarket/client/viem';
import 'dotenv/config';
import { ethers } from 'ethers';

const CTF_ADDR = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';

async function main() {
  const signerKey =
    process.env.SIGNER_PRIVATE_KEY ||
    process.env.POLYMARKET_PRIVATE_KEY ||
    process.env.PRIVATE_KEY;

  const walletAddress =
    process.env.POLYMARKET_WALLET_ADDRESS ||
    process.env.POLYMARKET_FUNDER_ADDRESS ||
    '0xA54565850546fA81E11880F493749c7a07Aa7eDF';

  const apiKeyValue = process.env.POLYMARKET_RELAYER_API_KEY;
  const apiKeyAddress = process.env.POLYMARKET_RELAYER_API_KEY_ADDRESS;

  if (!signerKey) {
    throw new Error('Falta SIGNER_PRIVATE_KEY / POLYMARKET_PRIVATE_KEY / PRIVATE_KEY no .env');
  }
  if (!apiKeyValue || !apiKeyAddress) {
    throw new Error(
      'Faltam POLYMARKET_RELAYER_API_KEY ou POLYMARKET_RELAYER_API_KEY_ADDRESS no .env'
    );
  }

  // 1. Verificar saldo on-chain na Proxy Wallet antes de chamar o relayer
  const provider = new ethers.providers.JsonRpcProvider(
    process.env.POLYGON_RPC || 'https://polygon-bor-rpc.publicnode.com',
    { name: 'matic', chainId: 137 }
  );

  const erc1155 = new ethers.Contract(
    CTF_ADDR,
    ['function balanceOf(address account, uint256 id) view returns (uint256)'],
    provider
  );

  const conditionId = '0x3ed1fb66b2f288a9a9c9136f3397ee0e873f41d1738552023c2ed7331bd431dd';
  const yesTokenId = '62845494883943448502954249509053840821436994077471843976879370057139209353900';
  const noTokenId = '91772918242741712779969720552516813432521852104884471141197034015648118123677';
  const amountShares = 5;
  const amountRaw = ethers.BigNumber.from(amountShares).mul(1_000_000);

  const [yesBal, noBal] = await Promise.all([
    erc1155.balanceOf(walletAddress, yesTokenId),
    erc1155.balanceOf(walletAddress, noTokenId),
  ]);

  console.log('Saldos em walletAddress:', {
    walletAddress,
    yes: ethers.utils.formatUnits(yesBal, 6),
    no: ethers.utils.formatUnits(noBal, 6),
    needed: amountShares,
  });

  if (yesBal.lt(amountRaw) || noBal.lt(amountRaw)) {
    throw new Error('Saldo insuficiente de YES ou NO na proxy wallet para testar o merge.');
  }

  // 2. Criar cliente autenticado com Relayer API Key
  const client = await createSecureClient({
    signer: privateKey(signerKey as `0x${string}`),
    wallet: walletAddress as `0x${string}`,
    apiKey: relayerApiKey({
      key: apiKeyValue,
      address: apiKeyAddress as `0x${string}`,
    }),
  });

  console.log('Cliente criado. Conta:', (client as any).account ?? walletAddress);

  // Listar métodos disponíveis no client para confirmar assinatura exata se necessário
  const proto = Object.getPrototypeOf(client) || {};
  const candidateMethods = [
    ...new Set([
      ...Object.getOwnPropertyNames(client),
      ...Object.getOwnPropertyNames(proto),
    ]),
  ].filter((m) => /merge|split|redeem|position|ctf|router/i.test(m));

  console.log('Métodos relacionados encontrados no client:', candidateMethods);

  // 3. Tentar executar o merge (ajusta os argumentos conforme a assinatura da versão do SDK)
  const anyClient = client as any;

  if (typeof anyClient.merge === 'function') {
    const res = await anyClient.merge({
      conditionId,
      amount: amountRaw.toBigInt(),
    });
    console.log('Resultado client.merge:', res);
    return;
  }

  if (typeof anyClient.mergePositions === 'function') {
    const res = await anyClient.mergePositions({
      conditionId,
      amount: amountRaw.toBigInt(),
    });
    console.log('Resultado client.mergePositions:', res);
    return;
  }

  console.log(
    'Nenhum método merge/mergePositions direto foi detetado automaticamente. Verifica os métodos listados acima para chamar o método exato da tua versão de @polymarket/client.'
  );
}

main().catch((err) => {
  console.error('❌ Erro no teste:', err);
  process.exit(1);
});