import "./style.css";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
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
  discoverAmmoraPools,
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
};
const curveCore = { launchFactory: v4Launch.factory, feePolicy: v4Launch.feePolicy as Address };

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

async function loadMarkets() {
  el.refreshBtn.disabled = true;
  el.marketList.innerHTML = "";
  el.marketStatus.textContent = "Reading the Ammora factory on GIWA Sepolia… (can take ~20–60 s)";
  try {
    const head = await client.getBlockNumber();
    const back = BigInt(el.windowSel.value);
    const toBlock = head - 12n;
    const fromBlock = toBlock > back ? toBlock - back : 0n;
    const deployment = {
      ...giwaSepoliaAutoRoute,
      factories: giwaSepoliaAutoRoute.factories.filter((f) => f.kind === "dbc"),
    };
    const pools = await discoverAmmoraPools({
      clients: [client],
      deployment,
      fromBlock,
      toBlock,
      initialWindow: 10_000n,
      maximumWindow: 10_000n,
      minimumWindow: 500n,
    });
    const newest = [...pools].sort((a, b) => Number(b.creationBlock - a.creationBlock)).slice(0, 40);
    el.marketStatus.textContent = `Found ${pools.length} launch curve(s). Reading token names…`;
    const markets: Market[] = [];
    for (const pool of newest) {
      const token = pool.baseToken;
      try {
        const [name, symbol, decimals] = await Promise.all([
          client.readContract({ address: token, abi: erc20Abi, functionName: "name" }),
          client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
          client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
        ]);
        markets.push({ pool, token, name, symbol, decimals, created: pool.creationBlock });
      } catch {
        /* skip tokens that do not answer ERC-20 reads */
      }
      state.markets = markets;
      renderMarkets();
    }
    el.marketStatus.textContent = markets.length
      ? `${markets.length} market(s) from blocks ${fromBlock.toLocaleString()}–${toBlock.toLocaleString()}`
      : "No new launches in this window. Try a longer window.";
  } catch (e) {
    el.marketStatus.textContent = `Could not read markets: ${errorText(e)}`;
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
          <span class="addr">${short(m.token)}<br/><small>block ${m.created.toLocaleString()}</small></span>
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
    <div id="curveInfo" class="muted">Reading curve…</div>`;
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
  el.steps.innerHTML = "";
  resetQuote();
  step("Reading live curve and route…");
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
  } catch (e) {
    el.steps.lastElementChild!.className = "err";
    el.steps.lastElementChild!.textContent = `No quote: ${errorText(e)}`;
    state.routes = null;
  } finally {
    el.quoteBtn.disabled = false;
  }
}

async function doSwap() {
  const m = state.selected;
  const quote = state.quote;
  if (!m || !quote || !state.account || !state.wallet || !state.provider || state.busy) return;
  state.busy = true;
  el.swapBtn.disabled = true;
  el.quoteBtn.disabled = true;
  const p = pair(m);
  try {
    await ensureGiwa(state.provider);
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
  const list = [item, ...readHistory()].slice(0, 30);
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
