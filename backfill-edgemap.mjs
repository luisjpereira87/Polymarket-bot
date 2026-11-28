#!/usr/bin/env node
// Uso: node backfill-edgemap.mjs [--coin ALL|BTC|ETH|SOL] [--days 14] [--table-days 16] [--fee 0.0156] [--half-spread 0.01] [--logs ./logs]
//
// MAPA DE EDGE POR BACKFILL, sem esperar por gravação ao vivo.
//   - Para os últimos `--days` dias, vai buscar à Polymarket, de cada mercado de 15 min já fechado:
//        Gamma:  resultado oficial (outcomePrices) e tokenIds
//        CLOB /prices-history (fidelity=1): caminho do preço do token Up (meio ou último negócio, ~1 ponto por minuto)
//   - Constrói a probabilidade justa P(Up | minutos, z_D) com klines de 1 s da Binance dos `--table-days` dias ANTERIORES
//     à janela de avaliação (walk-forward: a tabela nunca vê os dias que avalia).
//   - Para cada janela e minuto, compara  P justa − ask estimado − fee,  onde  ask estimado = preço do histórico + meia-diferença bid/ask
//     (--half-spread; se existir --logs/dutch-book.jsonl com bid e ask, usa a mediana medida nos teus logs).
//
// LIMITES: o histórico traz o preço do último negócio/meio, NÃO o ask. Um preço desatualizado parece "mercado lento", por isso o
// resultado é um LIMITE SUPERIOR do edge. Se mesmo assim não mostrar nada, a conclusão é forte. Se mostrar algo, confirma com asks ao vivo.
// A Binance (USDT) não é a Chainlink (USD). Precisa de rede e Node 18+. NÃO envia ordens.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const opt = { coin: 'ALL', days: 14, tableDays: 16, fee: 0.0156, halfSpread: null, logs: 'logs' };
for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--coin') opt.coin = String(args[++i]).toUpperCase();
    else if (a === '--days') opt.days = Number(args[++i]);
    else if (a === '--table-days') opt.tableDays = Number(args[++i]);
    else if (a === '--fee') opt.fee = Number(args[++i]);
    else if (a === '--half-spread') opt.halfSpread = Number(args[++i]);
    else if (a === '--logs') opt.logs = args[++i];
}
const SYMBOL = { BTC: 'BTCUSDT', ETH: 'ETHUSDT', SOL: 'SOLUSDT' };
const coins = opt.coin === 'ALL' ? Object.keys(SYMBOL) : [opt.coin];
if (coins.some((c) => !SYMBOL[c])) { console.log('--coin: BTC, ETH, SOL ou ALL'); process.exit(1); }
const SEC = 1000, MIN = 60_000, WIN = 15 * MIN;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const f = (x, d = 3) => (x === null || x === undefined || !isFinite(x) ? '-' : Number(x).toFixed(d));
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const sd = (a) => { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const ci = (a) => (a.length >= 2 ? 1.96 * (sd(a) / Math.sqrt(a.length)) : NaN);
const median = (a) => { if (!a.length) return NaN; const v = [...a].sort((x, y) => x - y); return v[Math.floor(v.length / 2)]; };

// ───────────── meia-diferença bid/ask a partir dos teus logs (se existir) ─────────────
let halfSpread = opt.halfSpread;
if (halfSpread === null) {
    halfSpread = 0.01;
    const lf = path.join(opt.logs, 'dutch-book.jsonl');
    if (existsSync(lf)) {
        const hs = [];
        for (const line of readFileSync(lf, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try {
                const r = JSON.parse(line);
                if (typeof r.askUp === 'number' && typeof r.bidUp === 'number' && r.askUp > r.bidUp && r.askUp < 0.95 && r.askUp > 0.05) hs.push((r.askUp - r.bidUp) / 2);
            } catch { /* ignora */ }
        }
        if (hs.length >= 100) { halfSpread = median(hs); console.log(`Meia-diferença bid/ask medida nos logs (mediana de ${hs.length} amostras): ${f(halfSpread, 4)}`); }
        else console.log(`Logs com poucas amostras de bid/ask (${hs.length}): uso ${halfSpread}`);
    } else console.log(`Sem logs em ${lf}: meia-diferença assumida = ${halfSpread}`);
} else console.log(`Meia-diferença bid/ask (parâmetro): ${halfSpread}`);
console.log(`Fee ${f(opt.fee * 100, 2)}% sobre a entrada (placeholder) | avaliação: últimos ${opt.days} dias | tabela: ${opt.tableDays} dias anteriores\n`);

// ───────────── klines de 1 s (mesma cache binária do backtest-twap) ─────────────
const KDAYS = opt.days + opt.tableDays;
async function load1s(symbol, days) {
    mkdirSync('cache', { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const cacheFile = `cache/klines1s-${symbol}-${days}d-${day}.bin`;
    if (existsSync(cacheFile)) {
        console.log(`  (cache: ${cacheFile})`);
        const buf = readFileSync(cacheFile);
        return { t0: buf.readDoubleLE(0), closes: new Float64Array(buf.buffer.slice(buf.byteOffset + 8, buf.byteOffset + buf.length)) };
    }
    const end = Math.floor(Date.now() / SEC) * SEC;
    const t0 = Math.ceil((end - days * 86_400_000) / WIN) * WIN;
    const n = Math.floor((end - t0) / SEC);
    const closes = new Float64Array(n).fill(NaN);
    const queue = []; for (let s = 0; s < n; s += 1000) queue.push(s);
    const total = queue.length; let done = 0;
    console.log(`  a descarregar ${n} klines de 1 s de ${symbol} (${total} pedidos, 4 em paralelo)...`);
    await Promise.all(Array.from({ length: 4 }, async () => {
        while (queue.length) {
            const s = queue.shift();
            const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1s&startTime=${t0 + s * SEC}&limit=1000`;
            let rows = null;
            for (let a = 0; a < 4 && !rows; a++) {
                try {
                    const r = await fetch(url);
                    if (r.status === 429 || r.status >= 500) { await sleep(1500 * (a + 1)); continue; }
                    if (!r.ok) throw new Error(`HTTP ${r.status}`);
                    rows = await r.json();
                } catch (e) { if (a === 3) throw new Error(`falha a obter klines de 1 s (${e.message})`); await sleep(1000 * (a + 1)); }
            }
            for (const x of rows) { const i = Math.round((Number(x[0]) - t0) / SEC); if (i >= 0 && i < n) closes[i] = Number(x[4]); }
            if (++done % 100 === 0) process.stdout.write(`    ${done}/${total}\r`);
            await sleep(40);
        }
    }));
    process.stdout.write('\n');
    const head = Buffer.alloc(8); head.writeDoubleLE(t0, 0);
    writeFileSync(cacheFile, Buffer.concat([head, Buffer.from(closes.buffer)]));
    return { t0, closes };
}

// ───────────── histórico de mercados (Gamma + CLOB), com cache em disco ─────────────
async function getJson(url) {
    for (let a = 0; a < 4; a++) {
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 12_000);
            const r = await fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
            if (r.status === 429 || r.status >= 500) { await sleep(1500 * (a + 1)); continue; }
            if (!r.ok) return null;
            return await r.json();
        } catch { await sleep(1000 * (a + 1)); }
    }
    return null;
}
const parseMaybe = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

async function fetchWindow(coin, ws) {
    const slug = `${coin.toLowerCase()}-updown-15m-${ws / 1000}`;
    const g = await getJson(`https://gamma-api.polymarket.com/markets?slug=${slug}&closed=true`);
    const m = Array.isArray(g) ? g[0] : g;
    if (!m) return { err: 'sem mercado' };
    const outcomes = parseMaybe(m.outcomes), prices = parseMaybe(m.outcomePrices)?.map(Number), tokens = parseMaybe(m.clobTokenIds);
    if (!outcomes || !prices || !tokens) return { err: 'formato' };
    const iUp = outcomes.findIndex((x) => /^(up|yes)$/i.test(String(x)));
    if (iUp < 0) return { err: 'sem Up' };
    let up;
    if (prices[iUp] >= 0.99 && prices[1 - iUp] <= 0.01) up = true;
    else if (prices[iUp] <= 0.01 && prices[1 - iUp] >= 0.99) up = false;
    else return { err: 'não resolvido' };
    const sTs = ws / 1000 - 120, eTs = ws / 1000 + 900 + 60;
    const h = await getJson(`https://clob.polymarket.com/prices-history?market=${tokens[iUp]}&startTs=${sTs}&endTs=${eTs}&fidelity=1`);
    const hist = Array.isArray(h?.history) ? h.history : Array.isArray(h) ? h : null;
    if (!hist) return { err: 'sem histórico' };
    const pts = hist.map((x) => [Number(x.t), Number(x.p)]).filter(([t, p]) => isFinite(t) && isFinite(p));
    return { up, pts };
}

async function loadHistory(coin, wsList) {
    mkdirSync('cache', { recursive: true });
    const file = `cache/hist-${coin}.json`;
    const store = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    const todo = wsList.filter((ws) => !(String(ws) in store));
    console.log(`  ${coin}: ${wsList.length} janelas, ${wsList.length - todo.length} já em cache, ${todo.length} a obter (4 em paralelo)...`);
    const queue = [...todo]; let done = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
        while (queue.length) {
            const ws = queue.shift();
            store[String(ws)] = await fetchWindow(coin, ws);
            if (++done % 100 === 0) { process.stdout.write(`    ${done}/${todo.length}\r`); writeFileSync(file, JSON.stringify(store)); }
            await sleep(30);
        }
    }));
    process.stdout.write('\n');
    writeFileSync(file, JSON.stringify(store));
    return store;
}

// ───────────── tabela empírica P(Up | minutos, z_D), só com dias ANTERIORES ─────────────
const GROUPS = [[1, 2], [3, 4], [5, 6], [7, 8], [9, 10], [11, 12], [13, 14]];
const groupOf = (m) => Math.min(GROUPS.length - 1, Math.max(0, Math.ceil(m / 2) - 1));
const ZE = [-1e9, -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 1e9];
const zBucket = (z) => { for (let i = 0; i < ZE.length - 1; i++) if (z >= ZE[i] && z < ZE[i + 1]) return i; return -1; };
const MIN_CELL_N = 40; // (já não usado: ver ajuste probit)

// ───────────── ajuste probit P(Up) = Φ(α + β·z), por moeda e fase (substitui as faixas de z) ─────────────
function normCdf(x) {
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const d = 0.3989423 * Math.exp((-x * x) / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return x > 0 ? 1 - p : p;
}
const normPdf = (x) => Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
/** Máxima verosimilhança (scoring de Fisher). β>1: o mercado real é MAIS decidido do que Φ(z); β<1: menos. α<0: deriva descendente. */
function fitProbit(zs, ys) {
    let a = 0, b = 1;
    for (let it = 0; it < 40; it++) {
        let s0 = 0, s1 = 0, i00 = 0, i01 = 0, i11 = 0;
        for (let k = 0; k < zs.length; k++) {
            const z = zs[k], y = ys[k], eta = a + b * z;
            const p = Math.min(1 - 1e-6, Math.max(1e-6, normCdf(eta)));
            const ph = normPdf(eta), v = p * (1 - p);
            const sc = ((y - p) * ph) / v, w = (ph * ph) / v;
            s0 += sc; s1 += sc * z; i00 += w; i01 += w * z; i11 += w * z * z;
        }
        const det = i00 * i11 - i01 * i01;
        if (!(det > 1e-12)) break;
        const da = (i11 * s0 - i01 * s1) / det, db = (-i01 * s0 + i00 * s1) / det;
        a += da; b += db;
        if (Math.abs(da) + Math.abs(db) < 1e-8) break;
    }
    return { a, b, n: zs.length };
}
const MIN_FIT_N = 200;


function coinTools({ t0, closes }) {
    const N = closes.length;
    const idx = (t) => Math.round((t - t0) / SEC);
    const at = (i) => { for (let k = 0; k < 5; k++) { const v = closes[i - k]; if (v > 0) return v; } return NaN; };
    const twap = (i0, len) => { let s = 0, c = 0; for (let i = i0; i < i0 + len; i++) { const v = closes[i]; if (v > 0) { s += v; c++; } } return c >= 55 ? s / c : NaN; };
    const sigma = (iT) => { let sum = 0, n = 0; for (let k = 0; k < 60; k++) { const a = at(iT - k * 60), b = at(iT - (k + 1) * 60); if (a > 0 && b > 0) { sum += Math.log(a / b) ** 2; n++; } } return n >= 40 ? Math.sqrt(sum / n) / Math.sqrt(60) : NaN; };
    const ref = (ws) => { const i0 = idx(ws); if (i0 < 4000 || i0 + 900 > N) return null; const P0 = twap(i0 - 60, 60), fin = twap(i0 + 900 - 60, 60); return P0 > 0 && fin > 0 ? { i0, P0, up: fin >= P0 } : null; };
    return { N, t0, idx, at, sigma, ref };
}

const data = {};
for (const c of coins) {
    console.log(`${c}:`);
    const raw = await load1s(SYMBOL[c], KDAYS);
    const T = coinTools(raw);
    const endMs = raw.t0 + T.N * SEC;
    const evalStart = Math.ceil((endMs - opt.days * 86_400_000) / WIN) * WIN;
    const lastWs = Math.floor((Date.now() - 50 * MIN) / WIN) * WIN;
    const wsEval = []; for (let ws = evalStart; ws <= lastWs; ws += WIN) wsEval.push(ws);
    // tabela (dias anteriores)
    const zsG = GROUPS.map(() => []), ysG = GROUPS.map(() => []);
    let nt = 0;
    for (let ws = Math.ceil((raw.t0 + 4 * 3_600_000) / WIN) * WIN; ws < evalStart; ws += WIN) {
        const w = T.ref(ws); if (!w) continue;
        nt++;
        for (let m = 1; m <= 14; m++) {
            const iT = w.i0 + 60 * m - 1, S = T.at(iT), s = T.sigma(iT);
            if (!(S > 0) || !(s > 0)) continue;
            zsG[groupOf(m)].push((S / w.P0 - 1) / (s * Math.sqrt(900 - 60 * m - 40)));
            ysG[groupOf(m)].push(w.up ? 1 : 0);
        }
    }
    const fit = GROUPS.map((_, g) => fitProbit(zsG[g], ysG[g]));
    console.log(`  tabela: ${nt} janelas anteriores à avaliação | ajuste P(Up)=Φ(α+β·z) por fase:`);
    console.log('    ' + GROUPS.map((gr, g) => `min ${gr[0]}-${gr[1]}: α=${f(fit[g].a, 2)} β=${f(fit[g].b, 2)}`).join(' | '));
    const store = await loadHistory(c, wsEval);
    data[c] = { T, fit, wsEval, store, evalStart };
}

// ───────────── observações ─────────────
const obs = [];
const drop = { semHist: 0, semKlines: 0, semCelula: 0, ask: 0, naoRes: 0 };
for (const c of coins) {
    const { T, fit, wsEval, store } = data[c];
    for (const ws of wsEval) {
        const rec = store[String(ws)];
        if (!rec || rec.err) { if (rec?.err === 'não resolvido') drop.naoRes++; else drop.semHist++; continue; }
        if (!rec.pts || rec.pts.length < 5) { drop.semHist++; continue; }
        const w = T.ref(ws);
        if (!w) { drop.semKlines++; continue; }
        if (w.up !== rec.up) { /* regra D da Binance vs resultado oficial: usamos o OFICIAL para o PnL realizado */ }
        const day = new Date(ws).toISOString().slice(0, 10);
        for (let m = 1; m <= 14; m++) {
            const target = ws / 1000 + 60 * m;
            let best = null;
            for (const [t, p] of rec.pts) { const d = Math.abs(t - target); if (d <= 30 && (!best || d < best.d)) best = { t, p, d }; }
            if (!best) continue;
            const tau = ws / 1000 + 900 - best.t;
            if (tau < 60) continue;
            const iT = Math.floor(best.t) - Math.floor(T.t0 / SEC) - 1;
            const S = T.at(iT), s = T.sigma(iT);
            if (!(S > 0) || !(s > 0)) { drop.semKlines++; continue; }
            const z = (S / w.P0 - 1) / (s * Math.sqrt(tau - 40));
            const ft = fit[groupOf(m)];
            if (!ft || ft.n < MIN_FIT_N) { drop.semCelula++; continue; }
            const pUp = normCdf(ft.a + ft.b * z);
            for (const [side, mid, pFair, won, zSide] of [['Up', best.p, pUp, rec.up, z], ['Down', 1 - best.p, 1 - pUp, !rec.up, -z]]) {
                const ask = Math.min(0.99, mid + halfSpread);
                if (ask < 0.05 || ask > 0.95) { drop.ask++; continue; }
                const fee = opt.fee * ask;
                obs.push({ coin: c, day, g: groupOf(m), mid, ask, pFair, zSide, implied: pFair - ask - fee, realized: (won ? 1 : 0) - ask - fee });
            }
        }
    }
}

console.log(`\nObservações (lado × janela × minuto): ${obs.length} | janelas distintas: ${new Set(obs.map((o) => o.coin + o.day + o.g)).size > 0 ? Object.values(data).reduce((a, d) => a + d.wsEval.length, 0) : 0} avaliadas`);
console.log(`Descartadas: sem histórico=${drop.semHist} | sem klines/σ=${drop.semKlines} | sem ajuste=${drop.semCelula} | mercado não resolvido=${drop.naoRes} | ask fora de 0.05-0.95=${drop.ask}`);
if (obs.length < 100) { console.log('Poucas observações para tirar conclusões.'); process.exit(0); }

const head = '   grupo        |     n | ask est | P justa | edge implícito/share  | PnL realizado/share';
const line = (label, s) =>
    `   ${label.padEnd(12)} | ${String(s.length).padStart(5)} | ${f(mean(s.map((o) => o.ask)))}   | ${f(mean(s.map((o) => o.pFair)))}   | ${(mean(s.map((o) => o.implied)) >= 0 ? '+' : '') + f(mean(s.map((o) => o.implied)), 4)} (±${f(ci(s.map((o) => o.implied)), 4)}) | ${(mean(s.map((o) => o.realized)) >= 0 ? '+' : '') + f(mean(s.map((o) => o.realized)), 4)} (±${f(ci(s.map((o) => o.realized)), 4)})`;

console.log('\n(a) POR FASE DA JANELA');
console.log(head);
for (let g = 0; g < GROUPS.length; g++) { const s = obs.filter((o) => o.g === g); if (s.length >= 50) console.log(line(`min ${GROUPS[g][0]}-${GROUPS[g][1]}`, s)); }
console.log(line('TODAS', obs));

console.log('\n(b) POR FAIXA DE ASK ESTIMADO');
console.log(head);
const AE = [0, 0.2, 0.35, 0.5, 0.65, 0.8, 1.01];
for (let i = 0; i < AE.length - 1; i++) { const s = obs.filter((o) => o.ask >= AE[i] && o.ask < AE[i + 1]); if (s.length >= 50) console.log(line(`${f(AE[i], 2)}-${f(Math.min(AE[i + 1], 1), 2)}`, s)); }

console.log('\n(c) O MERCADO (preço do histórico, sem spread) É MAIS CONFIANTE DO QUE A HISTÓRIA? (lado favorito, P justa >= 0.5)');
console.log('   grupo        |     n | preço médio | P justa média | preço − P justa');
for (let g = 0; g < GROUPS.length; g++) {
    const s = obs.filter((o) => o.g === g && o.pFair >= 0.5);
    if (s.length >= 50) console.log(`   ${(`min ${GROUPS[g][0]}-${GROUPS[g][1]}`).padEnd(12)} | ${String(s.length).padStart(5)} | ${f(mean(s.map((o) => o.mid)))}       | ${f(mean(s.map((o) => o.pFair)))}         | ${(mean(s.map((o) => o.mid - o.pFair)) >= 0 ? '+' : '') + f(mean(s.map((o) => o.mid - o.pFair)), 3)}`);
}

console.log('\n(d) CONSISTÊNCIA DIA A DIA (edge implícito e PnL realizado médios por dia)');
console.log('   dia        |     n | edge implícito | PnL realizado');
const days = [...new Set(obs.map((o) => o.day))].sort();
for (const d of days) {
    const s = obs.filter((o) => o.day === d);
    if (s.length >= 50) console.log(`   ${d} | ${String(s.length).padStart(5)} | ${(mean(s.map((o) => o.implied)) >= 0 ? '+' : '') + f(mean(s.map((o) => o.implied)), 4).padStart(8)}       | ${(mean(s.map((o) => o.realized)) >= 0 ? '+' : '') + f(mean(s.map((o) => o.realized)), 4)}`);
}

console.log('\n(e) POR MOEDA');
console.log(head);
for (const c of coins) { const s = obs.filter((o) => o.coin === c); if (s.length >= 50) console.log(line(c, s)); }

console.log('\n(f) MAPA DE EDGE IMPLÍCITO (pontos por share; n entre parênteses). Colunas: z do LADO COMPRADO');
const ZS = [-1e9, -1, -0.5, 0, 0.5, 1, 2, 1e9];
const zsLab = (i) => (i === 0 ? 'z<-1' : i === ZS.length - 2 ? 'z>=2' : `${ZS[i]}..${ZS[i + 1]}`);
console.log('   ' + 'fase'.padEnd(10) + ZS.slice(0, -1).map((_, i) => zsLab(i).padStart(14)).join(''));
const best = [];
for (let g = 0; g < GROUPS.length; g++) {
    let out = `   ${(`min ${GROUPS[g][0]}-${GROUPS[g][1]}`).padEnd(10)}`;
    for (let i = 0; i < ZS.length - 1; i++) {
        const s = obs.filter((o) => o.g === g && o.zSide >= ZS[i] && o.zSide < ZS[i + 1]);
        if (s.length < 30) { out += '-'.padStart(14); continue; }
        const e = mean(s.map((o) => o.implied)) * 100;
        out += `${(e >= 0 ? '+' : '') + f(e, 1)}(${s.length})`.padStart(14);
        best.push({ cell: `min ${GROUPS[g][0]}-${GROUPS[g][1]} × ${zsLab(i)}`, e, c: ci(s.map((o) => o.implied)) * 100, n: s.length, ask: mean(s.map((o) => o.ask)), real: mean(s.map((o) => o.realized)) });
    }
    console.log(out);
}
console.log('\n(g) MELHORES CÉLULAS (n>=50), por edge implícito');
for (const b of best.filter((x) => x.n >= 50).sort((a, b) => b.e - a.e).slice(0, 5)) {
    console.log(`   ${b.cell.padEnd(24)} n=${String(b.n).padStart(5)} ask est.=${f(b.ask, 2)} edge=${(b.e >= 0 ? '+' : '') + f(b.e, 1)} pts (±${f(b.c, 1)}) | PnL realizado=${(b.real >= 0 ? '+' : '') + f(b.real * 100, 1)} pts`);
}
console.log('\nLeitura:');
console.log(' - o resultado é um LIMITE SUPERIOR do edge: o histórico é o último negócio/meio, e um preço desatualizado parece "mercado lento";');
console.log(' - procura edge implícito > 0 com o intervalo longe de 0, em células vizinhas coerentes e em VÁRIOS dias (secção d);');
console.log(' - o PnL realizado deve acompanhar o implícito; se não acompanhar, o edge não se materializa;');
console.log(' - as 3 moedas são correlacionadas e as observações da mesma janela também: os intervalos são otimistas.');
