import "./style.css";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  parseUnits,
  type Address,
  type EIP1193Provider,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import {
  AMMORA_NATIVE_TOKEN,
  AmmoraRouteClient,
  AmmoraV4LaunchCurveClient,
  ammoraLaunchFactoryV4Abi,
  ammoraLaunchPoolV4Abi,
  discoverAmmoraPools,
  verifyAmmoraV4CoreAtBlock,
  giwaSepoliaAutoRoute,
  giwaSepoliaAutoRouteCatalog,
  giwaSepoliaAutoRouteDeployment,
  giwaSepoliaAutoRouteDeploymentCatalog,
  giwaSepoliaAutoRoutePoolProfiles,
  resolveAmmoraFinalizedHead,
  type AmmoraDiscoveredPool,
  type AmmoraPreparedRoute,
  type AmmoraRouteQuote,
} from "@ammora-protocol/sdk";

// ---------------------------------------------------------------------------
// Chain and clients
// ---------------------------------------------------------------------------

const RPC_URL = giwaSepoliaAutoRoute.rpcUrls[0]!;
const EXPLORER = giwaSepoliaAutoRoute.blockExplorerUrl;
const CHAIN_ID = giwaSepoliaAutoRoute.chainId; // 91342

const giwa = defineChain({
  id: CHAIN_ID,
  name: giwaSepoliaAutoRoute.chainName,
  nativeCurrency: giwaSepoliaAutoRoute.nativeCurrency,
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "GIWA Explorer", url: EXPLORER } },
  testnet: true,
});

/** Serialise public RPC calls so the free endpoint is not flooded (same idea as the official examples). */
const pacedHttp = (url: string, intervalMs = 150): Transport => {
  let tail: Promise<unknown> = Promise.resolve();
  let nextStart = 0;
  return (parameters) => {
    const base = http(url, { retryCount: 1 })(parameters);
    return custom(
      {
        request: (args) => {
          const result = tail.then(async () => {
            await new Promise((r) => setTimeout(r, Math.max(0, nextStart - Date.now())));
            try {
              return await base.request(args);
            } finally {
              nextStart = Date.now() + intervalMs;
            }
          });
          tail = result.catch(() => undefined);
          return result;
        },
      },
      { retryCount: 0 },
    )(parameters);
  };
};

const client = createPublicClient({ chain: giwa, transport: pacedHttp(RPC_URL) }) as PublicClient;

const v4Launch = giwaSepoliaAutoRouteDeployment.contracts.launch as {
  factory: Address;
  feePolicy?: Address;
  configRegistry: Address;
  graduationAdapter?: Address;
};
const curveCore = { launchFactory: v4Launch.factory, feePolicy: v4Launch.feePolicy as Address };
const fullCore = {
  configRegistry: v4Launch.configRegistry,
  launchFactory: v4Launch.factory,
  graduationAdapter: v4Launch.graduationAdapter as Address,
  feePolicy: v4Launch.feePolicy as Address,
};
const WETH = giwaSepoliaAutoRoute.wrappedNative as Address;
const wethAbi = [
  ...erc20Abi,
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
  { type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ name: "wad", type: "uint256" }], outputs: [] },
] as const;

/** A direct launch-curve trade, used when the aggregation router has no route for a new curve yet. */
type CurvePlan = {
  curve: Address;
  amountIn: bigint;
  expectedOut: bigint;
  minOut: bigint;
  baseForQuote: boolean;
  allowPartialFill: boolean;
  tokenIn: Address;
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

type Market = {
  pool: AmmoraDiscoveredPool;
  token: Address;
  name: string;
  symbol: string;
  decimals: number;
  created: bigint;
  reserve: bigint | null;
};

type HistoryItem = { hash: string; text: string; at: number };

const state = {
  markets: [] as Market[],
  selected: null as Market | null,
  side: "buy" as "buy" | "sell",
  account: null as Address | null,
  wallet: null as WalletClient | null,
  provider: null as EIP1193Provider | null,
  routes: null as AmmoraRouteClient | null,
  quote: null as AmmoraRouteQuote | null,
  curvePlan: null as CurvePlan | null,
  busy: false,
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = {
  connectBtn: $("connectBtn") as HTMLButtonElement,
  netBadge: $("netBadge"),
  windowSel: $("windowSel") as HTMLSelectElement,
  refreshBtn: $("refreshBtn") as HTMLButtonElement,
  search: $("search") as HTMLInputElement,
  marketStatus: $("marketStatus"),
  marketList: $("marketList"),
  buyTab: $("buyTab") as HTMLButtonElement,
  sellTab: $("sellTab") as HTMLButtonElement,
  tokenBox: $("tokenBox"),
  payLabel: $("payLabel"),
  amount: $("amount") as HTMLInputElement,
  maxBtn: $("maxBtn") as HTMLButtonElement,
  balanceLine: $("balanceLine"),
  slippage: $("slippage") as HTMLSelectElement,
  quoteBox: $("quoteBox"),
  quoteBtn: $("quoteBtn") as HTMLButtonElement,
  swapBtn: $("swapBtn") as HTMLButtonElement,
  steps: $("steps"),
  historyList: $("historyList"),
};

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const fmt = (v: bigint, d: number, max = 6) => {
  const s = formatUnits(v, d);
  const [i, f = ""] = s.split(".");
  const ff = f.slice(0, max).replace(/0+$/, "");
  return ff ? `${Number(i).toLocaleString("en-US")}.${ff}` : Number(i).toLocaleString("en-US");
};

const errorText = (e: unknown): string => {
  const any = e as { shortMessage?: string; message?: string; code?: string | number };
  if (any?.code === 4001) return "You rejected the request in your wallet.";
  const msg = any?.shortMessage || any?.message || String(e);
  return msg.length > 300 ? `${msg.slice(0, 300)}…` : msg;
};

// ---------------------------------------------------------------------------
// Markets: discover V4 launch curves from factory logs (no Data API needed)
// ---------------------------------------------------------------------------

const MKEY = "joyswap-markets-v2";
const bigintJson = (_k: string, v: unknown) => (typeof v === "bigint" ? { $big: v.toString() } : v);
const bigintRevive = (_k: string, v: unknown) =>
  v && typeof v === "object" && "$big" in (v as object) ? BigInt((v as { $big: string }).$big) : v;

function loadCachedMarkets(): boolean {
  try {
    const raw = localStorage.getItem(MKEY);
    if (!raw) return false;
    const saved = JSON.parse(raw, bigintRevive) as { at: number; windowSel: string; markets: Market[] };
    if (!saved.markets?.length || saved.windowSel !== el.windowSel.value) return false;
    state.markets = saved.markets;
    renderMarkets();
    return true;
  } catch {
    return false;
  }
}

let loadingTimer: number | undefined;
let loadingStarted = 0;
let loadingText = "";
let loadingPct = 0;
function paintLoading() {
  const sec = Math.round((Date.now() - loadingStarted) / 1000);
  el.marketStatus.innerHTML = `<span class="spinner"></span> ${esc(loadingText)} <b>${sec}s</b>
    <div class="bar big"><i style="width:${loadingPct.toFixed(0)}%"></i></div>
    <small>${loadingPct.toFixed(0)}% · Reading the blockchain directly, usually 20–60 seconds. Please don't refresh the page, it will start over.</small>`;
}
function setLoading(on: boolean, text = "", pct?: number) {
  if (!on) {
    window.clearInterval(loadingTimer);
    loadingTimer = undefined;
    return;
  }
  loadingText = text;
  if (pct !== undefined) loadingPct = pct;
  if (loadingTimer === undefined) {
    loadingStarted = Date.now();
    loadingTimer = window.setInterval(paintLoading, 1000);
  }
  paintLoading();
}

async function loadMarkets() {
  el.refreshBtn.disabled = true;
  const hadCache = loadCachedMarkets();
  if (!hadCache) el.marketList.innerHTML = "";
  loadingPct = 0;
  setLoading(true, hadCache ? "Showing saved list, checking for new launches…" : "Reading the Ammora factory on GIWA Sepolia…", 0);
  try {
    const head = await client.getBlockNumber();
    const back = BigInt(el.windowSel.value);
    const toBlock = head - 12n;
    const fromBlock = toBlock > back ? toBlock - back : 0n;
    const deployment = {
      ...giwaSepoliaAutoRoute,
      factories: giwaSepoliaAutoRoute.factories.filter((f) => f.kind === "dbc"),
    };
    // Scan in slices so the page can show real progress (scan = first 70% of the bar).
    const slices = 6n;
    const span = toBlock - fromBlock + 1n;
    const size = span / slices + 1n;
    const pools: AmmoraDiscoveredPool[] = [];
    for (let i = 0n; i < slices; i++) {
      const a = fromBlock + i * size;
      if (a > toBlock) break;
      const b = a + size - 1n > toBlock ? toBlock : a + size - 1n;
      setLoading(true, `Scanning blocks ${a.toLocaleString()}–${b.toLocaleString()}…`, Number((i * 70n) / slices));
      const part = await discoverAmmoraPools({
        clients: [client],
        deployment,
        fromBlock: a,
        toBlock: b,
        initialWindow: 10_000n,
        maximumWindow: 10_000n,
        minimumWindow: 500n,
      });
      pools.push(...part);
    }
    const newest = [...pools].sort((a, b) => Number(b.creationBlock - a.creationBlock)).slice(0, 40);
    const markets: Market[] = [];
    let done = 0;
    for (const pool of newest) {
      done++;
      setLoading(true, `Found ${pools.length} launch curve(s). Reading token ${done}/${newest.length}…`, 70 + (30 * done) / Math.max(1, newest.length));
      const token = pool.baseToken;
      try {
        const [name, symbol, decimals, reserve] = await Promise.all([
          client.readContract({ address: token, abi: erc20Abi, functionName: "name" }),
          client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
          client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
          client
            .readContract({ address: pool.pool, abi: ammoraLaunchPoolV4Abi, functionName: "quoteReserve" })
            .then((v) => v as bigint)
            .catch(() => null),
        ]);
        markets.push({ pool, token, name, symbol, decimals, created: pool.creationBlock, reserve });
      } catch {
        /* skip tokens that do not answer ERC-20 reads */
      }
      if (!hadCache) {
        state.markets = markets;
        renderMarkets();
      }
    }
    setLoading(false);
    markets.sort((a, b) => Number((b.reserve ?? 0n) > 0n) - Number((a.reserve ?? 0n) > 0n) || Number(b.created - a.created));
    state.markets = markets;
    renderMarkets();
    try {
      localStorage.setItem(MKEY, JSON.stringify({ at: Date.now(), windowSel: el.windowSel.value, markets }, bigintJson));
    } catch {
      /* storage full or blocked: fine */
    }
    el.marketStatus.textContent = markets.length
      ? `${markets.length} market(s) from blocks ${fromBlock.toLocaleString()}–${toBlock.toLocaleString()}`
      : "No new launches in this window. Try a longer window.";
  } catch (e) {
    setLoading(false);
    el.marketStatus.textContent = `Could not read markets: ${errorText(e)}. Press Refresh to try again.`;
  } finally {
    el.refreshBtn.disabled = false;
  }
}

function renderMarkets() {
  const q = el.search.value.trim().toLowerCase();
  const items = state.markets.filter(
    (m) =>
      !q ||
      m.name.toLowerCase().includes(q) ||
      m.symbol.toLowerCase().includes(q) ||
      m.token.toLowerCase().includes(q),
  );
  el.marketList.innerHTML = items
    .map(
      (m) => `
      <li>
        <button class="market ${state.selected?.token === m.token ? "sel" : ""}" data-token="${m.token}">
          <span class="avatar">${esc(m.symbol.slice(0, 2).toUpperCase())}</span>
          <span class="meta">
            <strong>${esc(m.symbol)}</strong>
            <small>${esc(m.name)}</small>
          </span>
          <span class="addr">${short(m.token)}<br/>${
            m.reserve === null || m.reserve === undefined
              ? `<small>block ${m.created.toLocaleString()}</small>`
              : m.reserve > 0n
                ? `<small class="live">● ${fmt(m.reserve, 18, 5)} WETH traded in</small>`
                : `<small class="cold">no trades yet</small>`
          }</span>
        </button>
      </li>`,
    )
    .join("");
}

el.marketList.addEventListener("click", (ev) => {
  const btn = (ev.target as HTMLElement).closest("button[data-token]") as HTMLButtonElement | null;
  if (!btn) return;
  const m = state.markets.find((x) => x.token === btn.dataset.token);
  if (m) selectMarket(m);
});
el.search.addEventListener("input", renderMarkets);
el.refreshBtn.addEventListener("click", loadMarkets);
el.windowSel.addEventListener("change", loadMarkets);

async function selectMarket(m: Market) {
  state.selected = m;
  state.routes = null;
  resetQuote();
  renderMarkets();
  el.tokenBox.classList.remove("empty");
  el.tokenBox.innerHTML = `
    <div class="tb-head">
      <strong>${esc(m.symbol)}</strong> <span class="muted">${esc(m.name)}</span>
    </div>
    <div class="tb-links">
      <a href="${EXPLORER}/token/${m.token}" target="_blank" rel="noopener">Token ${short(m.token)}</a> ·
      <a href="${EXPLORER}/address/${m.pool.pool}" target="_blank" rel="noopener">Curve ${short(m.pool.pool)}</a>
    </div>
    <div id="curveInfo" class="muted"><span class="spinner"></span> Loading token info from the curve, please wait…</div>`;
  updateLabels();
  refreshBalance();
  try {
    const curve = new AmmoraV4LaunchCurveClient(client, m.pool.pool, curveCore);
    const head = await client.getBlockNumber();
    const p = await curve.getMigrationProgressAtBlock(head);
    const pct = (p.progressBps / 100).toFixed(2);
    const label = p.migrated ? "Graduated" : p.ready ? "Ready to graduate" : "Bonding curve";
    const info = document.getElementById("curveInfo");
    if (info && state.selected === m)
      info.innerHTML = `${label} · progress <b>${pct}%</b>
        <div class="bar"><i style="width:${Math.min(100, p.progressBps / 100)}%"></i></div>`;
  } catch (e) {
    const info = document.getElementById("curveInfo");
    if (info && state.selected === m) info.textContent = `Curve status unavailable (${errorText(e)})`;
  }
}

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

const getProvider = (): EIP1193Provider | null =>
  ((window as unknown as { ethereum?: EIP1193Provider }).ethereum ?? null);

async function ensureGiwa(provider: EIP1193Provider) {
  const hex = `0x${CHAIN_ID.toString(16)}` as `0x${string}`;
  const current = (await provider.request({ method: "eth_chainId" })) as string;
  if (current?.toLowerCase() === hex.toLowerCase()) return;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: hex,
          chainName: "GIWA Sepolia",
          nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
          rpcUrls: [RPC_URL],
          blockExplorerUrls: [EXPLORER],
        },
      ],
    });
  }
}

async function connect() {
  const provider = getProvider();
  if (!provider) {
    alert("No browser wallet found. Install MetaMask (or open this page inside your wallet's browser).");
    return;
  }
  try {
    el.connectBtn.disabled = true;
    const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
    if (!accounts?.length) throw new Error("No account was shared");
    await ensureGiwa(provider);
    state.provider = provider;
    state.account = getAddress(accounts[0]!);
    state.wallet = createWalletClient({ account: state.account, chain: giwa, transport: custom(provider) });
    renderWallet();
    refreshBalance();
  } catch (e) {
    alert(errorText(e));
  } finally {
    el.connectBtn.disabled = false;
  }
}

async function renderWallet() {
  if (!state.account || !state.provider) {
    el.netBadge.textContent = "Not connected";
    el.netBadge.className = "badge muted";
    el.connectBtn.textContent = "Connect wallet";
    return;
  }
  const chain = (await state.provider.request({ method: "eth_chainId" })) as string;
  const ok = Number(chain) === CHAIN_ID;
  el.netBadge.textContent = ok ? "GIWA Sepolia" : "Wrong network";
  el.netBadge.className = `badge ${ok ? "ok" : "warn"}`;
  el.connectBtn.textContent = short(state.account);
}

el.connectBtn.addEventListener("click", () => {
  if (state.account && state.provider) {
    ensureGiwa(state.provider).then(renderWallet).catch((e) => alert(errorText(e)));
  } else connect();
});

const injected = getProvider() as (EIP1193Provider & { on?: (e: string, f: (...a: unknown[]) => void) => void }) | null;
injected?.on?.("accountsChanged", (accs: unknown) => {
  const list = accs as string[];
  if (!list?.length) {
    state.account = null;
    state.wallet = null;
  } else if (state.provider) {
    state.account = getAddress(list[0]!);
    state.wallet = createWalletClient({ account: state.account, chain: giwa, transport: custom(state.provider) });
  }
  resetQuote();
  renderWallet();
  refreshBalance();
});
injected?.on?.("chainChanged", () => {
  resetQuote();
  renderWallet();
});

async function refreshBalance() {
  if (!state.account) {
    el.balanceLine.textContent = "Balance: connect wallet";
    return;
  }
  try {
    if (state.side === "buy") {
      const b = await client.getBalance({ address: state.account });
      el.balanceLine.textContent = `Balance: ${fmt(b, 18)} ETH`;
      el.balanceLine.dataset.raw = formatUnits(b, 18);
    } else if (state.selected) {
      const b = await client.readContract({
        address: state.selected.token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [state.account],
      });
      el.balanceLine.textContent = `Balance: ${fmt(b, state.selected.decimals)} ${state.selected.symbol}`;
      el.balanceLine.dataset.raw = formatUnits(b, state.selected.decimals);
    } else {
      el.balanceLine.textContent = "Balance: pick a token";
    }
  } catch {
    el.balanceLine.textContent = "Balance: unavailable";
  }
}

el.maxBtn.addEventListener("click", () => {
  const raw = el.balanceLine.dataset.raw;
  if (!raw) return;
  // Keep a little ETH for gas when buying.
  const v = state.side === "buy" ? Math.max(0, Number(raw) - 0.0005) : Number(raw);
  el.amount.value = state.side === "buy" ? v.toFixed(6) : raw;
  resetQuote();
});

// ---------------------------------------------------------------------------
// Swap: quote and execute through Ammora's aggregation router
// ---------------------------------------------------------------------------

function updateLabels() {
  const sym = state.selected?.symbol ?? "token";
  el.payLabel.textContent = state.side === "buy" ? "You pay (ETH)" : `You pay (${sym})`;
  el.buyTab.classList.toggle("active", state.side === "buy");
  el.sellTab.classList.toggle("active", state.side === "sell");
}

function setSide(side: "buy" | "sell") {
  state.side = side;
  el.amount.value = "";
  resetQuote();
  updateLabels();
  refreshBalance();
}
el.buyTab.addEventListener("click", () => setSide("buy"));
el.sellTab.addEventListener("click", () => setSide("sell"));
el.amount.addEventListener("input", resetQuote);
el.slippage.addEventListener("change", resetQuote);

function resetQuote() {
  state.quote = null;
  state.curvePlan = null;
  el.quoteBox.classList.add("hidden");
  el.quoteBox.innerHTML = "";
  el.swapBtn.disabled = true;
}

function step(text: string, kind: "run" | "ok" | "err" = "run") {
  const li = document.createElement("li");
  li.className = kind;
  li.innerHTML = text;
  el.steps.appendChild(li);
}

async function routeClient(m: Market): Promise<AmmoraRouteClient> {
  if (state.routes) return state.routes;
  const verificationBlock = await resolveAmmoraFinalizedHead([client], giwaSepoliaAutoRoute.finality);
  state.routes = await AmmoraRouteClient.create({
    client,
    routeCatalog: giwaSepoliaAutoRouteCatalog,
    deploymentCatalog: giwaSepoliaAutoRouteDeploymentCatalog,
    factoryProfiles: giwaSepoliaAutoRoutePoolProfiles,
    aggregationPools: [m.pool] as never,
    verificationBlock,
  });
  return state.routes;
}

function pair(m: Market) {
  return state.side === "buy"
    ? { tokenIn: AMMORA_NATIVE_TOKEN as Address, tokenOut: m.token, inDec: 18, outDec: m.decimals, inSym: "ETH", outSym: m.symbol }
    : { tokenIn: m.token, tokenOut: AMMORA_NATIVE_TOKEN as Address, inDec: m.decimals, outDec: 18, inSym: m.symbol, outSym: "ETH" };
}

async function getQuote() {
  const m = state.selected;
  if (!m) return alert("Pick a token from Markets first.");
  const text = el.amount.value.trim();
  const p = pair(m);
  let amountIn: bigint;
  try {
    amountIn = parseUnits(text, p.inDec);
  } catch {
    return alert("Enter a valid amount.");
  }
  if (amountIn <= 0n) return alert("Enter an amount above zero.");
  el.quoteBtn.disabled = true;
  el.quoteBtn.textContent = "Getting quote…";
  el.steps.innerHTML = "";
  resetQuote();
  step(`<span class="spinner"></span> Getting the best price, this takes 5–20 seconds…`);
  try {
    const routes = await routeClient(m);
    const quote = await routes.quoteExactIn({
      tokenIn: p.tokenIn,
      tokenOut: p.tokenOut,
      amountIn,
      slippageBps: Number(el.slippage.value),
      recipient: state.account ?? undefined,
    });
    state.quote = quote;
    const impact = quote.priceImpactBps === null ? "n/a" : `${(Number(quote.priceImpactBps) / 100).toFixed(2)}%`;
    el.quoteBox.innerHTML = `
      <div><span>You pay</span><b>${fmt(quote.amountIn, p.inDec)} ${esc(p.inSym)}</b></div>
      <div><span>You get (expected)</span><b>${fmt(quote.expectedAmountOut, p.outDec)} ${esc(p.outSym)}</b></div>
      <div><span>Minimum after slippage</span><b>${fmt(quote.minimumAmountOut, p.outDec)} ${esc(p.outSym)}</b></div>
      <div><span>Price impact</span><b>${impact}</b></div>
      <div><span>Route</span><b>${quote.hops.length} hop(s) via ${short(quote.executionTarget)}</b></div>`;
    el.quoteBox.classList.remove("hidden");
    el.steps.lastElementChild!.className = "ok";
    el.steps.lastElementChild!.textContent = "Quote ready. Review it, then press Swap.";
    el.swapBtn.disabled = !state.account;
    if (!state.account) step("Connect your wallet to swap.", "err");
  } catch (routeError) {
    state.routes = null;
    el.steps.lastElementChild!.className = "run";
    el.steps.lastElementChild!.innerHTML = `<span class="spinner"></span> Router has no route yet, asking the launch curve directly…`;
    try {
      const plan = await curveQuote(m, amountIn);
      state.curvePlan = plan;
      const outDec = state.side === "buy" ? m.decimals : 18;
      const outSym = state.side === "buy" ? m.symbol : "ETH";
      const inSym = state.side === "buy" ? "ETH" : m.symbol;
      el.quoteBox.innerHTML = `
        <div><span>You pay</span><b>${fmt(plan.amountIn, p.inDec)} ${esc(inSym)}</b></div>
        <div><span>You get (expected)</span><b>${fmt(plan.expectedOut, outDec)} ${esc(outSym)}</b></div>
        <div><span>Minimum after slippage</span><b>${fmt(plan.minOut, outDec)} ${esc(outSym)}</b></div>
        <div><span>Route</span><b>Direct launch curve ${short(plan.curve)}</b></div>
        <div><span>Steps</span><b>${state.side === "buy" ? "wrap ETH → approve WETH → swap" : "approve → swap → unwrap WETH"}</b></div>`;
      el.quoteBox.classList.remove("hidden");
      el.steps.lastElementChild!.className = "ok";
      el.steps.lastElementChild!.textContent = "Quote ready (direct curve). Review it, then press Swap.";
      el.swapBtn.disabled = !state.account;
      if (!state.account) step("Connect your wallet to swap.", "err");
    } catch (e) {
      el.steps.lastElementChild!.className = "err";
      el.steps.lastElementChild!.textContent = `No quote: ${errorText(e)} (router: ${errorText(routeError)})`;
    }
  } finally {
    el.quoteBtn.disabled = false;
    el.quoteBtn.textContent = "Get quote";
  }
}

async function curveQuote(m: Market, amountIn: bigint): Promise<CurvePlan> {
  const curve = m.pool.pool;
  const blockNumber = await resolveAmmoraFinalizedHead([client], giwaSepoliaAutoRoute.finality);
  await verifyAmmoraV4CoreAtBlock(client, fullCore, blockNumber);
  const factoryToken = await client.readContract({
    address: fullCore.launchFactory,
    abi: ammoraLaunchFactoryV4Abi,
    functionName: "tokenForCurve",
    args: [curve],
    blockNumber,
  });
  if ((factoryToken as string).toLowerCase() !== m.token.toLowerCase()) throw new Error("curve is not bound to this token");
  const sdk = new AmmoraV4LaunchCurveClient(client, curve, curveCore);
  const baseForQuote = state.side === "sell";
  const { state: cs, quote, fill, wouldLeaveTerminalDust } = await sdk.inspectExactInputAtBlock(amountIn, baseForQuote, blockNumber);
  if (cs.status !== 1) throw new Error("this curve is not active (it may have graduated)");
  if (cs.quoteToken.toLowerCase() !== WETH.toLowerCase()) throw new Error("this curve does not trade against WETH");
  if (fill.kind === "terminal-dust" || wouldLeaveTerminalDust) throw new Error("amount would leave the curve unable to graduate, try a smaller amount");
  if (fill.kind !== "full" && fill.kind !== "graduation-boundary") throw new Error(`the curve can only fill part of this amount (${fill.kind}), try a smaller amount`);
  if (quote.amountOut <= 0n) throw new Error("amount too small, the curve returns nothing");
  const slip = BigInt(Number(el.slippage.value));
  const min = (quote.amountOut * (10_000n - slip)) / 10_000n;
  return {
    curve,
    amountIn,
    expectedOut: quote.amountOut,
    minOut: min === 0n ? 1n : min,
    baseForQuote,
    allowPartialFill: fill.allowPartialFill,
    tokenIn: baseForQuote ? m.token : WETH,
  };
}

async function sendAndWait(label: string, tx: { to: Address; data?: `0x${string}`; value?: bigint }) {
  step(`<span class="spinner"></span> ${label}: confirm in your wallet…`);
  const hash = await state.wallet!.sendTransaction({ account: state.account!, chain: giwa, ...tx });
  el.steps.lastElementChild!.innerHTML = `<span class="spinner"></span> ${label}: sent, waiting for the block… <a href="${EXPLORER}/tx/${hash}" target="_blank" rel="noopener">view tx</a>`;
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} reverted`);
  el.steps.lastElementChild!.className = "ok";
  el.steps.lastElementChild!.innerHTML = `${label}: done ✓ <a href="${EXPLORER}/tx/${hash}" target="_blank" rel="noopener">view tx</a>`;
  return { hash, receipt };
}

async function doCurveSwap(m: Market, plan: CurvePlan) {
  const account = state.account!;
  const p = pair(m);
  if (!plan.baseForQuote) {
    const wethBal = await client.readContract({ address: WETH, abi: erc20Abi, functionName: "balanceOf", args: [account] });
    if (wethBal < plan.amountIn) {
      await sendAndWait("Wrap ETH to WETH", {
        to: WETH,
        data: encodeFunctionData({ abi: wethAbi, functionName: "deposit" }),
        value: plan.amountIn - wethBal,
      });
    }
  }
  const allowance = await client.readContract({ address: plan.tokenIn, abi: erc20Abi, functionName: "allowance", args: [account, plan.curve] });
  if (allowance < plan.amountIn) {
    await sendAndWait(`Approve ${p.inSym === "ETH" ? "WETH" : p.inSym}`, {
      to: plan.tokenIn,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [plan.curve, plan.amountIn] }),
    });
  }
  const outToken = plan.baseForQuote ? WETH : m.token;
  const before = await client.readContract({ address: outToken, abi: erc20Abi, functionName: "balanceOf", args: [account] });
  const latest = await client.getBlock({ blockTag: "latest" });
  const data = encodeFunctionData({
    abi: ammoraLaunchPoolV4Abi,
    functionName: "swapExactInput",
    args: [plan.amountIn, plan.minOut, plan.baseForQuote, plan.allowPartialFill, account, latest.timestamp + 20n * 60n],
  });
  step(`<span class="spinner"></span> Simulating swap…`);
  // Public RPC nodes can lag a few seconds behind a just-confirmed approval, so retry before giving up.
  let lastError: unknown;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await client.simulateContract({
        account,
        address: plan.curve,
        abi: ammoraLaunchPoolV4Abi,
        functionName: "swapExactInput",
        args: [plan.amountIn, plan.minOut, plan.baseForQuote, plan.allowPartialFill, account, latest.timestamp + 20n * 60n],
      });
      lastError = undefined;
      break;
    } catch (e) {
      lastError = e;
      const name = (e as { cause?: { data?: { errorName?: string } } })?.cause?.data?.errorName;
      if (name) break; // a real contract error, retrying will not help
      el.steps.lastElementChild!.innerHTML = `<span class="spinner"></span> Waiting for the network to see your approval (try ${attempt}/6)…`;
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
  if (lastError) {
    const name = (lastError as { cause?: { data?: { errorName?: string } } })?.cause?.data?.errorName;
    throw new Error(`simulation failed, nothing was sent: ${name ?? errorText(lastError)}. Your approval is saved, press Get quote and Swap again in a minute.`);
  }
  el.steps.lastElementChild!.className = "ok";
  el.steps.lastElementChild!.textContent = "Simulation OK.";
  const { hash, receipt } = await sendAndWait("Swap", { to: plan.curve, data });
  addHistory({ hash, text: `${state.side === "buy" ? "Bought" : "Sold"} ${fmt(plan.amountIn, p.inDec)} ${p.inSym} → ${p.outSym}`, at: Date.now() });
  // The swap is already confirmed here. Reading the new balance is best effort: a lagging RPC node must not
  // turn a successful swap into an error.
  let got = plan.expectedOut;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      if (head < receipt.blockNumber) throw new Error("node behind");
      const after = await client.readContract({ address: outToken, abi: erc20Abi, functionName: "balanceOf", args: [account] });
      if (after > before) {
        got = after - before;
        break;
      }
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (plan.baseForQuote && got > 0n) {
    try {
      await sendAndWait("Unwrap WETH to ETH", {
        to: WETH,
        data: encodeFunctionData({ abi: wethAbi, functionName: "withdraw", args: [got] }),
      });
    } catch (e) {
      step(`Swap is done, but unwrapping to ETH did not finish (${esc(errorText(e))}). You keep the WETH and can unwrap it later.`, "err");
    }
  }
  return { hash, got };
}

async function doSwap() {
  const m = state.selected;
  const quote = state.quote;
  const curvePlan = state.curvePlan;
  if (!m || (!quote && !curvePlan) || !state.account || !state.wallet || !state.provider || state.busy) return;
  state.busy = true;
  el.swapBtn.disabled = true;
  el.quoteBtn.disabled = true;
  const p = pair(m);
  try {
    await ensureGiwa(state.provider);
    if (!quote && curvePlan) {
      const { hash, got } = await doCurveSwap(m, curvePlan);
      const text = `${state.side === "buy" ? "Bought" : "Sold"} ${fmt(curvePlan.amountIn, p.inDec)} ${p.inSym} → ${fmt(got, p.outDec)} ${p.outSym}`;
      step(`✅ ${esc(text)} · <a href="${EXPLORER}/tx/${hash}" target="_blank" rel="noopener">explorer</a>`, "ok");
      addHistory({ hash, text, at: Date.now() });
      resetQuote();
      refreshBalance();
      return;
    }
    if (!quote) return;
    const routes = await routeClient(m);
    step("Preparing transaction…");
    const prepared: AmmoraPreparedRoute = await routes.prepareExactIn(quote, {
      payer: state.account,
      recipient: state.account,
    });
    const result = await routes.execute(prepared, {
      wallet: state.wallet,
      sendApprovals: true,
      exactApproval: true,
      simulate: true,
      onStatus: (s: { type: string; hash?: string }) => {
        const map: Record<string, string> = {
          "approval-requested": `Approve ${esc(p.inSym)} in your wallet…`,
          "approval-submitted": "Approval sent, waiting for confirmation…",
          "approval-confirmed": "Approval confirmed.",
          "quote-refreshed": "Quote refreshed with the latest price.",
          "swap-requested": "Confirm the swap in your wallet…",
          "swap-submitted": "Swap sent, waiting for confirmation…",
          "swap-confirmed": "Swap confirmed.",
        };
        const label = map[s.type] ?? s.type;
        const link = s.hash ? ` <a href="${EXPLORER}/tx/${s.hash}" target="_blank" rel="noopener">view tx</a>` : "";
        step(label + link, s.type.endsWith("confirmed") ? "ok" : "run");
      },
    });
    const got = result.amountReceived ?? quote.expectedAmountOut;
    const text = `${state.side === "buy" ? "Bought" : "Sold"} ${fmt(quote.amountIn, p.inDec)} ${p.inSym} → ${fmt(got, p.outDec)} ${p.outSym}`;
    step(`✅ ${esc(text)} · <a href="${EXPLORER}/tx/${result.hash}" target="_blank" rel="noopener">explorer</a>`, "ok");
    addHistory({ hash: result.hash, text, at: Date.now() });
    resetQuote();
    refreshBalance();
  } catch (e) {
    step(`Swap stopped: ${esc(errorText(e))}`, "err");
  } finally {
    state.busy = false;
    el.quoteBtn.disabled = false;
  }
}

el.quoteBtn.addEventListener("click", getQuote);
el.swapBtn.addEventListener("click", doSwap);

// ---------------------------------------------------------------------------
// Local history
// ---------------------------------------------------------------------------

const HKEY = "joyswap-history-v1";
const readHistory = (): HistoryItem[] => {
  try {
    return JSON.parse(localStorage.getItem(HKEY) || "[]");
  } catch {
    return [];
  }
};
function addHistory(item: HistoryItem) {
  const list = [item, ...readHistory().filter((h) => h.hash !== item.hash)].slice(0, 30);
  localStorage.setItem(HKEY, JSON.stringify(list));
  renderHistory();
}
function renderHistory() {
  const list = readHistory();
  el.historyList.innerHTML = list.length
    ? list
        .map(
          (h) =>
            `<li><a href="${EXPLORER}/tx/${h.hash}" target="_blank" rel="noopener">${esc(h.text)}</a><br/><small class="muted">${new Date(h.at).toLocaleString()}</small></li>`,
        )
        .join("")
    : `<li class="muted">No swaps yet.</li>`;
}

// ---------------------------------------------------------------------------
renderHistory();
updateLabels();
loadMarkets();
