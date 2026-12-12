export interface OrderBookValidationResult {
    isValid: boolean;
    averageExecutionPrice: number;
    maxPriceTouched: number;
    totalShares: number;
    reason?: string;
}

export class OrderbookService {
    private cache: Map<string, { data: any; timestamp: number }> = new Map();
    private cacheTtlMs: number;

    constructor(cacheTtlMs = 500) {
        this.cacheTtlMs = cacheTtlMs;
    }

    /**
     * Valida o slippage e a profundidade do orderbook simulando o preenchimento de uma ordem pelo tamanho (USDC)
     */
    async validateOrderBookSlippage(
        tokenId: string,
        amountUsdc: number,
        maxAllowedPrice: number = 0.75,
        minAllowedPrice: number = 0.25
    ): Promise<OrderBookValidationResult> {
        try {
            // Podes usar fetch direto ou o método correspondente da SDK se disponível
            const response = await fetch(`https://clob.polymarket.com/book?token_id=${tokenId}`);
            if (!response.ok) {
                return { isValid: false, averageExecutionPrice: 0, maxPriceTouched: 0, totalShares: 0, reason: 'Erro ao contactar a API do CLOB' };
            }

            const bookData = (await response.json()) as any;

            if (!bookData || !bookData.asks || bookData.asks.length === 0) {
                return { isValid: false, averageExecutionPrice: 0, maxPriceTouched: 0, totalShares: 0, reason: 'Livro de ordens sem asks disponíveis' };
            }

            let remainingUsdc = amountUsdc;
            let totalShares = 0;
            let maxPriceTouched = 0;

            // Ordenar os asks por preço ascendente
            const sortedAsks = [...bookData.asks].sort((a: any, b: any) => Number(a.price) - Number(b.price));

            for (const ask of sortedAsks) {
                const askPrice = Number(ask.price);
                const askSize = Number(ask.size);
                const costAtThisLevel = askPrice * askSize;

                if (remainingUsdc <= costAtThisLevel) {
                    const sharesNeeded = remainingUsdc / askPrice;
                    totalShares += sharesNeeded;
                    maxPriceTouched = Math.max(maxPriceTouched, askPrice);
                    remainingUsdc = 0;
                    break;
                } else {
                    remainingUsdc -= costAtThisLevel;
                    totalShares += askSize;
                    maxPriceTouched = Math.max(maxPriceTouched, askPrice);
                }
            }

            if (remainingUsdc > 0) {
                return { isValid: false, averageExecutionPrice: 0, maxPriceTouched, totalShares, reason: `Liquidez insuficiente no livro para preencher os $${amountUsdc}` };
            }

            const averageExecutionPrice = amountUsdc / totalShares;

            if (maxPriceTouched > maxAllowedPrice) {
                return { isValid: false, averageExecutionPrice, maxPriceTouched, totalShares, reason: `Pior preço necessário no livro (${maxPriceTouched.toFixed(2)}) excede o teto de ${maxAllowedPrice}` };
            }

            if (averageExecutionPrice < minAllowedPrice) {
                return { isValid: false, averageExecutionPrice, maxPriceTouched, totalShares, reason: `Preço médio (${averageExecutionPrice.toFixed(2)}) abaixo do piso de ${minAllowedPrice}` };
            }

            return {
                isValid: true,
                averageExecutionPrice,
                maxPriceTouched,
                totalShares
            };

        } catch (error) {
            return { isValid: false, averageExecutionPrice: 0, maxPriceTouched: 0, totalShares: 0, reason: `Exceção ao validar order book: ${(error as Error).message}` };
        }
    }

    async getBestBidPrice(tokenId: string): Promise<number | null> {
        try {
            const response = await fetch(`https://clob.polymarket.com/book?token_id=${tokenId}`);
            if (!response.ok) {
                return null;
            }

            const bookData = (await response.json()) as any;
            const bids = bookData?.bids;

            if (!bids || bids.length === 0) {
                return null;
            }

            // Ordenar os bids por preço descendente para encontrar o maior (o comprador mais alto)
            const sortedBids = [...bids].sort((a: any, b: any) => Number(b.price) - Number(a.price));
            const bestBidPrice = Number(sortedBids[0].price);

            return isNaN(bestBidPrice) ? null : bestBidPrice;
        } catch (error) {
            console.error(`[OrderbookService] ❌ Erro ao obter best bid para ${tokenId}:`, (error as Error).message);
            return null;
        }
    }

    private async fetchBookCached(tokenId: string): Promise<any | null> {
        const now = Date.now();
        const cached = this.cache.get(tokenId);
        if (cached && now - cached.timestamp <= this.cacheTtlMs) {
            return cached.data;
        }

        const response = await fetch(`https://clob.polymarket.com/book?token_id=${tokenId}`);
        if (!response.ok) {
            return null;
        }

        const bookData = (await response.json()) as any;
        this.cache.set(tokenId, { data: bookData, timestamp: now });
        return bookData;
    }

    async getBestAskPrice(tokenId: string): Promise<number | null> {
        try {
            const bookData = await this.fetchBookCached(tokenId);
            const asks = bookData?.asks;

            if (!asks || asks.length === 0) {
                return null;
            }

            // Ordenar os asks por preço ascendente para encontrar o menor (o vendedor mais baixo)
            const sortedAsks = [...asks].sort((a: any, b: any) => Number(a.price) - Number(b.price));
            const bestAskPrice = Number(sortedAsks[0].price);

            return isNaN(bestAskPrice) ? null : bestAskPrice;
        } catch (error) {
            console.error(`[OrderbookService] ❌ Erro ao obter best ask para ${tokenId}:`, (error as Error).message);
            return null;
        }
    }
}