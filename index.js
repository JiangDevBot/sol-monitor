import axios from 'axios';
import cron from 'node-cron';
import dotenv from 'dotenv';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

dotenv.config();

const requiredEnv = ['TG_BOT_TOKEN', 'TG_CHAT_ID'];
for (const k of requiredEnv) {
  if (!process.env[k]) {
    console.error(`Missing env: ${k}`);
    process.exit(1);
  }
}

const CFG = {
  tgBotToken: process.env.TG_BOT_TOKEN,
  tgChatId: process.env.TG_CHAT_ID,
  cronTz: process.env.CRON_TZ || 'Asia/Shanghai',
  cronExpr: process.env.CRON_EXPRESSION || '0 */4 * * *',

  solPriceAlertPct: Number(process.env.SOL_PRICE_ALERT_PCT ?? '10'),
  stablecoinSupplyAlertPct: Number(process.env.STABLECOIN_SUPPLY_ALERT_PCT ?? '5'),
  dexVolumeAlertPct: Number(process.env.DEX_VOLUME_ALERT_PCT ?? '20'),

  coingeckoUrl:
    process.env.COINGECKO_URL ||
    'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true',
  stablecoinChainsUrl: process.env.STABLECOIN_CHAINS_URL || 'https://stablecoins.llama.fi/stablecoinchains',
  dexVolumeUrl:
    process.env.DEX_VOLUME_URL ||
    'https://api.llama.fi/overview/dexs/Solana?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true',

  statePath: process.env.STATE_PATH || './state.json',
  sendErrorAlerts: String(process.env.SEND_ERROR_ALERTS || 'true').toLowerCase() === 'true',
};

function nowIso() {
  return new Date().toISOString();
}

function fmtUsd(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return 'N/A';
  const x = Number(n);
  if (Math.abs(x) >= 1e9) return `$${(x / 1e9).toFixed(2)}B`;
  if (Math.abs(x) >= 1e6) return `$${(x / 1e6).toFixed(2)}M`;
  if (Math.abs(x) >= 1e3) return `$${(x / 1e3).toFixed(2)}K`;
  return `$${x.toFixed(2)}`;
}

function pctChange(curr, prev) {
  if (prev === null || prev === undefined) return null;
  const p = Number(prev);
  const c = Number(curr);
  if (!Number.isFinite(p) || !Number.isFinite(c) || p === 0) return null;
  return ((c - p) / p) * 100;
}

async function loadState(path) {
  if (!existsSync(path)) return null;
  try {
    const raw = await readFile(path, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveState(path, state) {
  await writeFile(path, JSON.stringify(state, null, 2), 'utf8');
}

async function tgSend(text) {
  const url = `https://api.telegram.org/bot${CFG.tgBotToken}/sendMessage`;
  await axios.post(url, {
    chat_id: CFG.tgChatId,
    text,
    disable_web_page_preview: true,
  });
}

async function fetchSolPrice() {
  const { data } = await axios.get(CFG.coingeckoUrl, { timeout: 15000 });
  const sol = data?.solana;
  return {
    priceUsd: sol?.usd ?? null,
    change24hPct: sol?.usd_24h_change ?? null,
    updatedAt: sol?.last_updated_at ? new Date(sol.last_updated_at * 1000).toISOString() : null,
  };
}

async function fetchStablecoinSupplySolana() {
  const { data } = await axios.get(CFG.stablecoinChainsUrl, { timeout: 20000 });
  const rows = Array.isArray(data) ? data : data?.chains;
  if (!Array.isArray(rows)) {
    return { supplyUsd: null, raw: null };
  }
  const row = rows.find((x) => String(x?.name || x?.chain || '').toLowerCase() === 'solana');
  const supplyUsd =
    row?.peggedUSD ??
    row?.totalCirculatingUSD ??
    row?.totalCirculating ??
    row?.circulating ??
    null;
  return { supplyUsd: supplyUsd == null ? null : Number(supplyUsd), raw: row ?? null };
}

function parseDexVolumeFromResponse(data) {
  if (!data) return null;
  if (typeof data.total24h === 'number') return data.total24h;
  if (typeof data.totalVolume24h === 'number') return data.totalVolume24h;
  if (typeof data.total7d === 'number') return data.total7d;

  const overview = data?.overview;
  if (overview && typeof overview.total24h === 'number') return overview.total24h;
  if (overview && typeof overview.totalVolume24h === 'number') return overview.totalVolume24h;

  const totalDataChart = data?.totalDataChart;
  if (Array.isArray(totalDataChart) && totalDataChart.length > 0) {
    const last = totalDataChart[totalDataChart.length - 1];
    if (Array.isArray(last) && typeof last[1] === 'number') return last[1];
  }

  const totalDataChartBreakdown = data?.totalDataChartBreakdown;
  if (totalDataChartBreakdown && typeof totalDataChartBreakdown.total24h === 'number') return totalDataChartBreakdown.total24h;

  return null;
}

async function fetchDexVolumeSolana() {
  const { data } = await axios.get(CFG.dexVolumeUrl, { timeout: 20000 });
  const v = parseDexVolumeFromResponse(data);
  return { volume24hUsd: v == null ? null : Number(v) };
}

function buildMessage({ snapshot, deltas, alerts }) {
  const lines = [];
  lines.push(`SOL Monitor (${new Date().toLocaleString('zh-CN', { timeZone: CFG.cronTz })})`);
  lines.push('');

  const p = snapshot.sol.priceUsd;
  const p24 = snapshot.sol.change24hPct;
  lines.push(`SOL Price: ${p == null ? 'N/A' : `$${Number(p).toFixed(2)}`} (24h: ${p24 == null ? 'N/A' : `${Number(p24).toFixed(2)}%`})`);

  const s = snapshot.stablecoins.supplyUsd;
  const sDelta = deltas.stablecoinSupplyPct;
  lines.push(
    `Solana Stablecoin Supply: ${fmtUsd(s)}${sDelta == null ? '' : ` (Δ since last: ${sDelta.toFixed(2)}%)`}`
  );

  const d = snapshot.dex.volume24hUsd;
  const dDelta = deltas.dexVolumePct;
  lines.push(
    `Solana DEX Volume (24h): ${fmtUsd(d)}${dDelta == null ? '' : ` (Δ since last: ${dDelta.toFixed(2)}%)`}`
  );

  if (alerts.length > 0) {
    lines.push('');
    lines.push('Alerts:');
    for (const a of alerts) lines.push(`- ${a}`);
  }

  return lines.join('\n');
}

function detectAlerts({ deltas, snapshot }) {
  const alerts = [];

  if (deltas.pricePct != null && Math.abs(deltas.pricePct) >= CFG.solPriceAlertPct) {
    alerts.push(`SOL price moved ${deltas.pricePct.toFixed(2)}% since last check`);
  }

  if (deltas.stablecoinSupplyPct != null && Math.abs(deltas.stablecoinSupplyPct) >= CFG.stablecoinSupplyAlertPct) {
    alerts.push(`Stablecoin supply moved ${deltas.stablecoinSupplyPct.toFixed(2)}% since last check`);
  }

  if (deltas.dexVolumePct != null && Math.abs(deltas.dexVolumePct) >= CFG.dexVolumeAlertPct) {
    alerts.push(`DEX volume moved ${deltas.dexVolumePct.toFixed(2)}% since last check`);
  }

  if (snapshot.sol.priceUsd == null) alerts.push('SOL price unavailable');
  if (snapshot.stablecoins.supplyUsd == null) alerts.push('Stablecoin supply unavailable');
  if (snapshot.dex.volume24hUsd == null) alerts.push('DEX volume unavailable');

  return alerts;
}

async function runOnce({ notifyEvenIfNoAlert = true } = {}) {
  const prev = await loadState(CFG.statePath);

  let snapshot;
  try {
    const [sol, stablecoins, dex] = await Promise.all([
      fetchSolPrice(),
      fetchStablecoinSupplySolana(),
      fetchDexVolumeSolana(),
    ]);

    snapshot = {
      at: nowIso(),
      sol,
      stablecoins,
      dex,
    };
  } catch (e) {
    const msg = `SOL Monitor error (${nowIso()}): ${e?.message || String(e)}`;
    console.error(msg);
    if (CFG.sendErrorAlerts) {
      try {
        await tgSend(msg);
      } catch (e2) {
        console.error(`Telegram send failed: ${e2?.message || String(e2)}`);
      }
    }
    return;
  }

  const deltas = {
    pricePct: pctChange(snapshot.sol.priceUsd, prev?.sol?.priceUsd),
    stablecoinSupplyPct: pctChange(snapshot.stablecoins.supplyUsd, prev?.stablecoins?.supplyUsd),
    dexVolumePct: pctChange(snapshot.dex.volume24hUsd, prev?.dex?.volume24hUsd),
  };

  const alerts = detectAlerts({ deltas, snapshot });
  const text = buildMessage({ snapshot, deltas, alerts });

  if (notifyEvenIfNoAlert || alerts.length > 0) {
    try {
      await tgSend(text);
    } catch (e) {
      console.error(`Telegram send failed: ${e?.message || String(e)}`);
    }
  }

  await saveState(CFG.statePath, snapshot);
}

async function main() {
  console.log(`Starting SOL Monitor at ${nowIso()}`);
  console.log(`Cron: ${CFG.cronExpr} (${CFG.cronTz})`);

  await runOnce({ notifyEvenIfNoAlert: true });

  cron.schedule(
    CFG.cronExpr,
    async () => {
      await runOnce({ notifyEvenIfNoAlert: true });
    },
    { timezone: CFG.cronTz }
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
