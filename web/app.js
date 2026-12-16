import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

// ------------------------------------------------------------------ setup
const cfg = window.SOCLISTEN_CONFIG ?? {};
// supabaseAnonKey is the pre-2027 name; legacy anon JWTs stop working when Supabase retires them.
const publicKey = cfg.supabasePublishableKey ?? cfg.supabaseAnonKey ?? "";

function configError(msg) {
  document.body.innerHTML = `<div class="auth-wrap"><div class="auth-card"><h3>Configuration needed</h3>
    <p class="muted">${msg}</p></div></div>`;
  throw new Error(msg.replace(/<[^>]+>/g, ""));
}
if (!cfg.supabaseUrl || cfg.supabaseUrl.includes("<") || !publicKey || publicKey.includes("<")) {
  configError("Copy <code>web/config.example.js</code> to <code>web/config.js</code> and fill in your Supabase project URL and publishable key.");
}
// A secret key in the browser would bypass row-level security for anyone who opens the page.
function jwtRole(key) {
  try {
    const payload = key.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="))).role;
  } catch {
    return null;
  }
}
if (publicKey.startsWith("sb_secret_") || jwtRole(publicKey) === "service_role") {
  configError("<code>web/config.js</code> contains a <b>secret</b> key. Replace it with the <b>publishable</b> key (<code>sb_publishable_…</code>) and rotate the exposed secret key in the Supabase dashboard.");
}
if (!publicKey.startsWith("sb_publishable_")) {
  console.warn("Using a legacy anon key. Switch web/config.js to a publishable key (sb_publishable_…) before legacy keys are retired.");
}
// The signed-in user's access token, kept current from auth events (see onAuthStateChange at the bottom).
let currentToken = null;

/**
 * Safety net for supabase-js: right after sign-in, many parallel requests can race the auth lock and a few
 * go out with only the publishable key, so Postgres sees them as the anonymous role and refuses them
 * ("permission denied … GRANT … TO anon"). If we hold a user token and a database/function request lacks
 * one, attach it. Auth endpoints are left alone.
 */
async function authFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input.url;
  if (currentToken && url.startsWith(cfg.supabaseUrl) && !url.includes("/auth/v1/")) {
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    const sent = (headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (jwtRole(sent) !== "authenticated") {
      console.warn("[Forecaster] Request was missing the sign-in token; attaching it:", url.split("?")[0]);
      headers.set("Authorization", `Bearer ${currentToken}`);
      init = { ...init, headers };
    }
  }
  return fetch(input, init);
}

const sb = createClient(cfg.supabaseUrl, publicKey, { global: { fetch: authFetch } });

// Shown until the collect function answers with the live catalogue (which also says what's configured).
const FALLBACK_SOURCES = [
  ["google_news", "Google News", "news", "news.google.com", "https://news.google.com/rss/search"],
  ["bing_news", "Bing News", "news", "bing.com/news", "https://www.bing.com/news/search?format=rss"],
  ["gdelt", "GDELT (global news)", "news", "gdeltproject.org (worldwide online news)", "https://api.gdeltproject.org/api/v2/doc/doc"],
  ["newsapi", "NewsAPI", "news", "newsapi.org (80,000+ news sources)", "https://newsapi.org/v2/everything"],
  ["reddit", "Reddit", "social", "reddit.com", "https://oauth.reddit.com/search"],
  ["hackernews", "Hacker News", "social", "news.ycombinator.com", "https://hn.algolia.com/api/v1/search_by_date"],
  ["mastodon", "Mastodon", "social", "mastodon.social", "https://mastodon.social/api/v1/timelines/tag/{tag}"],
  ["bluesky", "Bluesky", "social", "bsky.app", "https://bsky.social/xrpc/app.bsky.feed.searchPosts"],
  ["youtube", "YouTube", "social", "youtube.com", "https://www.googleapis.com/youtube/v3/search"],
  ["x", "X (Twitter)", "social", "x.com", "https://api.twitter.com/2/tweets/search/recent"],
  ["web", "Websites & RSS feeds", "web", "Your own list (Sources tab)", "Each feed or page URL you add"],
].map(([key, label, category, site, endpoint]) => ({ key, label, category, site, endpoint, description: "", configured: true, missing: [] }));

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = new Intl.NumberFormat();

class AppError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

const FRIENDLY = {
  "23505": "That already exists.",
  "42501": "You don't have permission to do that.",
  "23514": "That value isn't allowed.",
  PGRST301: "Your session has expired. Sign in again.",
};

function must({ data, error, count, status }) {
  if (error) {
    // 401 + 42501 means the request reached Postgres as the anonymous role: a sign-in problem, not a permissions one.
    const msg = status === 401 && error.code === "42501"
      ? "The request reached the database without your sign-in. Reload the page; if it keeps happening, sign out and sign in again."
      : FRIENDLY[error.code] ?? error.message ?? "Database request failed";
    throw new AppError(msg, { code: error.code, message: error.message, details: error.details, hint: error.hint, status });
  }
  return count !== undefined && count !== null ? { data, count } : data;
}

async function invoke(body) {
  // Always send the user's token explicitly. getSession() also refreshes it if it is about to expire.
  const { data: auth } = await sb.auth.getSession();
  const token = auth.session?.access_token ?? currentToken;
  if (!token) throw new AppError("You're signed out. Sign in again to continue.", { function: "collect", action: body.action, status: 401 });
  const { data, error } = await sb.functions.invoke("collect", { body, headers: { Authorization: `Bearer ${token}` } });
  if (!error) return data;
  if (error.name === "FunctionsFetchError") {
    throw new AppError("Couldn't reach the collect Edge Function. Check that it is deployed (npm run functions:deploy) and that you are online.",
      { function: "collect", action: body.action, error: error.message, cause: String(error.context?.message ?? error.context ?? "") });
  }
  if (error.name === "FunctionsRelayError") {
    throw new AppError("Supabase couldn't start the collect Edge Function. See Supabase Dashboard > Edge Functions > collect > Logs.",
      { function: "collect", action: body.action, error: error.message });
  }
  // FunctionsHttpError: the function answered with an error status and a JSON {error} body.
  const res = error.context;
  let payload = {};
  try { payload = await res.clone().json(); } catch { try { payload = { body: await res.text() }; } catch {} }
  const hint = res?.status === 404 && !payload.error ? "The collect function isn't deployed yet: run npm run functions:deploy."
    : res?.status === 401 ? "Your session has expired. Sign in again."
    : payload.error ?? error.message;
  throw new AppError(hint, { function: "collect", action: body.action, status: res?.status, response: payload });
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 4000);
}
function showError(err, context = "") {
  const message = err?.message ?? String(err);
  const details = { ...(context ? { while: context } : {}), ...(err?.details ?? {}), ...(err?.stack ? { stack: err.stack } : {}) };
  console.error(`[Forecaster] ${context || "Error"}:`, message, details);
  $("#error-title").textContent = context ? `Couldn't ${context}` : "Something went wrong";
  $("#error-text").textContent = message;
  const hasDetails = Object.keys(details).length > (context ? 1 : 0);
  $("#error-more").hidden = !hasDetails;
  $("#error-details").textContent = JSON.stringify(details, null, 2);
  $("#error-banner").hidden = false;
}
function clearError() { $("#error-banner").hidden = true; }
$("#error-close").addEventListener("click", clearError);

// Wrap UI handlers so every failure is shown, with what the user was trying to do.
// ------------------------------------------------------------------ busy feedback
// Every action goes through guard(), which shows a top progress bar while it runs and a spinner on the
// button (or switch) that started it, and ignores repeat clicks on that control until it finishes.
// Background refreshes (contexts starting with "refresh") stay quiet.
let busyCount = 0;
let busyTimer;
function setBusy(delta) {
  busyCount = Math.max(0, busyCount + delta);
  const on = busyCount > 0;
  clearTimeout(busyTimer);
  if (on) busyTimer = setTimeout(() => $("#busy-bar").classList.add("on"), 120); // no flicker for instant actions
  else $("#busy-bar").classList.remove("on");
  document.documentElement.classList.toggle("busy", on);
  document.body.setAttribute("aria-busy", String(on));
}
function triggerOf(e) {
  if (!(e instanceof Event)) return null;
  if (e.type === "submit") return e.submitter ?? e.target.querySelector("button:not([type=button])");
  return e.target instanceof Element ? e.target.closest("button, input[type=checkbox]") : null;
}
/** The request had no valid sign-in: no token, an expired one, or the anonymous role. */
const isAuthError = (err) => {
  const d = err?.details ?? {};
  return d.status === 401 || d.code === "PGRST301" || d.code === "PGRST303" || /JWT expired/i.test(d.message ?? "");
};

// ------------------------------------------------------------------ expired sessions
// When the sign-in has expired and can't be renewed, sign out and say so on the sign-in screen.
const EXPIRED_KEY = "forecaster.expired";
let signingOut = false; // true while the person signs out themselves (no "expired" message then)

async function sessionExpired(context) {
  if (signingOut) return;
  signingOut = true;
  console.warn(`[Forecaster] Session expired${context ? ` (while trying to ${context})` : ""}: signing out`);
  sessionStorage.setItem(EXPIRED_KEY, "1");
  await sb.auth.signOut({ scope: "local" }).catch(() => {}); // local: the server session is already gone
  location.reload();
}

/**
 * A request was refused for lack of a valid sign-in. Often the token just lapsed (the computer slept)
 * and can be renewed: renew and retry once. If there's no session to renew, or it's refused again, the
 * session has expired: sign out. The failed request changed nothing, so retrying it is safe.
 */
async function renewAndRetry(fn, args, context) {
  const { data } = await sb.auth.getSession(); // renews a token that has expired or is about to
  if (!data.session) return sessionExpired(context);
  currentToken = data.session.access_token;
  try {
    await fn(...args);
  } catch (err) {
    if (isAuthError(err)) return sessionExpired(context);
    if (context.startsWith("refresh")) console.warn(`[Forecaster] "${context}" failed`, err);
    else showError(err, context);
  }
}

const guard = (fn, context = "") => async (...args) => {
  const quiet = context.startsWith("refresh");
  if (quiet && (!currentToken || !state.user || signingOut)) return; // signed out: nothing to refresh
  const el = quiet ? null : triggerOf(args[0]);
  if (el?.classList.contains("is-busy")) return; // still working on the previous click
  if (!quiet) setBusy(1);
  el?.classList.add("is-busy");
  el?.setAttribute("aria-busy", "true");
  try {
    await fn(...args);
  } catch (err) {
    if (isAuthError(err)) await renewAndRetry(fn, args, context);
    else showError(err, context);
  } finally {
    if (!quiet) setBusy(-1);
    el?.classList.remove("is-busy");
    el?.removeAttribute("aria-busy");
  }
};

window.addEventListener("error", (e) => {
  if (e.message?.startsWith("ResizeObserver loop")) return; // harmless: the browser finishes the resize on the next frame
  showError(e.error ?? new Error(e.message), "run the dashboard");
});
window.addEventListener("unhandledrejection", (e) => showError(e.reason, "complete a background task"));

function timeAgo(iso) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

const tip = $("#tooltip");
function showTip(e, html) {
  tip.innerHTML = html;
  tip.hidden = false;
  tip.style.left = `${Math.min(e.clientX + 12, window.innerWidth - tip.offsetWidth - 8)}px`;
  tip.style.top = `${e.clientY - tip.offsetHeight - 10}px`;
}
const hideTip = () => (tip.hidden = true);

// ------------------------------------------------------------------ state
const state = {
  user: null, role: null, sources: FALLBACK_SOURCES, keywords: [], days: "7", offset: 0, pageSize: 50,
  stats: null, settings: null, runs: [], booted: false,
  /** Stories shown in the list, by id (for the correction dialog). */
  storyById: new Map(),
};
const isAdmin = () => state.role === "admin";
const STALE_RUN_MS = 15 * 60_000; // same as markStaleRuns() in the collect function
/** Still marked running long after any run could last: it died, and starting another run clears it. */
const isDeadRun = (r) => r?.status === "running" && Date.now() - new Date(r.started_at).getTime() > STALE_RUN_MS;
/** A–Z, ignoring case and accents, the same everywhere companies are listed. */
const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });

const sourceLabel = (key) => state.sources.find((s) => s.key === key)?.label ?? key;

function filters() {
  const f = {};
  if ($("#f-keyword").value) f.keyword_id = Number($("#f-keyword").value);
  if (currentList()) f.watchlist_id = currentList().id;
  if ($("#f-source").value) f.source = $("#f-source").value;
  if ($("#f-sentiment").value) f.sentiment = $("#f-sentiment").value;
  if ($("#f-q").value.trim()) f.q = $("#f-q").value.trim();
  const { from, to } = dateRange();
  if (from) f.from = from;
  if (to) f.to = to;
  if (!from && !to && state.days) f.days = Number(state.days);
  if ($("#f-topic").value) f.topic = $("#f-topic").value;
  if ($("#f-unread").checked) f.unread = true;
  if ($("#f-starred").checked) f.starred = true;
  if ($("#f-deals").checked) f.deals_only = true;
  if ($("#f-deal").value) f.deal_type = $("#f-deal").value;
  return f;
}
/** The From/To date inputs as timestamps: local midnight of From, and local midnight after To (exclusive). */
function dateRange() {
  const at = (v, addDay) => {
    if (!v) return "";
    const [y, m, d] = v.split("-").map(Number);
    return new Date(y, m - 1, d + (addDay ? 1 : 0)).toISOString();
  };
  return { from: at($("#f-from").value, false), to: at($("#f-to").value, true) };
}
const grouped = () => $("#f-grouped").checked && !$("#f-grouped").closest("label").hidden;

// Kinds of deal Claude sorts stories into (DEAL_LABELS in supabase/functions/_shared/triage.ts).
const DEAL_LABELS = {
  acquisition: "Acquisition", merger: "Merger", funding: "Funding round", divestiture: "Sale / divestiture", ipo: "IPO / listing",
  joint_venture: "Joint venture", debt_financing: "Debt financing", property_deal: "Property deal", other: "Other deal", none: "Not a deal",
};
/** "Acquisition · announced · $2.1 billion · with Acme" for a story Claude sorted as a deal. */
const dealLine = (st) => !st?.relevant ? "" : [DEAL_LABELS[st.deal_type] ?? "Other deal",
  st.stage && st.stage !== "unknown" ? st.stage : "", st.amount, st.counterparty ? `with ${st.counterparty}` : ""].filter(Boolean).join(" · ");

// ------------------------------------------------------------------ auth
function show(screen) {
  for (const id of ["screen-auth", "screen-pending", "screen-app"]) $(`#${id}`).hidden = id !== screen;
}

let signUpMode = false;
const authMsg = (msg, isErr = false) => { $("#auth-msg").textContent = msg; $("#auth-msg").classList.toggle("err", isErr); };

$("#auth-toggle").addEventListener("click", () => {
  signUpMode = !signUpMode;
  $("#auth-submit").textContent = signUpMode ? "Create account" : "Sign in";
  $("#auth-toggle").textContent = signUpMode ? "I already have an account" : "Create an account";
  authMsg("");
});

$("#auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const creds = { email: f.get("email").trim(), password: f.get("password") };
  authMsg(signUpMode ? "Creating account…" : "Signing in…");
  const { data, error } = signUpMode
    ? await sb.auth.signUp({ ...creds, options: { emailRedirectTo: location.origin + location.pathname } })
    : await sb.auth.signInWithPassword(creds);
  if (error) return authMsg(error.message, true);
  if (signUpMode && !data.session) authMsg("Check your inbox to confirm your email, then sign in.");
});

$("#auth-magic").addEventListener("click", async () => {
  const email = $("#auth-form").elements.email.value.trim();
  if (!email) return authMsg("Enter your email first.", true);
  const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname, shouldCreateUser: false } });
  authMsg(error ? error.message : "Sign-in link sent. Check your inbox.", Boolean(error));
});

// Microsoft (Entra ID) work accounts, through Supabase Auth's Azure provider. Membership follows the same
// rules as email sign-up: the first account becomes admin, then the allowed email domain joins automatically.
$("#auth-microsoft").addEventListener("click", async () => {
  authMsg("Opening Microsoft sign-in…");
  const { error } = await sb.auth.signInWithOAuth({
    provider: "azure",
    options: { scopes: "email openid profile", redirectTo: location.origin + location.pathname },
  });
  if (!error) return; // the browser is on its way to Microsoft
  authMsg(/provider is not enabled|Unsupported provider/i.test(error.message)
    ? "Microsoft sign-in isn't turned on yet. An admin must enable the Azure provider in Supabase (see the README). Use email for now."
    : `Couldn't start Microsoft sign-in: ${error.message}`, true);
});

// Coming back from Microsoft with an error (for example, consent refused or the provider is off).
{
  const params = new URLSearchParams(location.hash.slice(1) || location.search);
  const desc = params.get("error_description");
  if (desc) {
    const msg = desc.replace(/\+/g, " ");
    // Show it once the auth screen is up, then tidy the address bar.
    setTimeout(() => authMsg(/provider is not enabled|Unsupported provider/i.test(msg)
      ? "Microsoft sign-in isn't turned on yet. An admin must enable the Azure provider in Supabase (see the README)."
      : `Microsoft sign-in failed: ${msg}`, true), 0);
    history.replaceState(null, "", location.pathname);
  }
}

$$("[data-signout]").forEach((b) => b.addEventListener("click", () => {
  signingOut = true;
  sb.auth.signOut();
}));

// Back from an expired session: say why the sign-in screen is showing.
if (sessionStorage.getItem(EXPIRED_KEY)) {
  sessionStorage.removeItem(EXPIRED_KEY);
  setTimeout(() => authMsg("Your session expired, so you've been signed out. Sign in again to continue."), 0);
}

async function onSession(session) {
  if (!session) {
    // Signed out (or the session couldn't be renewed) after the workspace was loaded: start clean, so the
    // timers and live updates of the old session stop.
    if (state.booted) {
      // Supabase ended the session itself (the sign-in couldn't be renewed), not the person signing out.
      if (!signingOut) sessionStorage.setItem(EXPIRED_KEY, "1");
      location.reload();
      return;
    }
    state.user = null;
    show("screen-auth");
    return;
  }
  if (state.user?.id === session.user.id && state.booted) return; // token refresh
  state.user = session.user;
  let { data: me } = await sb.from("members").select("role").eq("user_id", session.user.id).maybeSingle();
  if (!me) {
    // No team yet (e.g. accounts created before the database was set up): the first person in becomes admin.
    const { data: claimed, error } = await sb.rpc("claim_first_admin");
    if (error) console.warn("[Forecaster] claim_first_admin failed:", error.message);
    if (claimed) {
      toast("You're the first member, so you've been made admin.");
      ({ data: me } = await sb.from("members").select("role").eq("user_id", session.user.id).maybeSingle());
    }
  }
  if (!me) {
    $("#pending-email").textContent = session.user.email;
    show("screen-pending");
    return;
  }
  state.role = me.role;
  const { data: pref, error: prefErr } = await sb.from("members").select("default_watchlist").eq("user_id", session.user.id).maybeSingle();
  if (prefErr) console.warn("[Forecaster] couldn't read the default watchlist:", prefErr.message);
  watch.defaultId = pref?.default_watchlist ?? null;
  if (watch.defaultId) watch.listId = watch.defaultId; // the default wins over the last list used on this browser
  $("#user-email").textContent = session.user.email;
  show("screen-app");
  if (!state.booted) await boot();
}

// ------------------------------------------------------------------ left menu
// Collapsed shows icons only. The choice is kept per browser; narrow screens start collapsed.
const NAV_KEY = "forecaster.nav";
function setNavCollapsed(collapsed, save) {
  $("#app-shell").classList.toggle("nav-collapsed", collapsed);
  const t = $("#nav-toggle");
  t.setAttribute("aria-expanded", String(!collapsed));
  t.title = collapsed ? "Expand the menu" : "Collapse the menu";
  $(".tab-label", t).textContent = collapsed ? "Expand" : "Collapse";
  if (save) localStorage.setItem(NAV_KEY, collapsed ? "collapsed" : "expanded");
}
setNavCollapsed((localStorage.getItem(NAV_KEY) ?? (matchMedia("(max-width: 900px)").matches ? "collapsed" : "expanded")) === "collapsed", false);
$("#nav-toggle").addEventListener("click", () => setNavCollapsed(!$("#app-shell").classList.contains("nav-collapsed"), true));
// The menu sits under the sticky top bar, whose height changes when it wraps on narrow screens.
new ResizeObserver(([e]) => document.documentElement.style.setProperty("--topbar-h", `${Math.ceil(e.target.getBoundingClientRect().height)}px`))
  .observe($(".topbar"));

// ------------------------------------------------------------------ collapsible cards
// A .card.collapsible folds to its header; its title button (.card-toggle) opens and closes it.
// Cards marked .collapsed in the page start closed on every load.
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".card-toggle");
  if (!btn) return;
  const card = btn.closest(".card.collapsible");
  const collapsed = card.classList.toggle("collapsed");
  btn.setAttribute("aria-expanded", String(!collapsed));
  btn.title = collapsed ? "Show" : "Hide";
});
$$(".card-toggle").forEach((b) => { b.title = b.closest(".collapsed") ? "Show" : "Hide"; });

// ------------------------------------------------------------------ tabs
$$(".tab").forEach((b) => b.addEventListener("click", () => {
  $$(".tab").forEach((t) => {
    t.classList.toggle("active", t === b);
    if (t === b) t.setAttribute("aria-current", "page"); else t.removeAttribute("aria-current");
  });
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${b.dataset.view}`));
  const loaders = { dashboard: refreshDashboard, watchlist: loadWatchlist, keywords: loadKeywords, events: loadEvents, sources: loadSources, logs: () => loadLogs(false), settings: loadSettings };
  guard(loaders[b.dataset.view], `load the ${b.textContent.trim()} tab`)();
}));

// ------------------------------------------------------------------ dashboard
async function refreshDashboard() {
  state.offset = 0;
  updateFilterCount();
  const [stats] = await Promise.all([sb.rpc("mention_stats", { f: filters() }).then(must), loadMentions(false)]);
  state.stats = stats;
  renderStats(stats);
}

function renderStats(s) {
  $("#t-stories").textContent = fmt.format(s.stories ?? s.total);
  $("#t-stories-sub").textContent = s.deals || s.not_deals
    ? `${fmt.format(s.deals)} deal${s.deals === 1 ? "" : "s"}${s.not_deals && !$("#f-deals").checked ? ` · ${fmt.format(s.not_deals)} not deals` : ""}${s.unsorted ? ` · ${fmt.format(s.unsorted)} not sorted yet` : ""}`
    : s.unsorted ? `${fmt.format(s.unsorted)} not sorted yet` : "";
  $("#t-total").textContent = fmt.format(s.total);
  $("#t-unread").textContent = fmt.format(s.unread);
  const sent = Object.fromEntries(s.by_sentiment.map((r) => [r.label, r.n]));
  const pos = sent.positive || 0, neg = sent.negative || 0, neu = sent.neutral || 0;
  const tot = pos + neg + neu;
  $("#t-net").textContent = tot ? `${pos - neg >= 0 ? "+" : ""}${Math.round(((pos - neg) / tot) * 100)}` : "–";
  $("#t-net-sub").textContent = tot ? `${pos} positive · ${neg} negative` : "";
  $("#t-top").textContent = s.by_source[0] ? `${sourceLabel(s.by_source[0].source)} (${fmt.format(s.by_source[0].n)})` : "–";
  renderDaily(s.daily);
  renderHBars($("#c-source"), s.by_source.map((r) => ({ label: sourceLabel(r.source), n: r.n })));
  renderHBars($("#c-outlets"), s.top_outlets.map((r) => ({ label: r.name, n: r.n })));
  renderSentiment(pos, neu, neg);
}

function fillDays(daily) {
  if (!daily.length) return [];
  const map = new Map(daily.map((d) => [d.day, d.n]));
  const end = new Date(); end.setUTCHours(0, 0, 0, 0);
  const from = $("#f-from").value, to = $("#f-to").value;
  const span = from || to ? null : state.days ? Number(state.days) : null;
  let start = new Date(`${from || daily[0].day}T00:00:00Z`);
  if (span) { const s = new Date(end); s.setUTCDate(s.getUTCDate() - span + 1); start = s; }
  if (to && new Date(`${to}T00:00:00Z`) < end) end.setTime(new Date(`${to}T00:00:00Z`).getTime());
  const out = [];
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const key = d.toISOString().slice(0, 10);
    out.push({ day: key, n: map.get(key) || 0 });
  }
  return out.length > 180 ? out.slice(-180) : out;
}

function niceMax(v) {
  if (v <= 4) return 4;
  const pow = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].find((m) => m * pow * 4 >= v) * pow * 4;
}

function renderDaily(daily) {
  const el = $("#c-daily");
  const data = fillDays(daily);
  if (!data.length) { el.innerHTML = `<div class="empty">No mentions in this range yet. Add keywords and press <b>Run now</b>.</div>`; return; }
  const W = el.clientWidth || 800, H = el.clientHeight || 200, L = 36, B = 22, T = 8;
  const max = niceMax(Math.max(...data.map((d) => d.n)));
  const bw = (W - L) / data.length;
  const barW = Math.max(2, Math.min(28, bw - 2));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  const labelEvery = Math.ceil(data.length / Math.max(1, Math.floor((W - L) / 60)));
  const fmtDay = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Mentions per day">`;
  svg += ticks.map((t) => `<line class="gridline" x1="${L}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/><g class="axis"><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end">${fmt.format(t)}</text></g>`).join("");
  data.forEach((d, i) => {
    const x = L + i * bw + (bw - barW) / 2;
    const top = y(d.n), h = y(0) - top, r = Math.min(4, barW / 2, h);
    if (d.n > 0) svg += `<path class="bar" data-i="${i}" d="M${x},${y(0)} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${y(0)} Z"/>`;
    svg += `<rect class="bar-hit" data-i="${i}" x="${L + i * bw}" y="${T}" width="${bw}" height="${H - T - B}"/>`;
    if (i % labelEvery === 0) svg += `<g class="axis"><text x="${L + i * bw + bw / 2}" y="${H - 5}" text-anchor="middle">${fmtDay(d.day)}</text></g>`;
  });
  el.innerHTML = svg + "</svg>";
  $$(".bar-hit", el).forEach((r) => {
    const d = data[r.dataset.i];
    const bar = $(`.bar[data-i="${r.dataset.i}"]`, el);
    r.addEventListener("mousemove", (e) => { bar?.classList.add("hover"); showTip(e, `<b>${fmtDay(d.day)}</b><br>${fmt.format(d.n)} mentions`); });
    r.addEventListener("mouseleave", () => { bar?.classList.remove("hover"); hideTip(); });
  });
}

function renderHBars(el, rows) {
  if (!rows.length) { el.innerHTML = `<div class="empty">No data</div>`; return; }
  const max = Math.max(...rows.map((r) => r.n));
  el.innerHTML = rows.map((r) => `
    <div class="hrow" title="${esc(r.label)}: ${fmt.format(r.n)}">
      <div class="hlabel">${esc(r.label)}</div>
      <div class="htrack"><div class="hfill" style="width:${(r.n / max) * 100}%"></div></div>
      <div class="hval">${fmt.format(r.n)}</div>
    </div>`).join("");
}

function renderSentiment(pos, neu, neg) {
  const el = $("#c-sentiment");
  const tot = pos + neu + neg;
  if (!tot) { el.innerHTML = `<div class="empty">No data</div>`; return; }
  const parts = [["Positive", pos, "var(--pos)"], ["Neutral", neu, "var(--neu)"], ["Negative", neg, "var(--neg)"]];
  const pct = (n) => Math.round((n / tot) * 100);
  el.innerHTML = `
    <div class="sent-bar">${parts.filter((p) => p[1]).map(([l, n, c]) => `<div style="flex:${n};background:${c}" data-tip="${l}: ${fmt.format(n)} (${pct(n)}%)"></div>`).join("")}</div>
    <div class="legend">${parts.map(([l, n, c]) => `<span><i class="swatch" style="background:${c}"></i>${l} ${pct(n)}% <span class="muted">(${fmt.format(n)})</span></span>`).join("")}</div>`;
  $$("[data-tip]", el).forEach((d) => {
    d.addEventListener("mousemove", (e) => showTip(e, esc(d.dataset.tip)));
    d.addEventListener("mouseleave", hideTip);
  });
}

// Table views of the charts (accessible alternative to the visuals).
$$("[data-table]").forEach((b) => b.addEventListener("click", () => {
  const s = state.stats;
  if (!s) return;
  const daily = b.dataset.table === "daily";
  const rows = daily ? fillDays(s.daily).map((d) => [d.day, d.n]) : s.by_source.map((r) => [sourceLabel(r.source), r.n]);
  $("#table-body").innerHTML = `<table class="tbl"><thead><tr><th>${daily ? "Day" : "Source"}</th><th class="num">Mentions</th></tr></thead><tbody>${rows.map(([a, n]) => `<tr><td>${esc(a)}</td><td class="num">${fmt.format(n)}</td></tr>`).join("")}</tbody></table>`;
  $("#table-dialog").showModal();
}));

// Grouped: one row per story (its first report), with the story's outlet count and Claude's verdict.
// storiesReady turns false when the database doesn't have stories yet (migration 20261211000000 not pushed):
// the list then falls back to plain mentions instead of failing.
let storiesReady = true;
const mentionQuery = (from, to) => {
  const f = filters();
  let q = sb.rpc(storiesReady && grouped() ? "story_mentions" : "filtered_mentions", { f }, { count: "exact" })
    .select(storiesReady ? "*, keywords(term), stories(*)" : "*, keywords(term)");
  // Also applied here so the list filters correctly even before migration 20261211000003 is pushed.
  if (f.from) q = q.gte("ts", f.from);
  if (f.to) q = q.lt("ts", f.to);
  if (f.topic) q = q.contains("matched", [f.topic]);
  return q.order("ts", { ascending: false }).order("id", { ascending: false }).range(from, to);
};

async function fetchMentions(from, to) {
  let res = await mentionQuery(from, to);
  // PGRST202: no such function; PGRST200: no stories relationship. Both mean the stories migration is missing.
  if (res.error && storiesReady && ["PGRST202", "PGRST200"].includes(res.error.code)) {
    storiesReady = false;
    for (const id of ["#f-grouped", "#f-deals", "#f-deal"]) $(id).closest("label, select").hidden = true;
    console.warn("[Forecaster] Stories aren't in the database yet; showing mentions ungrouped.", res.error.message);
    toast("Stories and AI sorting aren't set up in the database yet, so mentions are shown one by one. An admin needs to run npm run db:push.");
    res = await mentionQuery(from, to);
  }
  return must(res);
}

async function loadMentions(append) {
  const { data: items, count } = await fetchMentions(state.offset, state.offset + state.pageSize - 1);
  const list = $("#mentions");
  if (!append) { state.lastDay = null; state.storyById.clear(); }
  for (const m of items) if (m.stories) state.storyById.set(m.stories.id, m.stories);
  // The list is newest first; a heading starts each new day (continuing across "Load more").
  const html = items.map((m) => {
    const day = dayKey(m.ts);
    const head = day !== state.lastDay
      ? `<li class="day-head"><button type="button" class="day-pick" data-day="${esc(day)}" title="Show only this day">${esc(dayLabel(m.ts))}</button></li>` : "";
    state.lastDay = day;
    return head + mentionHtml(m);
  }).join("");
  list.innerHTML = append ? list.innerHTML + html : (html || `<li class="empty">No mentions match these filters.</li>`);
  $("#m-count").textContent = `(${fmt.format(count ?? 0)}${storiesReady && grouped() ? ` stor${count === 1 ? "y" : "ies"}` : ""})`;
  $("#more").hidden = state.offset + items.length >= (count ?? 0);
}

/** Local calendar day of a timestamp, e.g. "2026-12-11"; "" when it has none. */
function dayKey(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/** "Today", "Yesterday", "Tuesday, 9 December", or with the year when it isn't this year. */
function dayLabel(iso) {
  if (!iso) return "No date";
  const key = dayKey(iso), now = new Date();
  if (key === dayKey(now.toISOString())) return "Today";
  if (key === dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toISOString())) return "Yesterday";
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long",
    ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

function mentionHtml(m) {
  const sent = m.sentiment_label !== "neutral" ? `<span class="pill ${m.sentiment_label}">${m.sentiment_label}</span>` : "";
  const href = /^https?:\/\//.test(m.url) ? m.url : "#";
  const st = m.stories;
  const by = st?.reviewed_at ? `Corrected by ${st.reviewed_by || "a team member"} on ${new Date(st.reviewed_at).toLocaleDateString()}` +
    `${st.review_note ? `: ${st.review_note}` : ""}` : "";
  const verdict = st?.relevant ? `<span class="pill deal" title="${esc(by || "Sorted by Claude")}">${esc(dealLine(st))}${by ? " · corrected" : ""}</span>`
    : st?.relevant === false ? `<span class="pill nodeal" title="${esc(by || "Claude sorted this as not about a deal")}">Not a deal${by ? " · corrected" : ""}</span>` : "";
  // Corrections need migration 20261214000000 (the story then has a reviewed_at field, even when null).
  const canReview = st && "reviewed_at" in st;
  const review = !canReview ? ""
    : `<button class="icon-btn review${st.relevant === false ? " yes" : ""}" title="Tell Claude it got this story wrong">${st.relevant === false ? "✓ It's a deal" : "✕ Not a deal"}</button>` +
      (st.relevant ? `<button class="icon-btn review-type" title="Change the kind of deal">Change deal type</button>` : "") +
      (st.reviewed_at ? `<button class="icon-btn unreview" title="Go back to Claude's verdict">Undo correction</button>` : "");
  // Thumbs need migration 20261216000000 (the mention then has a rating field, even when null).
  const rating = !("rating" in m) ? "" : `<span class="m-rate" role="group" aria-label="Rate this item">` +
    `<button class="icon-btn thumb up ${m.rating === 1 ? "on" : ""}" title="Useful" aria-pressed="${m.rating === 1}">👍</button>` +
    `<button class="icon-btn thumb down ${m.rating === -1 ? "on" : ""}" title="Not useful" aria-pressed="${m.rating === -1}">👎</button></span>`;
  const others = grouped() && st ? st.mention_count - 1 : 0;
  return `<li class="mention ${m.is_read ? "" : "unread"} ${st?.relevant === false ? "not-deal" : ""}" data-id="${m.id}" data-story="${st?.id ?? ""}">
    <div>
      <a class="m-title" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(m.title)}</a>
      <div class="m-meta">
        <span class="pill kw">${esc(m.keywords?.term)}</span>
        ${(m.matched ?? []).map((t) => `<span class="pill match" title="Keyword in this story">${esc(t)}</span>`).join("")}
        <b>${esc(sourceLabel(m.source))}</b>
        ${m.source_name && m.source_name !== sourceLabel(m.source) ? `<span>${esc(m.source_name)}</span>` : ""}
        ${m.author ? `<span>${esc(m.author)}</span>` : ""}
        <span title="${esc(m.ts)}">${timeAgo(m.ts)}</span>
        ${sent}
        ${verdict}
      </div>
      ${st?.summary ? `<p class="m-ai">${esc(st.summary)}</p>` : m.snippet && m.snippet !== m.title ? `<p class="m-snippet">${esc(m.snippet)}</p>` : ""}
      ${others > 0 ? `<button class="icon-btn also-btn" aria-expanded="false">▸ Also reported ${others} more time${others === 1 ? "" : "s"} · ${fmt.format(st.source_count)} outlet${st.source_count === 1 ? "" : "s"}</button><ul class="m-also" hidden></ul>` : ""}
    </div>
    <div class="m-actions">
      <button class="icon-btn star ${m.starred ? "on" : ""}" title="Star">${m.starred ? "★ Starred" : "☆ Star"}</button>
      <button class="icon-btn read">${m.is_read ? "Mark unread" : "Mark read"}</button>
      ${rating}
      ${review}
    </div>
  </li>`;
}

function csvCell(v) {
  let s = String(v ?? "");
  // Keep spreadsheet apps from evaluating formulas; plain numbers such as -0.333 stay numbers.
  if (/^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function downloadCsv(name, cols, rows) {
  const csv = [cols.join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n");
  const a = Object.assign(document.createElement("a"), {
    href: URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" })),
    download: `${name}-${new Date().toISOString().slice(0, 10)}.csv`,
  });
  a.click();
  URL.revokeObjectURL(a.href);
}

/**
 * Correct Claude's verdict on a story. relevant: the answer the dialog starts on. Resolves to
 * {relevant, deal_type, note} or null if cancelled.
 */
function reviewDialog(st, relevant) {
  const dlg = $("#review-dialog"), form = $("#review-dialog-form");
  const f = form.elements;
  $("#review-headline").textContent = st?.headline ?? "";
  $("#review-claude").textContent = !st ? "" : st.reviewed_at
    ? `Already corrected by ${st.reviewed_by || "a team member"}.`
    : st.relevant === true ? `Claude said: ${dealLine(st)}.` : st.relevant === false ? "Claude said: not a deal." : "Claude hasn't sorted this story yet.";
  f.relevant.value = relevant ? "yes" : "no";
  f.deal_type.value = st?.relevant && st.deal_type !== "none" ? st.deal_type : "other";
  f.note.value = st?.review_note ?? "";
  const sync = () => { $("#review-type-wrap").hidden = f.relevant.value !== "yes"; };
  sync();
  form.onchange = sync;
  dlg.returnValue = "";
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "save"
      ? { relevant: f.relevant.value === "yes", deal_type: f.relevant.value === "yes" ? f.deal_type.value : "", note: f.note.value.trim() }
      : null), { once: true });
    dlg.showModal();
    f.note.focus();
  });
}

const setMention = async (id, patch) => must(await sb.from("mentions").update(patch).eq("id", id));
/** Read/unread applies to every report of a story when the list is grouped. */
const setRead = async (li, isRead) => {
  const story = grouped() && li.dataset.story ? Number(li.dataset.story) : null;
  must(await (story ? sb.from("mentions").update({ is_read: isRead }).eq("story_id", story)
    : sb.from("mentions").update({ is_read: isRead }).eq("id", Number(li.dataset.id))));
};

async function toggleAlso(li, btn) {
  const list = $(".m-also", li);
  const open = btn.getAttribute("aria-expanded") !== "true";
  btn.setAttribute("aria-expanded", String(open));
  btn.textContent = btn.textContent.replace(/^[▸▾]/, open ? "▾" : "▸");
  list.hidden = !open;
  if (!open || list.dataset.loaded) return;
  const rows = must(await sb.from("mentions").select("id, title, url, source, source_name, ts")
    .eq("story_id", Number(li.dataset.story)).neq("id", Number(li.dataset.id)).order("ts").limit(100));
  list.innerHTML = rows.map((r) => `<li><a href="${esc(/^https?:\/\//.test(r.url) ? r.url : "#")}" target="_blank" rel="noopener noreferrer">${esc(r.title)}</a>` +
    `<span class="muted">${esc(r.source_name || sourceLabel(r.source))} · <span title="${esc(r.ts)}">${timeAgo(r.ts)}</span></span></li>`).join("")
    || `<li class="muted">The other reports have been deleted.</li>`;
  list.dataset.loaded = "1";
}

$("#mentions").addEventListener("click", guard(async (e) => {
  const li = e.target.closest(".mention");
  if (!li) return;
  const id = Number(li.dataset.id);
  if (e.target.closest(".also-btn")) {
    await toggleAlso(li, e.target.closest(".also-btn"));
  } else if (e.target.closest(".m-title") && li.classList.contains("unread")) {
    li.classList.remove("unread");
    $(".read", li).textContent = "Mark unread";
    await setRead(li, true);
  } else if (e.target.closest(".star")) {
    const btn = e.target.closest(".star");
    const on = !btn.classList.contains("on");
    await setMention(id, { starred: on });
    btn.classList.toggle("on", on);
    btn.textContent = on ? "★ Starred" : "☆ Star";
  } else if (e.target.closest(".thumb")) {
    const btn = e.target.closest(".thumb");
    // Clicking the thumb that is already on clears the rating.
    const value = btn.classList.contains("on") ? null : btn.classList.contains("up") ? 1 : -1;
    await setMention(id, { rating: value });
    for (const b of li.querySelectorAll(".thumb")) {
      const on = value !== null && b.classList.contains(value === 1 ? "up" : "down");
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
  } else if (e.target.closest(".review, .review-type")) {
    const st = state.storyById.get(Number(li.dataset.story));
    const typeOnly = Boolean(e.target.closest(".review-type"));
    const v = await reviewDialog(st, typeOnly ? true : st?.relevant !== false ? false : true);
    if (!v) return;
    must(await sb.rpc("review_story", { p_id: Number(li.dataset.story), p_relevant: v.relevant, p_deal_type: v.deal_type, p_note: v.note }));
    toast(`${v.relevant ? `Marked as ${DEAL_LABELS[v.deal_type] ?? "a deal"}` : "Marked as not a deal"}. Claude sees this correction when it sorts new stories.`);
    await refreshDashboard();
  } else if (e.target.closest(".unreview")) {
    must(await sb.rpc("undo_story_review", { p_id: Number(li.dataset.story) }));
    toast("Correction undone");
    await refreshDashboard();
  } else if (e.target.closest(".read")) {
    const read = li.classList.contains("unread");
    await setRead(li, read);
    li.classList.toggle("unread", !read);
    e.target.textContent = read ? "Mark unread" : "Mark read";
  }
}, "update the mention"));

$("#more").addEventListener("click", guard(() => { state.offset += state.pageSize; return loadMentions(true); }, "load more mentions"));
$("#mark-read").addEventListener("click", guard(async () => {
  const f = filters();
  let n = 0;
  if (f.from || f.to || f.topic) {
    // Keyword and date filters: mark by id, so this stays exact even on a database without migration 20261211000003.
    for (;;) {
      let q = sb.rpc("filtered_mentions", { f: { ...f, unread: true } }).select("id");
      if (f.from) q = q.gte("ts", f.from);
      if (f.to) q = q.lt("ts", f.to);
      if (f.topic) q = q.contains("matched", [f.topic]);
      const ids = must(await q.limit(500)).map((r) => r.id);
      if (!ids.length) break;
      must(await sb.from("mentions").update({ is_read: true }).in("id", ids));
      n += ids.length;
      if (ids.length < 500) break;
    }
  } else {
    n = must(await sb.rpc("mark_mentions_read", { f }));
  }
  toast(`${n} marked as read`);
  await refreshDashboard();
}, "mark mentions as read"));

/** Every report of the exported stories that have more than one, oldest first, keyed by story id. */
async function storyReports(rows) {
  const ids = [...new Set(rows.filter((m) => m.story_id && m.stories?.mention_count > 1).map((m) => m.story_id))];
  const byStory = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    for (let from = 0; ; from += 1000) {
      const data = must(await sb.from("mentions").select("id, story_id, url, source, source_name")
        .in("story_id", chunk).order("ts").order("id").range(from, from + 999));
      for (const r of data) {
        if (!byStory.has(r.story_id)) byStory.set(r.story_id, []);
        byStory.get(r.story_id).push(r);
      }
      if (data.length < 1000) break;
    }
  }
  return byStory;
}

$("#export").addEventListener("click", guard(async () => {
  const btn = $("#export");
  btn.disabled = true;
  btn.textContent = "Exporting…";
  try {
    const rows = [];
    for (let from = 0; from < 20000; from += 1000) {
      const { data } = await fetchMentions(from, from + 999);
      rows.push(...data);
      if (data.length < 1000) break;
    }
    const cols = ["ts", "keyword", "matched_keywords", "source", "source_name", "author", "title", "url", "snippet", "sentiment_label", "sentiment", "starred",
      "story_id", "story_reports", "story_outlets", "ai_deal", "ai_deal_type", "ai_stage", "ai_amount", "ai_counterparty", "ai_summary",
      "other_outlets", "other_links"];
    const story = { story_reports: "mention_count", story_outlets: "source_count", ai_deal_type: "deal_type", ai_stage: "stage",
      ai_amount: "amount", ai_counterparty: "counterparty", ai_summary: "summary" };
    // One row per story: list the story's other reports. One row per article: left empty.
    // If that read fails, the file is still exported, with those two columns empty.
    let reports = new Map();
    if (storiesReady && grouped()) {
      try {
        reports = await storyReports(rows);
      } catch (err) {
        console.warn("[Forecaster] Couldn't load the other reports for the export.", err);
        toast("Couldn't load the other outlets, so the other_outlets and other_links columns are empty. Try exporting again.");
      }
    }
    const others = (m) => (reports.get(m.story_id) ?? []).filter((r) => r.id !== m.id);
    downloadCsv("mentions", cols, rows.map((m) => cols.map((c) =>
      c === "keyword" ? m.keywords?.term : c === "matched_keywords" ? (m.matched ?? []).join("; ")
        : c === "source" ? sourceLabel(m.source)
        : c === "ai_deal" ? (m.stories?.relevant == null ? "" : m.stories.relevant ? "yes" : "no")
        : c === "other_outlets" ? others(m).map((r) => r.source_name || sourceLabel(r.source)).join("; ")
        : c === "other_links" ? others(m).map((r) => r.url).join("; ")
        : story[c] ? m.stories?.[story[c]] ?? "" : m[c])));
    if (rows.length >= 20000) toast("Exported the newest 20,000 mentions");
  } finally {
    btn.disabled = false;
    btn.textContent = "Export CSV";
  }
}, "export mentions"));

["#f-keyword", "#f-topic", "#f-source", "#f-sentiment", "#f-unread", "#f-starred", "#f-deal", "#f-grouped", "#f-deals"].forEach((s) => $(s).addEventListener("change", guard(refreshDashboard, "filter mentions")));
let qTimer;
$("#f-q").addEventListener("input", () => { clearTimeout(qTimer); qTimer = setTimeout(guard(refreshDashboard, "search mentions"), 300); });
$$("#f-days button").forEach((b) => b.addEventListener("click", () => {
  state.days = b.dataset.days;
  setDates("", ""); // a quick range replaces any chosen dates
  guard(refreshDashboard, "change the time range")();
}));

/** Set the From/To inputs; with dates chosen the 24h...All buttons show as off. */
function setDates(from, to) {
  $("#f-from").value = from;
  $("#f-to").value = to;
  const any = Boolean(from || to);
  $("#f-dates-clear").hidden = !any;
  $$("#f-days button").forEach((x) => x.classList.toggle("on", !any && x.dataset.days === state.days));
}
["#f-from", "#f-to"].forEach((s) => $(s).addEventListener("change", guard(async () => {
  const from = $("#f-from").value, to = $("#f-to").value;
  if (from && to && from > to) setDates(to, from); // swapped by mistake
  else setDates(from, to);
  await refreshDashboard();
}, "filter by date")));
// ---- filter panel above the cards: collapse, count of filters in use, reset
// Hidden unless the person left it open last time ("1"). The count badge stays visible while hidden.
const FS_KEY = "forecaster.filtersPanel";
function setFiltersCollapsed(collapsed, save = true) {
  $("#dash-layout").classList.toggle("fs-collapsed", collapsed);
  $("#fs-toggle").setAttribute("aria-expanded", String(!collapsed));
  $("#fs-toggle").title = collapsed ? "Show filters" : "Hide filters";
  $("#fs-collapse").setAttribute("aria-expanded", String(!collapsed));
  $("#fs-collapse").textContent = collapsed ? "Show filters ▾" : "Hide filters ▴";
  if (save) localStorage.setItem(FS_KEY, collapsed ? "0" : "1");
}
const toggleFilters = () => {
  const collapsed = !$("#dash-layout").classList.contains("fs-collapsed");
  setFiltersCollapsed(collapsed);
  if (!collapsed) $("#f-q").focus();
};
$("#fs-toggle").addEventListener("click", toggleFilters);
$("#fs-collapse").addEventListener("click", toggleFilters);
setFiltersCollapsed(localStorage.getItem(FS_KEY) !== "1", false);

/** Filters in the panel set away from their defaults (the watchlist picker sits above the panel and isn't counted). */
function activeFilterCount() {
  const changed = [
    $("#f-q").value.trim(), $("#f-keyword").value, $("#f-topic").value, $("#f-source").value, $("#f-sentiment").value, $("#f-deal").value,
    $("#f-from").value || $("#f-to").value || state.days !== "7",
    $("#f-unread").checked, $("#f-starred").checked, !$("#f-grouped").checked, !$("#f-deals").checked,
  ];
  return changed.filter(Boolean).length;
}
function updateFilterCount() {
  const n = activeFilterCount();
  const badge = $("#fs-count");
  badge.hidden = !n;
  badge.textContent = String(n);
  badge.title = `${n} filter${n === 1 ? "" : "s"} in use`;
  $("#fs-reset").hidden = !n;
}
$("#fs-reset").addEventListener("click", guard(async () => {
  for (const id of ["#f-q", "#f-keyword", "#f-topic", "#f-source", "#f-sentiment", "#f-deal"]) $(id).value = "";
  $("#f-unread").checked = false;
  $("#f-starred").checked = false;
  $("#f-grouped").checked = true;
  $("#f-deals").checked = true;
  state.days = "7";
  setDates("", "");
  await refreshDashboard();
}, "reset the filters"));

$("#f-dates-clear").addEventListener("click", guard(async () => {
  setDates("", "");
  await refreshDashboard();
}, "clear the dates"));
// Clicking a day heading in the list shows just that day.
const showDay = guard(async (e) => {
  const day = e.target.closest(".day-pick").dataset.day;
  setDates(day, day);
  await refreshDashboard();
  $("#mentions").scrollIntoView({ behavior: "smooth", block: "start" });
}, "show that day");
$("#mentions").addEventListener("click", (e) => { if (e.target.closest(".day-pick")) showDay(e); });
window.addEventListener("resize", () => state.stats && renderDaily(state.stats.daily));

function fillFilterOptions() {
  const kwSel = $("#f-keyword"), srcSel = $("#f-source"), topicSel = $("#f-topic");
  const kv = kwSel.value, sv = srcSel.value, tv = topicSel.value;
  topicSel.innerHTML = `<option value="">Any keyword</option>` + state.keywords.filter((k) => (k.kind ?? "topic") === "topic")
    .sort((a, b) => byName(a.term, b.term)).map((k) => `<option value="${esc(k.term)}">${esc(k.term)}</option>`).join("");
  topicSel.value = tv;
  const l = currentList();
  const opts = (kind) => state.keywords.filter((k) => (k.kind ?? "topic") === kind && (!l || l.ids.has(k.id)))
    .sort((a, b) => byName(a.term, b.term))
    .map((k) => `<option value="${k.id}">${esc(k.term)}</option>`).join("");
  const topics = l ? "" : opts("topic"), companies = opts("company");
  kwSel.innerHTML = `<option value="">All companies</option>`
    + (topics ? `<optgroup label="Topics">${topics}</optgroup>` : "")
    + (companies ? `<optgroup label="Watchlist companies">${companies}</optgroup>` : "");
  srcSel.innerHTML = `<option value="">All sources</option>` + state.sources.map((s) => `<option value="${esc(s.key)}">${esc(s.label)}</option>`).join("");
  kwSel.value = kv; srcSel.value = sv;
}

// ------------------------------------------------------------------ watchlist
// Companies are keywords of kind 'company'; watchlist_stats() returns per-company tracking figures.
// Named lists live in watchlists / watchlist_companies; "all" shows every company.
// listId: the list in use. defaultId: the member's default ("all", a list id or null), opened after sign-in.
const watch = { days: 30, rows: [], lists: [], listId: localStorage.getItem("forecaster.watchlist"), defaultId: null, activity: new Map() };
/** False when the database has no company_activity() yet (migration 20261211000002 not pushed). */
let activityReady = true;
const currentList = () => watch.lists.find((l) => String(l.id) === watch.listId) ?? null;
const listName = (id) => watch.lists.find((l) => l.id === id)?.name ?? `list #${id}`;

/** False when the database has no brief columns yet (migration 20261214000001 not pushed). */
let briefReady = true;
const LIST_COLS = "id, name, description, enabled, schedule_mode, interval_minutes, daily_times, timezone, email_to, last_email_at, watchlist_companies(keyword_id)";
const BRIEF_COLS = "brief_enabled, brief_weekdays, brief_time, brief_timezone, brief_to, brief_last_sent_at, brief_status";

async function loadWatchlists() {
  let res = await sb.from("watchlists").select(briefReady ? `${LIST_COLS}, ${BRIEF_COLS}` : LIST_COLS).order("name");
  if (res.error?.code === "42703" && briefReady) {
    briefReady = false;
    res = await sb.from("watchlists").select(LIST_COLS).order("name");
  }
  watch.lists = must(res)
    .map((l) => ({ ...l, ids: new Set((l.watchlist_companies ?? []).map((c) => c.keyword_id)) }));
  if (watch.listId !== "all" && !currentList()) watch.listId = watch.lists[0] ? String(watch.lists[0].id) : "all";
  renderListPickers();
}

/** The chosen list is shared: Watchlist tab picker, dashboard filter and the Run now button all follow it. */
function renderListPickers() {
  const star = (id) => (watch.defaultId === id ? " ★ default" : "");
  const label = (l) => `${esc(l.name)} (${fmt.format(l.ids.size)})${l.enabled ? "" : " · paused"}${star(String(l.id))}`;
  $("#wl-select").innerHTML = watch.lists.map((l) => `<option value="${l.id}">${label(l)}</option>`).join("")
    + `<option value="all">All companies${star("all")}</option>`;
  $("#f-watchlist").innerHTML = `<option value="all">All watchlists${star("all")}</option>`
    + watch.lists.map((l) => `<option value="${l.id}">${label(l)}</option>`).join("");
  $("#wl-select").value = $("#f-watchlist").value = watch.listId;
  const l = currentList();
  $("#wl-desc").textContent = l ? l.description : "Every tracked company, whatever list it is on";
  $("#wl-rename").disabled = $("#wl-delete").disabled = $("#wl-enabled").disabled = !l;
  $("#wl-enabled").checked = l ? l.enabled : true;
  $("#wl-enabled-label").textContent = !l ? "Active" : l.enabled ? "Active" : "Paused";
  fillFilterOptions();
  renderRunStatus();
  renderAutoForm();
  renderBriefForm();
  $("#wl-run").textContent = l ? "Run this watchlist" : "Run everything";
  $("#wl-run").title = l ? `Collect mentions for the active companies on "${l.name}" only` : "Collect the companies on every active watchlist";
  $("#w-add-target").textContent = l ? `to "${l.name}"` : "";
  const isDefault = watch.defaultId === watch.listId;
  for (const btn of [$("#wl-default"), $("#f-default")]) {
    btn.textContent = isDefault ? "★ Default" : "☆ Make default";
    btn.classList.toggle("on", isDefault);
    btn.setAttribute("aria-pressed", String(isDefault));
    btn.title = isDefault
      ? "Your default: it opens when you sign in, and Claude uses it when a prompt names no watchlist. Click to clear."
      : `Make ${l ? `"${l.name}"` : "all watchlists"} your default: it opens when you sign in, and Claude uses it when a prompt names no watchlist`;
  }
  if ($("#claude-default-list")) renderClaudeDefault();
}

/** Saves (or clears, with null) the signed-in member's default list. */
async function setDefaultList(id) {
  must(await sb.rpc("set_default_watchlist", { p_watchlist: id }));
  watch.defaultId = id;
  renderListPickers();
}
const toggleDefault = guard(async () => {
  if (watch.defaultId === watch.listId) {
    await setDefaultList(null);
    toast("No default watchlist: the list you used last opens next time.");
  } else {
    await setDefaultList(watch.listId);
    const l = currentList();
    toast(`${l ? `"${l.name}"` : "All watchlists"} is your default: it opens when you sign in, and Claude uses it.`);
  }
}, "save your default watchlist");
$("#wl-default").addEventListener("click", toggleDefault);
$("#f-default").addEventListener("click", toggleDefault);

/** Keyword list behind the dashboard filter (topics and companies). */
/**
 * All keywords with each company's other names. aliasesReady turns false when the database doesn't have
 * aliases yet (migration 20261211000001 not pushed): the page then works without them.
 */
let aliasesReady = true;
async function fetchKeywords() {
  if (aliasesReady) {
    const res = await sb.from("keywords").select("id, term, kind, aliases, ticker, exclude").order("term");
    if (res.error?.code !== "42703") return must(res); // 42703: no such column
    aliasesReady = false;
    console.warn("[Forecaster] Company aliases aren't in the database yet.", res.error.message);
    $("#w-form [name=aliases]").hidden = true;
  }
  return must(await sb.from("keywords").select("id, term, kind").order("term"));
}
const keywordById = (id) => state.keywords.find((k) => k.id === Number(id));
const aliasesOf = (id) => keywordById(id)?.aliases ?? [];

async function reloadKeywordList() {
  state.keywords = await fetchKeywords();
  fillFilterOptions();
}

async function loadWatchlist() {
  await loadWatchlists();
  if (!auto.email) loadEmailStatus();
  const l = currentList();
  const [rows, activity] = await Promise.all([
    sb.rpc("watchlist_stats", { p_days: watch.days, p_watchlist_id: l ? l.id : null }).then(must),
    activityReady ? sb.rpc("company_activity", { p_watchlist_id: l ? l.id : null }) : { data: [] },
  ]);
  watch.rows = rows ?? [];
  if (activity.error?.code === "PGRST202") {
    activityReady = false;
    $("#w-busy-wrap").hidden = true;
  } else if (activity.error) {
    console.warn("[Forecaster] couldn't read company activity:", activity.error.message);
  }
  watch.activity = new Map((activity.data ?? []).map((a) => [a.keyword_id, a]));
  const busyCount = [...watch.activity.values()].filter(isBusy).length;
  $("#w-busy-n").textContent = busyCount ? `(${busyCount})` : "";
  $("#w-companies").innerHTML = state.keywords.filter((k) => k.kind === "company")
    .map((k) => `<option value="${esc(k.term)}">`).join("");
  const uniq = (key) => [...new Set(watch.rows.map((r) => r[key]).filter(Boolean))].sort();
  for (const [sel, key, all] of [["#w-category", "category", "All categories"], ["#w-region", "region", "All regions"]]) {
    const el = $(sel), v = el.value;
    el.innerHTML = `<option value="">${all}</option>` + uniq(key).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
    el.value = v;
  }
  $("#w-categories").innerHTML = uniq("category").map((c) => `<option value="${esc(c)}">`).join("");
  renderWatchlist();
}

function visibleWatch() {
  const cat = $("#w-category").value, region = $("#w-region").value;
  const q = $("#w-q").value.trim().toLowerCase(), activeOnly = $("#w-active").checked;
  return watch.rows.filter((r) => (!cat || r.category === cat) && (!region || r.region === region)
    && (!activeOnly || r.enabled)
    && (!$("#w-busy").checked || isBusy(watch.activity.get(r.id)))
    && (!q || r.term.toLowerCase().includes(q) || r.ticker.toLowerCase().includes(q)
      || aliasesOf(r.id).some((a) => a.toLowerCase().includes(q))))
    .sort((a, b) => byName(a.term, b.term));
}

// ------------------------------------------------------------------ activity (company_activity())
const isBusy = (a) => a?.level === "spike" || a?.level === "up";
const ACTIVITY = {
  spike: { cls: "act-spike", text: "▲ Spike" },
  up: { cls: "act-up", text: "▲ Above usual" },
  normal: { cls: "", text: "Usual" },
  quiet: { cls: "", text: "▼ Quiet" },
  new: { cls: "", text: "New" },
};
function activityCell(a) {
  if (!a) return `<span class="muted">–</span>`;
  const usual = Number(a.usual_week);
  const tip = a.level === "new"
    ? `${a.this_week} stories in the last 7 days. Under 2 weeks of history, so there's no usual level yet.`
    : `${a.this_week} stories in the last 7 days; usually ${usual} a week (average of the ${a.history_weeks} weeks before). Stories Claude set aside as not deals don't count.`;
  const { cls, text } = ACTIVITY[a.level] ?? ACTIVITY.normal;
  return `<span class="pill ${cls}" title="${esc(tip)}">${text}</span><div class="muted small">${fmt.format(a.this_week)} this week${
    a.level === "new" ? "" : ` · usually ${usual < 1 && usual > 0 ? "<1" : fmt.format(Math.round(usual * 10) / 10)}`}</div>`;
}

function trendText(now, before) {
  if (!now && !before) return "no change";
  if (!before) return "▲ new";
  const pct = Math.round(((now - before) / before) * 100);
  return pct === 0 ? "no change" : `${pct > 0 ? "▲" : "▼"} ${Math.abs(pct)}%`;
}

function sparkline(daily) {
  const counts = new Map(daily.map((d) => [d.day, d.n]));
  const end = new Date(); end.setUTCHours(0, 0, 0, 0);
  const days = [];
  for (let i = watch.days - 1; i >= 0; i--) {
    const d = new Date(end); d.setUTCDate(d.getUTCDate() - i);
    const key = d.toISOString().slice(0, 10);
    days.push({ day: key, n: counts.get(key) || 0 });
  }
  const W = 120, H = 28, max = Math.max(1, ...days.map((d) => d.n));
  const slot = W / days.length, bw = Math.max(1, slot - (days.length > 40 ? 0.5 : 1));
  const bars = days.map((d, i) => {
    const h = d.n ? Math.max(2, (d.n / max) * (H - 2)) : 0;
    return `<g><rect x="${(i * slot).toFixed(2)}" y="${(H - 1 - h).toFixed(2)}" width="${bw.toFixed(2)}" height="${h.toFixed(2)}" rx="${Math.min(1.5, bw / 2)}"></rect>`
      + `<rect x="${(i * slot).toFixed(2)}" y="0" width="${slot.toFixed(2)}" height="${H}" fill="transparent"><title>${d.day}: ${d.n} mention(s)</title></rect></g>`;
  }).join("");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Mentions per day, last ${watch.days} days">`
    + `<line class="base" x1="0" x2="${W}" y1="${H - 0.5}" y2="${H - 0.5}"></line>${bars}</svg>`;
}

function sentimentCell(r) {
  if (!r.mentions) return `<span class="muted">–</span>`;
  const neu = Math.max(0, r.mentions - r.positive - r.negative);
  const pct = (n) => (n / r.mentions) * 100;
  const seg = (cls, n) => (n ? `<span class="${cls}" style="width:${pct(n).toFixed(1)}%"></span>` : "");
  return `<div class="sentbar" title="${r.positive} positive · ${neu} neutral · ${r.negative} negative">${seg("p", r.positive)}${seg("u", neu)}${seg("n", r.negative)}</div>
    <div class="sent-text">${r.positive} pos · ${r.negative} neg</div>`;
}

function renderWatchlist() {
  const rows = visibleWatch();
  const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
  const total = sum("mentions"), previous = sum("previous");
  $("#w-t-count").textContent = fmt.format(rows.length);
  $("#w-t-active").textContent = `${rows.filter((r) => r.enabled).length} active`;
  $("#w-t-total").textContent = fmt.format(total);
  $("#w-t-change").textContent = `${trendText(total, previous)} vs previous ${watch.days} days`;
  const kwTotals = new Map();
  rows.forEach((r) => (r.keywords ?? []).forEach((k) => kwTotals.set(k.term, (kwTotals.get(k.term) ?? 0) + k.n)));
  const topKw = [...kwTotals].sort((a, b) => b[1] - a[1])[0];
  $("#w-t-deals").textContent = topKw ? `${topKw[0]} (${fmt.format(topKw[1])})` : "–";
  const top = rows.reduce((a, r) => (r.mentions > (a?.mentions ?? 0) ? r : a), null);
  $("#w-t-top").textContent = top ? `${top.term} (${fmt.format(top.mentions)})` : "–";
  $("#w-count").textContent = `(${rows.length} of ${watch.rows.length})`;
  const l = currentList();
  const lists = (r) => (l ? "" : `<span class="muted small">${r.lists?.length ? esc(r.lists.map(listName).join(", ")) : "On no list"}</span>`);
  $("#w-list").innerHTML = rows.map((r) => `
    <tr data-id="${r.id}" class="${r.enabled ? "" : "off"}">
      <td class="co"><b>${esc(r.term)}</b><span class="muted small">${esc([r.ticker, r.region].filter(Boolean).join(" · "))}</span>${
        aliasesOf(r.id).length ? `<span class="muted small co-aka" title="Other names searched and matched">Also: ${esc(aliasesOf(r.id).join(", "))}</span>` : ""}${lists(r)}</td>
      <td>${esc(r.category)}</td>
      <td class="num"><b>${fmt.format(r.mentions)}</b><div class="delta" title="${fmt.format(r.previous)} in the previous ${watch.days} days">${trendText(r.mentions, r.previous)}</div></td>
      <td>${sparkline(r.daily)}</td>
      <td>${activityCell(watch.activity.get(r.id))}</td>
      <td>${sentimentCell(r)}</td>
      <td class="kws">${(r.keywords ?? []).map((k) =>
        `<button class="pill match w-kw" data-term="${esc(k.term)}" title="Show ${esc(r.term)} stories containing &quot;${esc(k.term)}&quot;">${esc(k.term)} ${fmt.format(k.n)}</button>`).join(" ") || '<span class="muted">–</span>'}</td>
      <td>${r.top_source ? esc(sourceLabel(r.top_source)) : '<span class="muted">–</span>'}</td>
      <td>${r.last_mention_at ? `<span title="${esc(r.last_mention_at)}">${timeAgo(r.last_mention_at)}</span>` : '<span class="muted">Not yet</span>'}</td>
      <td><label class="switch" title="Include in collection runs"><input type="checkbox" class="w-on" ${r.enabled ? "checked" : ""}><span></span></label></td>
      <td class="actions-cell"><button class="btn w-view">Mentions</button> <button class="btn w-run">Run</button> ${aliasesReady
        ? `<button class="btn w-names" title="Other names, ticker and exclusions">Names</button> ` : ""}${l
        ? `<button class="btn danger w-del" title="Take it off this list; it stays tracked and on any other lists">Remove</button>`
        : `<button class="btn danger w-del" title="Stop tracking it and delete its mentions">Delete</button>`}</td>
    </tr>`).join("") || `<tr><td colspan="11" class="empty">${watch.rows.length ? "No companies match these filters."
      : l ? "No companies on this list yet. Add one below." : "No companies tracked yet. Add one below."}</td></tr>`;
}

/** Open the dashboard filtered to a company (or searching for its name), over the watchlist's period. */
function openDashboard({ keywordId = "", topic = "" }) {
  $("#f-keyword").value = String(keywordId);
  // Prefer the keyword filter (exact keyword matches); fall back to a text search for a keyword not in the list.
  const hasTopic = [...$("#f-topic").options].some((o) => o.value === topic);
  $("#f-topic").value = hasTopic ? topic : "";
  $("#f-q").value = hasTopic ? "" : topic;
  state.days = String(watch.days);
  setDates("", "");
  $$(".tab").find((t) => t.dataset.view === "dashboard").click();
}

$$("#w-days button").forEach((b) => b.addEventListener("click", () => {
  $$("#w-days button").forEach((x) => x.classList.toggle("on", x === b));
  watch.days = Number(b.dataset.days);
  guard(loadWatchlist, "change the watchlist period")();
}));
["#w-category", "#w-region", "#w-active", "#w-busy"].forEach((s) => $(s).addEventListener("change", renderWatchlist));
$("#w-q").addEventListener("input", renderWatchlist);

$("#w-list").addEventListener("change", guard(async (e) => {
  const tr = e.target.closest("tr");
  if (!tr?.dataset.id || !e.target.classList.contains("w-on")) return;
  must(await sb.from("keywords").update({ enabled: e.target.checked }).eq("id", tr.dataset.id));
  const row = watch.rows.find((r) => String(r.id) === tr.dataset.id);
  if (row) row.enabled = e.target.checked;
  tr.classList.toggle("off", !e.target.checked);
  $("#w-t-active").textContent = `${visibleWatch().filter((r) => r.enabled).length} active`;
}, "update the company"));

$("#w-list").addEventListener("click", guard(async (e) => {
  const tr = e.target.closest("tr");
  const row = watch.rows.find((r) => String(r.id) === tr?.dataset.id);
  if (!row) return;
  if (e.target.classList.contains("w-view")) openDashboard({ keywordId: row.id });
  else if (e.target.classList.contains("w-kw")) openDashboard({ keywordId: row.id, topic: e.target.dataset.term });
  else if (e.target.classList.contains("w-run")) await startRun(row.id);
  else if (e.target.classList.contains("w-names")) await editNames(row);
  else if (e.target.classList.contains("w-del")) {
    const l = currentList();
    if (l) {
      must(await sb.from("watchlist_companies").delete().eq("watchlist_id", l.id).eq("keyword_id", row.id));
      await loadWatchlist();
      toast(`${row.term} removed from "${l.name}"`);
    } else {
      if (!confirm(`Stop tracking "${row.term}"? It is removed from every list and its mentions are deleted.`)) return;
      must(await sb.from("keywords").delete().eq("id", row.id));
      await Promise.all([reloadKeywordList(), loadWatchlist()]);
      toast(`${row.term} deleted`);
    }
  }
}, "update the company"));

$("#w-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const term = f.get("term").trim();
  if (term.length < 2) throw new Error("Company name must be at least 2 characters");
  const l = currentList();
  // An existing company is added to this list as it is; a new name becomes a new company.
  const existing = state.keywords.find((k) => k.term.trim().toLowerCase() === term.toLowerCase());
  let id;
  if (existing) {
    if (existing.kind !== "company") {
      throw new AppError(`"${existing.term}" is already a topic keyword. Delete it on the Keywords tab first, or use a different name.`);
    }
    if (!l) throw new AppError(`"${existing.term}" is already tracked. Choose a list above to add it to that list.`);
    id = existing.id;
  } else {
    const aliases = parseAliases(f.get("aliases") ?? "", term);
    const res = await sb.from("keywords").insert({
      term, kind: "company", category: f.get("category").trim(), ticker: f.get("ticker").trim().toUpperCase(),
      region: f.get("region"), exclude: f.get("exclude").trim(), ...(aliases.length ? { aliases } : {}),
    }).select("id").single();
    if (res.error?.code === "23505") throw new AppError(`"${term}" is already tracked. Reload the page and try again.`, res.error);
    id = must(res).id;
  }
  if (l) {
    must(await sb.from("watchlist_companies")
      .upsert({ watchlist_id: l.id, keyword_id: id }, { onConflict: "watchlist_id,keyword_id", ignoreDuplicates: true }));
  }
  e.target.reset();
  await reloadKeywordList();
  await loadWatchlist();
  clearError();
  toast(`${existing ? existing.term : term} added${l ? ` to "${l.name}"` : ""}. Press Run on its row to collect now.`);
}, "add the company"));

/** Same rules as parseAliases in supabase/functions/_shared/text.ts: comma/semicolon/line separated, ≤10, 2-100 chars. */
function parseAliases(input, mainName = "") {
  const main = mainName.trim().toLowerCase(), seen = new Set([main]), out = [];
  for (const raw of String(input).split(/[,;\n]/)) {
    const a = raw.trim();
    if (a.length < 2 || a.length > 100 || seen.has(a.toLowerCase())) continue;
    seen.add(a.toLowerCase());
    out.push(a);
  }
  return out.slice(0, 10);
}

/** Edit a company's other names, ticker and exclusions. */
async function editNames(row) {
  const kw = keywordById(row.id) ?? {};
  const dlg = $("#co-dialog"), form = $("#co-dialog-form");
  $("#co-dialog-name").textContent = row.term;
  form.elements.aliases.value = (kw.aliases ?? []).join(", ");
  form.elements.ticker.value = kw.ticker ?? row.ticker ?? "";
  form.elements.exclude.value = kw.exclude ?? "";
  const saved = await new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "save"), { once: true });
    dlg.showModal();
    form.elements.aliases.focus();
  });
  if (!saved) return;
  const typed = form.elements.aliases.value.split(/[,;\n]/).filter((a) => a.trim()).length;
  const aliases = parseAliases(form.elements.aliases.value, row.term);
  must(await sb.from("keywords").update({
    aliases, ticker: form.elements.ticker.value.trim().toUpperCase(), exclude: form.elements.exclude.value.trim(),
  }).eq("id", row.id));
  await reloadKeywordList();
  await loadWatchlist();
  const dropped = typed - aliases.length;
  toast(`Saved names for ${row.term}${dropped > 0 ? ` (${dropped} left out: duplicates, the main name, under 2 or over 100 characters, or past 10)` : ""}. They are used from the next run.`);
}

$("#w-export").addEventListener("click", () => {
  const cols = ["company", "other_names", "ticker", "category", "region", "active", `mentions_${watch.days}d`, `previous_${watch.days}d`,
    "stories_last_7d", "usual_week", "activity", "positive", "negative", "top_keywords", "busiest_channel", "last_mention"];
  const slug = (currentList()?.name ?? "all-companies").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  downloadCsv(`watchlist-${slug || "list"}`, cols, visibleWatch().map((r) => [r.term, aliasesOf(r.id).join("; "), r.ticker, r.category, r.region, r.enabled ? "yes" : "no",
    r.mentions, r.previous, watch.activity.get(r.id)?.this_week ?? "", watch.activity.get(r.id)?.usual_week ?? "",
    watch.activity.get(r.id)?.level ?? "", r.positive, r.negative, (r.keywords ?? []).map((k) => `${k.term} (${k.n})`).join("; "), r.top_source ? sourceLabel(r.top_source) : "", r.last_mention_at ?? ""]));
});

// Per-list schedule and email digest.
const auto = { mode: "off", listId: null, email: null };
const isEmail = (s) => /^[^@,\s]+@[^@,\s]+\.[a-z]{2,}$/i.test(s);

function renderAutoForm() {
  const l = currentList();
  $("#wl-auto").hidden = !l;
  if (!l) return;
  const f = $("#wl-auto-form").elements;
  if (auto.listId !== l.id) { // a different list: load its saved values (keep edits while the same list is open)
    auto.listId = l.id;
    auto.mode = l.schedule_mode ?? "off";
    f.interval_minutes.value = String(l.interval_minutes ?? 1440);
    if (!f.interval_minutes.value) f.interval_minutes.value = "1440";
    f.daily_times.value = (l.daily_times ?? ["08:00"]).join(", ");
    const zones = Intl.supportedValuesOf?.("timeZone") ?? ["UTC", "America/Vancouver", "America/Toronto", "America/New_York", "Asia/Kolkata"];
    const tz = l.schedule_mode !== "daily" && (l.timezone ?? "UTC") === "UTC" ? browserTz : l.timezone;
    $("#wl-tz").innerHTML = [...new Set(["UTC", tz, browserTz, ...zones])]
      .map((z) => `<option value="${esc(z)}">${esc(z.replace(/_/g, " "))}${z === browserTz ? " (this device)" : ""}</option>`).join("");
    f.timezone.value = tz;
    f.email_to.value = (l.email_to ?? []).join(", ");
  }
  $("#wl-auto-name").textContent = `"${l.name}"`;
  $$("#wl-sched-mode button").forEach((b) => {
    b.classList.toggle("on", b.dataset.mode === auto.mode);
    b.setAttribute("aria-checked", String(b.dataset.mode === auto.mode));
  });
  $$("[data-wl-mode]").forEach((el) => (el.hidden = el.dataset.wlMode !== auto.mode));
  renderAutoNext();
  renderEmailStatus();
  $("#wl-last-email").textContent = l.last_email_at
    ? `Last emailed ${new Date(l.last_email_at).toLocaleString()} (${timeAgo(l.last_email_at)}).`
    : "This list hasn't emailed yet; \"New since the last email\" covers the last 7 days.";
}

function autoDraft() {
  const f = $("#wl-auto-form").elements;
  const times = [...new Set(f.daily_times.value.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean)
    .map((t) => (/^\d:\d\d$/.test(t) ? `0${t}` : t)))].sort();
  return {
    schedule_mode: auto.mode,
    interval_minutes: Number(f.interval_minutes.value) || 1440,
    daily_times: times,
    timezone: f.timezone.value || "UTC",
    email_to: [...new Set(f.email_to.value.split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))],
  };
}

function renderAutoNext() {
  const l = currentList();
  if (!l) return;
  const d = autoDraft();
  const lastCron = state.runs.find((r) => r.watchlist_id === l.id && r.trigger === "cron");
  const next = d.schedule_mode === "off" ? null : nextScheduledRun(
    { ...d, daily_times: d.daily_times.filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) },
    lastCron ? new Date(lastCron.started_at) : null);
  const desc = d.schedule_mode === "off" ? "No automatic runs for this list. Use Run this watchlist to collect."
    : d.schedule_mode === "interval" ? `Runs every ${$("#wl-auto-form").elements.interval_minutes.selectedOptions[0]?.textContent}.`
    : `Runs daily at ${d.daily_times.join(", ") || "?"} (${d.timezone.replace(/_/g, " ")}).`;
  const paused = !l.enabled && d.schedule_mode !== "off" ? " This list is paused, so it won't run on its schedule until you make it active." : "";
  $("#wl-next").textContent = desc + (next && !paused ? ` Next run ${next <= new Date() ? "within 5 minutes" : formatWhen(next)}.` : "") + paused;
}

async function loadEmailStatus() {
  try {
    auto.email = await invoke({ action: "email_status" });
  } catch (err) {
    auto.email = { error: err.message };
  }
  renderEmailStatus();
}
function renderEmailStatus() {
  const el = $("#wl-email-status");
  const e = auto.email;
  if (!e) { el.textContent = ""; return; }
  el.innerHTML = e.error ? `<span class="pill warn" title="${esc(e.error)}">Email status unavailable</span>`
    : e.configured ? `<span class="pill ok">Email on · sends from ${esc(e.sender)}</span>`
    : `<span class="pill warn">Email not set up yet</span> <button type="button" class="link" data-goto-email>Set up email</button>`;
  $("[data-goto-email]", el)?.addEventListener("click", () => {
    $$(".tab").find((t) => t.dataset.view === "settings").click();
    setTimeout(() => $("#email-card").scrollIntoView({ behavior: "smooth", block: "start" }), 300);
  });
}

$("#wl-sched-mode").addEventListener("click", (e) => {
  const mode = e.target.closest("[data-mode]")?.dataset.mode;
  if (mode) { auto.mode = mode; renderAutoForm(); }
});
$("#wl-auto-form").addEventListener("input", renderAutoNext);
$("#wl-auto-form").addEventListener("change", renderAutoNext);

async function saveAuto() {
  const l = currentList();
  if (!l) return null;
  const d = autoDraft();
  const badTime = d.daily_times.find((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t));
  if (badTime) throw new AppError(`"${badTime}" isn't a time. Use 24-hour HH:MM, e.g. 08:00 or 17:30.`);
  if (d.schedule_mode === "daily" && !d.daily_times.length) throw new AppError("Add at least one time of day, e.g. 08:00.");
  if (d.daily_times.length > 24) throw new AppError("Up to 24 times a day.");
  const badEmail = d.email_to.find((x) => !isEmail(x));
  if (badEmail) throw new AppError(`"${badEmail}" doesn't look like an email address.`);
  if (d.email_to.length > 50) throw new AppError("Up to 50 recipients per list.");
  const patch = { ...d, daily_times: d.daily_times.length ? d.daily_times : ["08:00"] };
  must(await sb.from("watchlists").update(patch).eq("id", l.id));
  Object.assign(l, patch);
  return l;
}

$("#wl-auto-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const l = await saveAuto();
  if (!l) return;
  $("#wl-auto-form").elements.email_to.value = l.email_to.join(", ");
  $("#wl-auto-form").elements.daily_times.value = l.daily_times.join(", ");
  renderAutoNext();
  $("#wl-auto-msg").textContent = "Saved.";
  setTimeout(() => ($("#wl-auto-msg").textContent = ""), 2500);
  if (l.schedule_mode !== "off" && !(await sb.rpc("scheduler_status")).data?.job_active) {
    toast("Saved. Note: the scheduler isn't running; turn it on in Settings > Schedule.");
  }
}, "save the list's schedule and email"));

$("#wl-test-email").addEventListener("click", guard(async () => {
  const btn = $("#wl-test-email");
  btn.disabled = true;
  try {
    const l = await saveAuto();
    if (!l) return;
    if (!l.email_to.length) throw new AppError("Add at least one recipient first.");
    const r = await invoke({ action: "test_email", watchlist_id: l.id });
    toast(`Test email sent to ${r.to.join(", ")} (${r.stories} stor${r.stories === 1 ? "y" : "ies"} from the last 7 days)`);
  } finally {
    btn.disabled = false;
  }
}, "send the test email"));

$("#wl-send-now").addEventListener("click", guard(async () => {
  const l = await saveAuto();
  if (!l) return;
  if (!l.email_to.length) throw new AppError("Add at least one recipient above first.");
  const period = $("#wl-send-period").value;
  const label = $("#wl-send-period").selectedOptions[0].textContent.toLowerCase();
  if (!confirm(`Email "${l.name}" stories (${label}) to:\n\n${l.email_to.join("\n")}`)) return;
  try {
    const r = await invoke({ action: "send_email", watchlist_id: l.id, period });
    l.last_email_at = new Date().toISOString();
    renderAutoForm();
    toast(`Email sent to ${r.to.length} recipient${r.to.length === 1 ? "" : "s"}: ${r.stories} stor${r.stories === 1 ? "y" : "ies"} ${r.period}`);
  } catch (err) {
    if (err.details?.response?.empty) { toast(err.message); return; } // nothing new: not an error
    throw err;
  }
}, "send the watchlist email"));

// Per-list brief written by Claude: days, time, time zone and its own recipients.
const brief = { listId: null };
const WEEKDAY_NAMES = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const parseEmails = (v) => [...new Set(v.split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))];
const weekdayBoxes = () => [...document.querySelectorAll("#wl-brief-form input[name=brief_weekdays]")];

function renderBriefForm() {
  const l = currentList();
  $("#wl-brief").hidden = !l || !briefReady;
  if (!l || !briefReady) return;
  const f = $("#wl-brief-form").elements;
  if (brief.listId !== l.id) { // a different list: load its saved values (keep edits while the same list is open)
    brief.listId = l.id;
    f.brief_enabled.checked = Boolean(l.brief_enabled);
    const days = new Set(l.brief_weekdays ?? [1]);
    for (const c of weekdayBoxes()) c.checked = days.has(Number(c.value));
    f.brief_time.value = l.brief_time ?? "08:00";
    const zones = Intl.supportedValuesOf?.("timeZone") ?? ["UTC", "America/Vancouver", "America/Toronto", "America/New_York", "Asia/Kolkata"];
    const tz = !l.brief_enabled && (l.brief_timezone ?? "UTC") === "UTC" ? browserTz : l.brief_timezone;
    $("#wl-brief-tz").innerHTML = [...new Set(["UTC", tz, browserTz, ...zones])]
      .map((z) => `<option value="${esc(z)}">${esc(z.replace(/_/g, " "))}${z === browserTz ? " (this device)" : ""}</option>`).join("");
    f.brief_timezone.value = tz;
    f.brief_to.value = (l.brief_to ?? []).join(", ");
  }
  $("#wl-brief-name").textContent = `"${l.name}"`;
  renderBriefNext();
  $("#wl-brief-last").textContent = [
    l.brief_last_sent_at ? `Last brief sent ${new Date(l.brief_last_sent_at).toLocaleString()} (${timeAgo(l.brief_last_sent_at)}).` : "No brief sent yet.",
    l.brief_status && !l.brief_status.startsWith("Sent") ? `Last attempt: ${l.brief_status}` : "",
  ].filter(Boolean).join(" ");
}

function briefDraft() {
  const f = $("#wl-brief-form").elements;
  return {
    brief_enabled: f.brief_enabled.checked,
    brief_weekdays: weekdayBoxes().filter((c) => c.checked).map((c) => Number(c.value)),
    brief_time: f.brief_time.value,
    brief_timezone: f.brief_timezone.value || "UTC",
    brief_to: parseEmails(f.brief_to.value),
  };
}

const isTime = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);

function renderBriefNext() {
  const l = currentList();
  if (!l || !briefReady) return;
  const d = briefDraft();
  const days = d.brief_weekdays.length === 7 ? "every day" : d.brief_weekdays.length
    ? `every ${d.brief_weekdays.map((n) => WEEKDAY_NAMES[n]).join(", ").replace(/, ([^,]*)$/, " and $1")}` : "";
  let text;
  if (!d.brief_enabled) text = "Scheduled briefs are off. You can still send one now.";
  else if (!days || !isTime(d.brief_time)) text = "Choose at least one day and a time.";
  else {
    const next = nextScheduledRun({ schedule_mode: "daily", daily_times: [d.brief_time], timezone: d.brief_timezone, weekdays: d.brief_weekdays },
      l.brief_last_sent_at ? new Date(l.brief_last_sent_at) : null);
    text = `Sends ${days} at ${d.brief_time} (${d.brief_timezone.replace(/_/g, " ")}).` +
      (!l.enabled ? " This list is paused, so no brief is sent until you make it active."
        : next ? ` Next brief ${next <= new Date() ? "within 5 minutes" : formatWhen(next)}.` : "");
  }
  $("#wl-brief-next").textContent = text;
}

async function saveBrief() {
  const l = currentList();
  if (!l) return null;
  const d = briefDraft();
  if (!isTime(d.brief_time)) throw new AppError("Choose a time for the brief, e.g. 08:00.");
  if (!d.brief_weekdays.length) throw new AppError("Choose at least one day to send the brief.");
  const bad = d.brief_to.find((x) => !isEmail(x));
  if (bad) throw new AppError(`"${bad}" doesn't look like an email address.`);
  if (d.brief_to.length > 50) throw new AppError("Up to 50 brief recipients per list.");
  if (d.brief_enabled && !d.brief_to.length) throw new AppError("Add at least one recipient before turning the brief on.");
  must(await sb.from("watchlists").update(d).eq("id", l.id));
  Object.assign(l, d);
  return l;
}

$("#wl-brief-form").addEventListener("input", renderBriefNext);
$("#wl-brief-form").addEventListener("change", renderBriefNext);
$("#wl-brief-copy").addEventListener("click", () => {
  const f = $("#wl-brief-form").elements;
  const emails = parseEmails($("#wl-auto-form").elements.email_to.value);
  if (!emails.length) { toast("The email above has no recipients yet."); return; }
  f.brief_to.value = [...new Set([...parseEmails(f.brief_to.value), ...emails])].join(", ");
});

$("#wl-brief-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const l = await saveBrief();
  if (!l) return;
  $("#wl-brief-form").elements.brief_to.value = l.brief_to.join(", ");
  renderBriefForm();
  $("#wl-brief-msg").textContent = "Saved.";
  setTimeout(() => ($("#wl-brief-msg").textContent = ""), 2500);
  if (l.brief_enabled && !(await sb.rpc("scheduler_status")).data?.job_active) {
    toast("Saved. Note: the scheduler isn't running, so briefs won't go out on schedule; turn it on in Settings > Schedule.");
  }
}, "save the brief settings"));

const briefToast = (r, test) => `${test ? "Test brief" : "Brief"} sent to ${r.to.length} recipient${r.to.length === 1 ? "" : "s"}: ` +
  `${r.stories} stor${r.stories === 1 ? "y" : "ies"}, ${r.deals} deal${r.deals === 1 ? "" : "s"} (${r.period})` +
  (r.ai || !r.stories ? "" : `. Claude's summary wasn't included: ${r.ai_error || "AI is off"}`);

$("#wl-brief-test").addEventListener("click", guard(async () => {
  const l = await saveBrief();
  if (!l) return;
  if (!l.brief_to.length) throw new AppError("Add at least one brief recipient first.");
  toast("Claude is writing the test brief; this can take up to a minute.");
  toast(briefToast(await invoke({ action: "send_brief", watchlist_id: l.id, test: true }), true));
}, "send the test brief"));

$("#wl-brief-now").addEventListener("click", guard(async () => {
  const l = await saveBrief();
  if (!l) return;
  if (!l.brief_to.length) throw new AppError("Add at least one brief recipient first.");
  if (!confirm(`Send the "${l.name}" brief now (stories since the last brief) to:\n\n${l.brief_to.join("\n")}`)) return;
  toast("Claude is writing the brief; this can take up to a minute.");
  const r = await invoke({ action: "send_brief", watchlist_id: l.id });
  l.brief_last_sent_at = new Date().toISOString();
  l.brief_status = "";
  renderBriefForm();
  toast(briefToast(r, false));
}, "send the brief"));

// Choose, create, rename, delete and run named watchlists.
function chooseList(id) {
  watch.listId = id;
  localStorage.setItem("forecaster.watchlist", id);
  renderListPickers();
}
$("#wl-select").addEventListener("change", guard(async (e) => {
  chooseList(e.target.value);
  await loadWatchlist();
}, "open the watchlist"));
$("#f-watchlist").addEventListener("change", guard(async (e) => {
  chooseList(e.target.value);
  await refreshDashboard();
}, "filter by watchlist"));
$("#wl-enabled").addEventListener("change", guard(async (e) => {
  const l = currentList();
  if (!l) return;
  must(await sb.from("watchlists").update({ enabled: e.target.checked }).eq("id", l.id));
  l.enabled = e.target.checked;
  renderListPickers();
  toast(l.enabled ? `"${l.name}" is active: scheduled runs collect it` : `"${l.name}" is paused: scheduled runs skip it`);
}, "update the watchlist"));

/** Name dialog for a new or renamed list. Resolves to {name, description, copy} or null if cancelled. */
function listDialog({ title, name = "", description = "", allowCopy = false }) {
  const dlg = $("#wl-dialog"), form = $("#wl-dialog-form");
  const field = (n) => form.elements.namedItem(n);
  $("#wl-dialog-title").textContent = title;
  field("name").value = name;
  field("description").value = description;
  field("copy").checked = false;
  $("#wl-copy-wrap").hidden = !allowCopy;
  dlg.returnValue = "";
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "save"
      ? { name: field("name").value.trim(), description: field("description").value.trim(), copy: field("copy").checked }
      : null), { once: true });
    dlg.showModal();
    field("name").focus();
  });
}
const nameTaken = (res, name) => {
  if (res.error?.code === "23505") throw new AppError(`There is already a watchlist called "${name}". Choose another name.`, res.error);
  return must(res);
};

$("#wl-new").addEventListener("click", guard(async () => {
  const v = await listDialog({ title: "New watchlist", allowCopy: watch.rows.length > 0 });
  if (!v?.name) return;
  const copyIds = v.copy ? visibleWatch().map((r) => r.id) : [];
  const created = nameTaken(await sb.from("watchlists").insert({ name: v.name, description: v.description }).select("id").single(), v.name);
  if (copyIds.length) {
    must(await sb.from("watchlist_companies").insert(copyIds.map((keyword_id) => ({ watchlist_id: created.id, keyword_id }))));
  }
  watch.listId = String(created.id);
  localStorage.setItem("forecaster.watchlist", watch.listId);
  await loadWatchlist();
  toast(`Watchlist "${v.name}" created${copyIds.length ? ` with ${copyIds.length} companies` : ". Add companies below"}.`);
}, "create the watchlist"));

$("#wl-rename").addEventListener("click", guard(async () => {
  const l = currentList();
  if (!l) return;
  const v = await listDialog({ title: "Rename watchlist", name: l.name, description: l.description });
  if (!v?.name) return;
  nameTaken(await sb.from("watchlists").update({ name: v.name, description: v.description }).eq("id", l.id), v.name);
  await loadWatchlist();
  toast("Watchlist renamed");
}, "rename the watchlist"));

$("#wl-delete").addEventListener("click", guard(async () => {
  const l = currentList();
  if (!l || !confirm(`Delete the watchlist "${l.name}"?\n\nIts companies stay tracked, with their mentions, and stay on any other lists.`)) return;
  must(await sb.from("watchlists").delete().eq("id", l.id));
  watch.listId = null;
  if (watch.defaultId === String(l.id)) watch.defaultId = null; // the database clears it too
  localStorage.removeItem("forecaster.watchlist");
  await loadWatchlist();
  toast(`Watchlist "${l.name}" deleted`);
}, "delete the watchlist"));

$("#wl-run").addEventListener("click", guard(async () => {
  const l = currentList();
  await startRun(null, l?.id);
}, "start a collection run"));

// ------------------------------------------------------------------ keywords
async function loadKeywords() {
  const [all] = await Promise.all([
    sb.from("keywords").select("*").eq("kind", "topic").order("term").then(must),
    reloadKeywordList(),
  ]);
  const topics = all.filter((k) => k.topic_group !== "event"); // event terms are on the Events tab
  // Company mentions that contain each keyword (mentions.matched).
  const counts = await Promise.all(topics.map((k) =>
    sb.from("mentions").select("id", { count: "exact", head: true }).contains("matched", [k.term])
      .then(({ count, error }) => (error ? null : count))));
  $("#kw-list").innerHTML = topics.map((k, i) => `
    <tr data-id="${k.id}">
      <td><b>${esc(k.term)}</b></td>
      <td><input class="kw-ex" value="${esc(k.exclude)}" placeholder="none" maxlength="1000" style="width:100%"></td>
      <td class="num">${counts[i] == null ? "–" : fmt.format(counts[i])}</td>
      <td><label class="switch"><input type="checkbox" class="kw-on" ${k.enabled ? "checked" : ""}><span></span></label></td>
      <td><button class="btn danger kw-del">Delete</button></td>
    </tr>`).join("") || `<tr><td colspan="5" class="empty">No keywords yet. Add one above: until then, runs collect nothing.</td></tr>`;
}

$("#kw-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const term = f.get("term").trim();
  if (term.length < 2) throw new Error("Keyword must be at least 2 characters");
  must(await sb.from("keywords").insert({ term, exclude: f.get("exclude").trim() }));
  e.target.reset();
  await loadKeywords();
  clearError();
  toast("Keyword added. Press Run to collect now.");
}, "add the keyword"));

$("#kw-list").addEventListener("change", guard(async (e) => {
  const id = e.target.closest("tr")?.dataset.id;
  if (!id) return;
  if (e.target.classList.contains("kw-on")) must(await sb.from("keywords").update({ enabled: e.target.checked }).eq("id", id));
  if (e.target.classList.contains("kw-ex")) {
    must(await sb.from("keywords").update({ exclude: e.target.value.trim() }).eq("id", id));
    toast("Exclusions saved");
  }
}, "update the keyword"));

$("#kw-list").addEventListener("click", guard(async (e) => {
  const tr = e.target.closest("tr");
  if (!tr?.dataset.id) return;
  if (e.target.classList.contains("kw-del")) {
    if (!confirm(`Delete "${$("b", tr).textContent}" and all of its mentions?`)) return;
    must(await sb.from("keywords").delete().eq("id", tr.dataset.id));
    await loadKeywords();
  }
}, "update the keyword"));

// ------------------------------------------------------------------ events & conferences
// Event terms are topic keywords with topic_group 'event'. Runs collect them like deal keywords (a story must
// name a company and contain an active keyword); this tab lists the company mentions that matched one.
// eventsReady turns false when the database has no topic_group yet (migration 20261215000000 not pushed).
let eventsReady = true;
const ev = { days: 90, offset: 0, pageSize: 50, terms: [], lastDay: null, rows: [] };

/** A Postgres array literal element, so terms with spaces or quotes survive the matched-keyword filters. */
const pgItem = (t) => `"${String(t).replace(/[\\"]/g, (c) => "\\" + c)}"`;

/** All event terms (active or not); null when the database isn't set up for them. */
async function fetchEventTerms() {
  if (!eventsReady) return null;
  const res = await sb.from("keywords").select("id, term, exclude, enabled")
    .eq("kind", "topic").eq("topic_group", "event").order("term");
  if (res.error?.code === "42703") { // no such column
    eventsReady = false;
    console.warn("[Forecaster] Event terms aren't in the database yet.", res.error.message);
    return null;
  }
  return must(res);
}

/** Mentions matching the Events tab filters, or null when the filters can match nothing. */
function eventQuery(select, opts) {
  const term = $("#ev-term").value;
  const terms = term ? [term] : ev.terms.map((t) => t.term);
  if (!terms.length) return null;
  let q = sb.from("mentions").select(select, opts).overlaps("matched", terms.map(pgItem));
  const company = $("#ev-company").value;
  const list = watch.lists.find((l) => String(l.id) === $("#ev-watchlist").value);
  if (company) q = q.eq("keyword_id", Number(company));
  else if (list) {
    if (!list.ids.size) return null;
    q = q.in("keyword_id", [...list.ids]);
  }
  const since = new Date(Date.now() - ev.days * 864e5);
  return q.gte("ts", since.toISOString());
}

/** Every matching mention (up to `cap`), fetched in pages because the API returns at most 1000 rows a call. */
async function fetchAllEvents(select, cap = 10000) {
  const out = [];
  for (let from = 0; from < cap; from += 1000) {
    const q = eventQuery(select);
    if (!q) return out;
    const rows = must(await q.order("ts", { ascending: false }).order("id", { ascending: false }).range(from, from + 999));
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

function fillEventFilters() {
  const wl = $("#ev-watchlist"), co = $("#ev-company"), tm = $("#ev-term");
  const wv = wl.dataset.filled ? wl.value : watch.listId ?? "all", cv = co.value, tv = tm.value;
  wl.innerHTML = `<option value="all">All watchlists</option>` + watch.lists.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join("");
  wl.value = watch.lists.some((l) => String(l.id) === wv) ? wv : "all";
  wl.dataset.filled = "1";
  const list = watch.lists.find((l) => String(l.id) === wl.value);
  co.innerHTML = `<option value="">All companies</option>` + state.keywords
    .filter((k) => k.kind === "company" && (!list || list.ids.has(k.id)))
    .sort((a, b) => byName(a.term, b.term)).map((k) => `<option value="${k.id}">${esc(k.term)}</option>`).join("");
  co.value = [...co.options].some((o) => o.value === cv) ? cv : "";
  tm.innerHTML = `<option value="">Any event term</option>` + ev.terms.map((t) => `<option value="${esc(t.term)}">${esc(t.term)}${t.enabled ? "" : " (paused)"}</option>`).join("");
  tm.value = ev.terms.some((t) => t.term === tv) ? tv : "";
}

async function loadEvents() {
  const terms = await fetchEventTerms();
  $("#ev-setup").hidden = eventsReady;
  $("#ev-recheck").disabled = false;
  for (const id of ["#ev-form button", "#ev-export"]) $(id).disabled = !eventsReady;
  ev.terms = terms ?? [];
  fillEventFilters(); // watchlists and companies are listed even before the event setup is applied
  if (!terms) {
    $("#ev-list").innerHTML = `<li class="empty">Event tracking isn't set up yet.</li>`;
    $("#ev-companies").innerHTML = $("#ev-terms").innerHTML = "";
    $("#ev-more").hidden = true;
    return;
  }
  await Promise.all([loadEventSummary(), loadEventList(false), renderEventTerms()]);
}
const refreshEvents = () => Promise.all([loadEventSummary(), loadEventList(false)]);

async function loadEventSummary() {
  const rows = await fetchAllEvents("keyword_id, matched, ts");
  const eventTerms = new Set(ev.terms.map((t) => t.term.toLowerCase()));
  const byCompany = new Map(), byTerm = new Map();
  const weekAgo = Date.now() - 7 * 864e5;
  let week = 0;
  for (const m of rows) {
    if (new Date(m.ts).getTime() >= weekAgo) week++;
    const c = byCompany.get(m.keyword_id) ?? { n: 0, latest: m.ts, terms: new Map() };
    c.n++;
    if (m.ts > c.latest) c.latest = m.ts;
    for (const t of m.matched ?? []) {
      if (!eventTerms.has(t.toLowerCase())) continue;
      c.terms.set(t, (c.terms.get(t) ?? 0) + 1);
      byTerm.set(t, (byTerm.get(t) ?? 0) + 1);
    }
    byCompany.set(m.keyword_id, c);
  }
  const topTerm = [...byTerm].sort((a, b) => b[1] - a[1])[0];
  $("#ev-t-total").textContent = fmt.format(rows.length);
  $("#ev-t-companies").textContent = fmt.format(byCompany.size);
  $("#ev-t-term").textContent = topTerm ? `${topTerm[0]} (${fmt.format(topTerm[1])})` : "–";
  $("#ev-t-week").textContent = fmt.format(week);
  const companies = [...byCompany].sort((a, b) => b[1].n - a[1].n || (b[1].latest > a[1].latest ? 1 : -1));
  $("#ev-companies").innerHTML = companies.map(([id, c]) => `
    <tr data-id="${id}">
      <td><button type="button" class="link ev-pick" title="Show only this company's event stories">${esc(keywordById(id)?.term ?? `Company #${id}`)}</button></td>
      <td class="num">${fmt.format(c.n)}</td>
      <td>${[...c.terms].sort((a, b) => b[1] - a[1]).map(([t, n]) => `<span class="pill match">${esc(t)} · ${fmt.format(n)}</span>`).join(" ")}</td>
      <td title="${esc(c.latest)}">${timeAgo(c.latest)}</td>
    </tr>`).join("") || `<tr><td colspan="4" class="empty">No event stories in this period. ${ev.terms.some((t) => t.enabled) ? "New terms are collected from the next run." : "Turn on at least one event term below."}</td></tr>`;
}

async function loadEventList(append) {
  if (!append) { ev.offset = 0; ev.lastDay = null; }
  const q = eventQuery("id, title, url, snippet, source, source_name, author, ts, starred, matched, keyword_id, keywords(term)", { count: "exact" });
  const { data: items, count } = q
    ? must(await q.order("ts", { ascending: false }).order("id", { ascending: false }).range(ev.offset, ev.offset + ev.pageSize - 1))
    : { data: [], count: 0 };
  const eventTerms = new Set(ev.terms.map((t) => t.term.toLowerCase()));
  const html = items.map((m) => {
    const day = dayKey(m.ts);
    const head = day !== ev.lastDay ? `<li class="day-head">${esc(dayLabel(m.ts))}</li>` : "";
    ev.lastDay = day;
    const href = /^https?:\/\//.test(m.url) ? m.url : "#";
    const terms = (m.matched ?? []).filter((t) => eventTerms.has(t.toLowerCase()));
    return head + `<li class="mention" data-id="${m.id}">
      <div>
        <a class="m-title" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(m.title)}</a>
        <div class="m-meta">
          <span class="pill kw">${esc(m.keywords?.term)}</span>
          ${terms.map((t) => `<span class="pill match" title="Event term in this story">${esc(t)}</span>`).join("")}
          <b>${esc(sourceLabel(m.source))}</b>
          ${m.source_name && m.source_name !== sourceLabel(m.source) ? `<span>${esc(m.source_name)}</span>` : ""}
          ${m.author ? `<span>${esc(m.author)}</span>` : ""}
          <span title="${esc(m.ts)}">${timeAgo(m.ts)}</span>
        </div>
        ${m.snippet && m.snippet !== m.title ? `<p class="m-snippet">${esc(m.snippet)}</p>` : ""}
      </div>
      <div class="m-actions">
        <button class="icon-btn star ${m.starred ? "on" : ""}" title="Star">${m.starred ? "★ Starred" : "☆ Star"}</button>
      </div>
    </li>`;
  }).join("");
  const list = $("#ev-list");
  list.innerHTML = append ? list.innerHTML + html
    : html || `<li class="empty">No event stories match these filters.</li>`;
  ev.offset += items.length;
  $("#ev-count").textContent = `(${fmt.format(count ?? 0)})`;
  $("#ev-more").hidden = ev.offset >= (count ?? 0);
}

async function renderEventTerms() {
  const counts = await Promise.all(ev.terms.map((t) =>
    sb.from("mentions").select("id", { count: "exact", head: true }).contains("matched", [pgItem(t.term)])
      .then(({ count, error }) => (error ? null : count))));
  $("#ev-terms").innerHTML = ev.terms.map((t, i) => `
    <tr data-id="${t.id}">
      <td><b>${esc(t.term)}</b></td>
      <td><input class="ev-ex" value="${esc(t.exclude)}" placeholder="none" maxlength="1000" style="width:100%"></td>
      <td class="num">${counts[i] == null ? "–" : fmt.format(counts[i])}</td>
      <td><label class="switch"><input type="checkbox" class="ev-on" ${t.enabled ? "checked" : ""}><span></span></label></td>
      <td><button class="btn danger ev-del">Delete</button></td>
    </tr>`).join("") || `<tr><td colspan="5" class="empty">No event terms yet. Add one above, e.g. conference or summit.</td></tr>`;
}

$("#ev-recheck").addEventListener("click", guard(async () => {
  eventsReady = true; // try the database again
  await loadEvents();
  if (eventsReady) {
    await reloadKeywordList();
    toast("Event tracking is set up. Event terms are collected from the next run.");
  } else toast("Still not set up: the Events update hasn't been applied to the database yet.");
}, "check the event tracking setup"));

$("#ev-days").addEventListener("click", guard(async (e) => {
  const b = e.target.closest("button[data-days]");
  if (!b) return;
  ev.days = Number(b.dataset.days);
  $$("#ev-days button").forEach((x) => x.classList.toggle("on", x === b));
  await refreshEvents();
}, "filter the event stories"));
$("#ev-watchlist").addEventListener("change", guard(async () => {
  fillEventFilters();
  await refreshEvents();
}, "filter the event stories"));
for (const id of ["#ev-company", "#ev-term"]) $(id).addEventListener("change", guard(refreshEvents, "filter the event stories"));
$("#ev-more").addEventListener("click", guard(() => loadEventList(true), "load more event stories"));

$("#ev-companies").addEventListener("click", guard(async (e) => {
  if (!e.target.closest(".ev-pick")) return;
  const id = e.target.closest("tr").dataset.id;
  if (![...$("#ev-company").options].some((o) => o.value === id)) { // not on the chosen watchlist
    $("#ev-watchlist").value = "all";
    fillEventFilters();
  }
  $("#ev-company").value = id;
  await refreshEvents();
  $("#ev-list").scrollIntoView({ behavior: "smooth", block: "start" });
}, "show the company's event stories"));

$("#ev-list").addEventListener("click", guard(async (e) => {
  const btn = e.target.closest(".star");
  if (!btn) return;
  const on = !btn.classList.contains("on");
  must(await sb.from("mentions").update({ starred: on }).eq("id", Number(btn.closest("li").dataset.id)));
  btn.classList.toggle("on", on);
  btn.textContent = on ? "★ Starred" : "☆ Star";
}, "star the story"));

$("#ev-export").addEventListener("click", guard(async () => {
  const rows = await fetchAllEvents("ts, title, url, snippet, source, source_name, matched, keywords(term)", 5000);
  if (!rows.length) { toast("No event stories to export for these filters"); return; }
  const eventTerms = new Set(ev.terms.map((t) => t.term.toLowerCase()));
  downloadCsv("forecaster-events", ["Date", "Company", "Event terms", "Headline", "Channel", "Outlet", "Link", "Snippet"],
    rows.map((m) => [m.ts, m.keywords?.term, (m.matched ?? []).filter((t) => eventTerms.has(t.toLowerCase())).join("; "),
      m.title, sourceLabel(m.source), m.source_name, m.url, m.snippet]));
}, "export the event stories"));

$("#ev-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const term = f.get("term").trim();
  if (term.length < 2) throw new Error("The event term must be at least 2 characters");
  const res = await sb.from("keywords").insert({ term, exclude: f.get("exclude").trim(), kind: "topic", topic_group: "event" });
  if (res.error?.code === "23505") throw new Error(`"${term}" is already a keyword or company. Delete it on the Keywords or Watchlist tab first, or pick a different term.`);
  must(res);
  e.target.reset();
  await reloadKeywordList();
  await loadEvents();
  toast("Event term added. It's collected from the next run.");
}, "add the event term"));

$("#ev-terms").addEventListener("change", guard(async (e) => {
  const id = e.target.closest("tr")?.dataset.id;
  if (!id) return;
  if (e.target.classList.contains("ev-on")) {
    must(await sb.from("keywords").update({ enabled: e.target.checked }).eq("id", id));
    ev.terms = (await fetchEventTerms()) ?? [];
    fillEventFilters();
  }
  if (e.target.classList.contains("ev-ex")) {
    must(await sb.from("keywords").update({ exclude: e.target.value.trim() }).eq("id", id));
    toast("Exclusions saved. They apply to stories collected from the next run.");
  }
}, "update the event term"));

$("#ev-terms").addEventListener("click", guard(async (e) => {
  const tr = e.target.closest("tr");
  if (!tr?.dataset.id || !e.target.classList.contains("ev-del")) return;
  if (!confirm(`Delete the event term "${$("b", tr).textContent}"? Stories already collected stay, but no longer show here unless they contain another event term.`)) return;
  must(await sb.from("keywords").delete().eq("id", tr.dataset.id));
  await reloadKeywordList();
  await loadEvents();
}, "delete the event term"));

// ------------------------------------------------------------------ sources & feeds
async function loadCatalogue() {
  try {
    state.sources = await invoke({ action: "sources" });
    state.catalogueError = null;
  } catch (err) {
    state.catalogueError = err.message;
    console.warn("[Forecaster] Could not load channel status from the collect function:", err.message, err.details);
  }
  const box = $("#catalogue-error");
  box.hidden = !state.catalogueError;
  box.textContent = state.catalogueError ? `Channel status unavailable: ${state.catalogueError}` : "";
}

async function loadSources() {
  const [enabled, feeds] = await Promise.all([
    sb.from("sources").select("key, enabled").then(must),
    sb.from("feeds").select("*").order("name").then(must),
    loadCatalogue(),
  ]);
  const on = new Map(enabled.map((r) => [r.key, r.enabled]));
  state.sourceOn = on;
  fillFilterOptions();
  guard(loadHealth, "refresh the channel health")();
  $("#src-list").innerHTML = state.sources.map((s) => `
    <div class="src">
      <div><div class="cat">${esc(s.category)}</div><b>${esc(s.label)}</b>
        ${s.configured ? "" : `<span class="pill warn" title="Set ${esc(s.missing.join(", "))}">needs key</span>`}</div>
      <label class="switch"><input type="checkbox" data-src="${esc(s.key)}" ${on.get(s.key) ? "checked" : ""}><span></span></label>
      <div class="desc">${esc(s.description)}</div>
    </div>`).join("");
  $("#feed-list").innerHTML = feeds.map((f) => `
    <tr data-id="${f.id}">
      <td>${esc(f.name)}</td>
      <td class="url"><a href="${esc(f.url)}" target="_blank" rel="noopener noreferrer">${esc(f.url)}</a></td>
      <td>${f.kind === "rss" ? "RSS feed" : "Web page"}</td>
      <td><label class="switch"><input type="checkbox" class="feed-on" ${f.enabled ? "checked" : ""}><span></span></label></td>
      <td><button class="btn danger feed-del">Delete</button></td>
    </tr>`).join("") || `<tr><td colspan="5" class="empty">No custom websites or feeds yet.</td></tr>`;
}

$("#src-list").addEventListener("change", guard(async (e) => {
  const key = e.target.dataset.src;
  if (key) {
    must(await sb.from("sources").update({ enabled: e.target.checked }).eq("key", key));
    state.sourceOn?.set(key, e.target.checked);
    renderHealth();
  }
}, "switch the channel on or off"));

// ------------------------------------------------------------------ channel health (source_health())
const health = { days: 30, rows: null, missing: false };

async function loadHealth() {
  const { data, error } = await sb.rpc("source_health", { p_days: health.days });
  health.missing = error?.code === "PGRST202";
  if (error && !health.missing) throw error;
  health.rows = data ?? [];
  renderHealth();
}

/** Health of one channel from its source_health() row. Error rate counts failed searches and downloads;
 *  runs from before that was counted fall back to "runs that reported a problem". */
function healthStatus(src, h, enabled) {
  if (!enabled) return { cls: "", text: "Off", tip: "Switched off, so runs skip it." };
  if (src && !src.configured) return { cls: "warn", text: "Needs key", tip: `Set ${src.missing.join(", ")} in the function secrets.` };
  if (!h || (!h.runs && !h.last_ok_at)) return { cls: "", text: "Not run yet", tip: "No run has used this channel yet." };
  if (!h.runs) return { cls: "", text: "Not run lately", tip: `No run used it in the last ${health.days} days.` };
  const rate = h.searches ? h.failed / h.searches : h.runs_with_errors / h.runs;
  const pct = `${Math.round(rate * 100)}%`;
  const tip = h.searches ? `${h.failed} of ${h.searches} searches failed (${pct}).` : `${h.runs_with_errors} of ${h.runs} runs reported a problem.`;
  if (rate >= 0.5) return { cls: "err", text: "Failing", tip };
  if (rate >= 0.1) return { cls: "warn", text: "Some errors", tip };
  return { cls: "ok", text: "Working", tip };
}

function renderHealth() {
  const box = $("#health-msg");
  box.hidden = !health.missing;
  box.textContent = health.missing
    ? "Channel health needs the latest database update. An admin should run npm run db:push (or the GitHub deploy)."
    : "";
  if (!health.rows) return;
  const byKey = new Map(health.rows.map((h) => [h.source, h]));
  const keys = [...state.sources.map((s) => s.key), ...health.rows.map((h) => h.source).filter((k) => !state.sources.some((s) => s.key === k))];
  $("#health-list").innerHTML = keys.map((key) => {
    const src = state.sources.find((s) => s.key === key);
    const h = byKey.get(key);
    const st = healthStatus(src, h, state.sourceOn?.get(key) ?? !!h);
    const failed = !h?.runs ? `<span class="muted">–</span>`
      : h.searches ? `${fmt.format(h.failed)} of ${fmt.format(h.searches)} <span class="muted">(${Math.round((h.failed / h.searches) * 100)}%)</span>`
      : `<span class="muted" title="Older runs didn't count searches">${h.runs_with_errors} of ${h.runs} runs</span>`;
    const lastErr = h?.last_error && h.runs_with_errors
      ? `<div class="small">${esc(h.last_error)}</div><div class="muted small">${timeAgo(h.last_error_at)}</div>`
      : `<span class="muted">None in the last ${health.days} days</span>`;
    const deferred = h?.deferred ? `<div class="muted small" title="Searches left for the next run because time ran out">${fmt.format(h.deferred)} postponed for time</div>` : "";
    return `<tr>
      <td><b>${esc(src?.label ?? key)}</b>${src ? `<div class="muted small">${esc(src.category)}</div>` : ""}</td>
      <td><span class="pill ${st.cls}" title="${esc(st.tip)}">${st.text}</span>${deferred}</td>
      <td>${h?.last_ok_at ? `<span title="${esc(new Date(h.last_ok_at).toLocaleString())}">${timeAgo(h.last_ok_at)}</span>` : `<span class="muted">Never</span>`}</td>
      <td>${failed}</td>
      <td class="problem">${lastErr}</td>
      <td class="num">${fmt.format(h?.stories ?? 0)}</td>
      <td class="num">${fmt.format(h?.mentions ?? 0)}</td>
    </tr>`;
  }).join("") || `<tr><td colspan="7" class="empty">No channels yet.</td></tr>`;
}

$$("#h-days button").forEach((b) => b.addEventListener("click", () => {
  $$("#h-days button").forEach((x) => x.classList.toggle("on", x === b));
  health.days = Number(b.dataset.days);
  guard(loadHealth, "change the channel health period")();
}));

$("#feed-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  if (!/^https?:\/\//.test(f.url)) throw new Error("URL must start with http:// or https://");
  must(await sb.from("feeds").insert({ name: f.name.trim(), url: f.url.trim(), kind: f.kind }));
  e.target.reset();
  await loadSources();
}, "add the feed"));

$("#feed-list").addEventListener("change", guard(async (e) => {
  const id = e.target.closest("tr")?.dataset.id;
  if (id && e.target.classList.contains("feed-on")) must(await sb.from("feeds").update({ enabled: e.target.checked }).eq("id", id));
}, "switch the feed on or off"));
$("#feed-list").addEventListener("click", guard(async (e) => {
  const tr = e.target.closest("tr");
  if (tr?.dataset.id && e.target.classList.contains("feed-del") && confirm("Remove this feed?")) {
    must(await sb.from("feeds").delete().eq("id", tr.dataset.id));
    await loadSources();
  }
}, "remove the feed"));

// ------------------------------------------------------------------ settings, members & runs
async function loadSettings() {
  const [settings, members] = await Promise.all([
    sb.from("app_settings").select("*").eq("id", 1).single().then(must),
    sb.from("members").select("*").order("created_at").then(must),
    loadRuns(),
  ]);
  renderSites().catch((err) => showError(err, "load the list of sites"));
  state.settings = settings;
  renderClaudeDefault();
  const f = $("#settings-form");
  for (const k of ["retention_days", "webhook_url", "allowed_email_domain"]) f.elements[k].value = settings[k];
  $("#settings-fields").disabled = !isAdmin();
  $("#schedule-fields").disabled = !isAdmin();
  fillSchedule(settings);
  loadSchedulerStatus().catch((err) => showError(err, "check the scheduler"));
  loadEmailSettings().catch((err) => showError(err, "load the email settings"));
  loadAiStatus().catch((err) => showError(err, "load the AI sorting status"));
  loadTokens().catch((err) => showError(err, "load your Claude tokens"));
  $$(".admin-only").forEach((el) => (el.hidden = !isAdmin()));
  $(".admin-note").hidden = isAdmin();
  $("#member-list").innerHTML = members.map((m) => `
    <tr data-id="${m.user_id}">
      <td>${esc(m.email)}${m.user_id === state.user.id ? ' <span class="muted">(you)</span>' : ""}</td>
      <td>${esc(m.role)}</td><td>${new Date(m.created_at).toLocaleDateString()}</td>
      <td>${isAdmin() && m.user_id !== state.user.id ? '<button class="btn danger member-del">Remove</button>' : ""}</td>
    </tr>`).join("");
  renderRuns();
}

$("#settings-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  must(await sb.from("app_settings").update({
    retention_days: Number(f.retention_days.value),
    webhook_url: f.webhook_url.value.trim(), allowed_email_domain: f.allowed_email_domain.value.trim().replace(/^@/, ""),
    updated_at: new Date().toISOString(),
  }).eq("id", 1));
  $("#settings-msg").textContent = "Saved.";
  setTimeout(() => ($("#settings-msg").textContent = ""), 2500);
  renderRunStatus();
}, "save settings"));

// ------------------------------------------------------------------ connect Claude (MCP tokens)
// Default watchlist for Claude prompts that don't name one: yours (members.default_watchlist, the ★ on the
// Watchlist tab), else the team's (app_settings.default_watchlist_id, admins), else all companies.
function renderClaudeDefault() {
  const team = state.settings?.default_watchlist_id ? String(state.settings.default_watchlist_id) : null;
  const name = (id) => (id === "all" ? "All companies" : watch.lists.find((l) => String(l.id) === id)?.name ?? null);
  const sel = $("#claude-default-list"), keep = sel.value;
  const tags = (id) => [watch.defaultId === id ? "yours" : "", team === id ? "team" : ""].filter(Boolean).join(", ");
  sel.innerHTML = watch.lists.map((l) => {
    const t = tags(String(l.id));
    return `<option value="${l.id}">${esc(l.name)}${t ? ` (default: ${t})` : ""}</option>`;
  }).join("") + `<option value="all">All companies${tags("all") ? ` (default: ${tags("all")})` : ""}</option>`;
  sel.value = keep && [...sel.options].some((o) => o.value === keep) ? keep : watch.defaultId ?? team ?? "all";
  const mine = name(watch.defaultId), teamName = name(team);
  $("#claude-default-help").textContent = mine
    ? `Claude uses your default, "${mine}", when you don't name a watchlist.${teamName ? ` The team default is "${teamName}".` : ""}`
    : teamName
      ? `You have no default, so Claude uses the team default, "${teamName}", when you don't name a watchlist.`
      : `No default is set, so Claude uses the first watchlist${watch.lists[0] ? `, "${watch.lists[0].name}"` : ""}, when you don't name one.`;
  $("#claude-default-mine").textContent = watch.defaultId && watch.defaultId === sel.value ? "Clear my default" : "Use as my default";
  $("#claude-default-team").textContent = team && team === sel.value ? "Clear team default" : "Use as team default";
}
$("#claude-default-list").addEventListener("change", renderClaudeDefault);
$("#claude-default-mine").addEventListener("click", guard(async () => {
  const v = $("#claude-default-list").value;
  const clear = watch.defaultId === v;
  await setDefaultList(clear ? null : v);
  renderClaudeDefault();
  toast(clear ? "Your default watchlist is cleared." : `Your default watchlist is now "${$("#claude-default-list").selectedOptions[0].text.replace(/ \(default.*\)$/, "")}".`);
}, "save your default watchlist"));
$("#claude-default-team").addEventListener("click", guard(async () => {
  const v = $("#claude-default-list").value;
  const current = state.settings?.default_watchlist_id ? String(state.settings.default_watchlist_id) : null;
  const next = v === "all" || current === v ? null : Number(v);
  must(await sb.from("app_settings").update({ default_watchlist_id: next, updated_at: new Date().toISOString() }).eq("id", 1));
  state.settings.default_watchlist_id = next;
  renderClaudeDefault();
  toast(next ? `Team default watchlist: "${watch.lists.find((l) => l.id === next)?.name}". Claude uses it for anyone without their own default.`
    : "Team default cleared: without their own default, people get all companies.");
}, "save the team default watchlist"));

const mcpUrl = () => `${cfg.supabaseUrl.replace(/\/$/, "")}/functions/v1/mcp`;

async function loadTokens() {
  const query = (cols) => sb.from("api_tokens").select(cols).eq("user_id", state.user.id).order("created_at", { ascending: false });
  let res = await query("id, name, prefix, kind, created_at, last_used_at, revoked_at");
  if (res.error?.code === "42703") res = await query("id, name, prefix, created_at, last_used_at, revoked_at"); // before migration 0016
  const rows = must(res);
  $("#token-list").innerHTML = rows.map((t) => `
    <tr data-id="${t.id}" class="${t.revoked_at ? "revoked" : ""}">
      <td><b>${esc(t.name)}</b>${t.kind === "github" ? ' <span class="pill">GitHub Action</span>' : ""}<div class="muted small"><code>${esc(t.prefix)}…</code></div></td>
      <td>${new Date(t.created_at).toLocaleDateString()}</td>
      <td>${t.revoked_at ? `Revoked ${new Date(t.revoked_at).toLocaleDateString()}` : t.last_used_at ? timeAgo(t.last_used_at) : '<span class="muted">Never</span>'}</td>
      <td>${t.revoked_at ? "" : '<button class="btn danger token-revoke">Revoke</button>'}</td>
    </tr>`).join("") || `<tr><td colspan="4" class="empty">No tokens yet.</td></tr>`;
  $("#mcp-url").textContent = mcpUrl();
}

$("#token-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const name = form.get("name").trim();
  const kind = isAdmin() ? form.get("kind") ?? "personal" : "personal";
  if (!name) throw new AppError("Give the token a name, e.g. the computer it's for.");
  const t = must(await sb.rpc("create_api_token", kind === "github" ? { p_name: name, p_kind: kind } : { p_name: name }));
  e.target.reset();
  const url = mcpUrl();
  $("#token-value").textContent = t.token;
  $("#token-personal-help").hidden = kind === "github";
  $("#token-github-help").hidden = kind !== "github";
  $("#token-gh-url").textContent = url;
  $("#token-cmd-code").textContent = `claude mcp add --transport http restack-forecaster ${url} --header "Authorization: Bearer ${t.token}"`;
  $("#token-cmd-desktop").textContent = JSON.stringify({
    "restack-forecaster": {
      command: "npx",
      args: ["-y", "mcp-remote", url, "--header", "Authorization:${FORECASTER_AUTH}"],
      env: { FORECASTER_AUTH: `Bearer ${t.token}` },
    },
  }, null, 2);
  $("#token-new").hidden = false;
  await loadTokens();
}, "create the token"));

$("#token-list").addEventListener("click", guard(async (e) => {
  const tr = e.target.closest("tr");
  if (!tr?.dataset.id || !e.target.classList.contains("token-revoke")) return;
  if (!confirm("Revoke this token? Claude connections using it stop working immediately.")) return;
  must(await sb.rpc("revoke_api_token", { p_id: Number(tr.dataset.id) }));
  $("#token-new").hidden = true;
  await loadTokens();
  toast("Token revoked");
}, "revoke the token"));

$("#claude-card").addEventListener("click", async (e) => {
  const id = e.target.dataset?.copy;
  if (!id) return;
  try {
    await navigator.clipboard.writeText($(`#${id}`).textContent);
    toast("Copied");
  } catch {
    toast("Couldn't copy automatically; select the text and copy it.");
  }
});

// ------------------------------------------------------------------ AI sorting (Claude)
const AI_MAX_AGE_DAYS = 30; // stories_to_triage() skips stories last seen longer ago than this
const SORT_POLL_MS = 4000;
const SORT_SILENT_MS = 4 * 60_000; // no progress for this long: the function was probably stopped

const plural = (n, one, many) => `${fmt.format(n)} ${n === 1 ? one : many}`;
const storiesN = (n) => plural(n, "story", "stories");

/** Stories Claude can still sort, stories too old for it, and recent mentions not in a story yet. */
async function aiCounts() {
  const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const pending = () => sb.from("stories").select("id", { count: "exact", head: true }).eq("triage_status", "pending");
  const n = (q) => q.then((res) => must(res).count ?? 0);
  const [waiting, old, ungrouped] = await Promise.all([
    n(pending().gt("last_seen_at", ago(AI_MAX_AGE_DAYS))),
    n(pending().lte("last_seen_at", ago(AI_MAX_AGE_DAYS))),
    n(sb.from("mentions").select("id", { count: "exact", head: true }).is("story_id", null).gte("ts", ago(7))),
  ]);
  return { waiting, old, ungrouped };
}

async function loadAiStatus() {
  const [st, counts] = await Promise.all([
    invoke({ action: "ai_status" }).catch((err) => ({ error: err.message })),
    aiCounts(),
  ]);
  $("#ai-state").innerHTML = st.error ? `<span class="pill warn" title="${esc(st.error)}">Status unavailable</span>`
    : st.configured ? `<span class="pill ok">On · ${esc(st.model)}</span>`
    : `<span class="pill warn">Off</span>`;
  $("#ai-detail").textContent = [
    st.error || st.configured ? "" : "Stories are still grouped, but Claude doesn't sort them until an admin sets the ANTHROPIC_API_KEY function secret (see the README).",
    counts.waiting ? `${storiesN(counts.waiting)} waiting to be sorted. Until then they still show on the dashboard and in email digests.` : "",
    counts.ungrouped ? `${plural(counts.ungrouped, "mention", "mentions")} from the last 7 days not grouped into a story yet.` : "",
    !counts.waiting && !counts.ungrouped ? "Everything is up to date." : "",
    counts.old ? `${plural(counts.old, "older story was", "older stories were")} published more than ${AI_MAX_AGE_DAYS} days ago. Claude only sorts recent news, so ${counts.old === 1 ? "it stays" : "they stay"} unsorted.` : "",
    st.last_error ? `Last story Claude couldn't sort: ${st.last_error}` : "",
  ].filter(Boolean).join(" ");
}

/** Progress on the card. tone: "" (working), "ok", "warn". done/total fill the bar; without them it just moves. */
function sortProgress(text, { tone = "", done = 0, total = 0 } = {}) {
  const box = $("#ai-progress");
  const bar = $("progress", box);
  box.hidden = false;
  box.className = `ai-progress ${tone}`;
  if ($("#ai-progress-text").textContent !== text) $("#ai-progress-text").textContent = text; // announce changes only
  bar.hidden = Boolean(tone);
  if (done && total) { bar.max = total; bar.value = done; } else bar.removeAttribute("value");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Retry a read a few times, so a brief network drop doesn't end the progress display. */
async function patiently(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (err) {
      if (i >= 3) throw err;
      await sleep(SORT_POLL_MS);
    }
  }
}
const runningRun = () => patiently(async () =>
  must(await sb.from("runs").select("id, started_at").eq("status", "running").limit(1))[0] ?? null);

/** Wait for a collection run to finish. False if it looks dead: the collect function clears it when sorting starts. */
async function waitForRun() {
  for (let run; (run = await runningRun()); await sleep(SORT_POLL_MS)) {
    if (isDeadRun({ ...run, status: "running" })) return false;
    sortProgress(`Waiting for a collection run to finish (started ${timeAgo(run.started_at)}). Sorting starts by itself after that, so keep this page open.`);
  }
  return true;
}

/** Sort now, showing each step on the card. A run in progress is waited for, not reported as an error. */
async function sortStories() {
  const lastLog = () => patiently(async () =>
    must(await sb.from("logs").select("id").order("id", { ascending: false }).limit(1))[0]?.id ?? 0);
  let since, started;
  while (!started) {
    const dead = !(await waitForRun());
    const blocked = () => sortProgress("The last collection run stopped without finishing and is blocking sorting. Press Run now at the top of the page: that clears it, and the new run also sorts stories.", { tone: "warn" });
    const c = await patiently(aiCounts);
    if (!c.waiting && !c.ungrouped) return sortProgress("Nothing left to sort: everything is up to date.", { tone: "ok" });
    sortProgress("Starting…");
    since = await lastLog();
    try {
      started = await invoke({ action: "organize", days: 7 });
    } catch (err) {
      if (err.details?.status !== 409) throw err;
      if (dead) return blocked(); // a collect function deployed before it cleared dead runs itself
      // 409: a run started in the meantime, so wait for it
      await sleep(SORT_POLL_MS);
    }
  }

  // The function saves its log entries in one go when it finishes; they carry no run id.
  let total = 0, before = -1, changedAt = Date.now();
  for (;;) {
    const entries = await patiently(async () => must(await sb.from("logs").select("level, source, message, details")
      .gt("id", since).is("run_id", null).in("source", ["ai", "stories"]).order("id")));
    if (entries.length) return finishSort(started.ai, entries);
    const { waiting } = await patiently(aiCounts);
    if (waiting !== before) { before = waiting; changedAt = Date.now(); }
    total = Math.max(total, waiting);
    const done = total - waiting;
    sortProgress(!started.ai || !total ? "Grouping mentions into stories…"
      : done ? `Sorted ${fmt.format(done)} of ${storiesN(total)}…`
      : `Claude is reading ${storiesN(total)}. The count moves in batches.`, { done, total });
    if (Date.now() - changedAt > SORT_SILENT_MS) {
      return sortProgress(`Sorting stopped before it finished${done ? `, after ${storiesN(done)}` : ""}. Click the button to continue.`, { tone: "warn" });
    }
    await sleep(SORT_POLL_MS);
  }
}

function finishSort(ai, entries) {
  const failure = entries.find((e) => e.level === "error");
  const r = entries.findLast((e) => e.source === "ai" && typeof e.details?.sorted === "number")?.details;
  if (failure) return sortProgress("Sorting ran into a problem and stopped. Try again; if it keeps happening, an admin can check the Logs tab.", { tone: "warn" });
  if (!ai) return sortProgress("Mentions are grouped into stories. Claude sorting is off, so they weren't sorted.", { tone: "warn" });
  if (!r) return sortProgress("Done. There were no stories for Claude to sort.", { tone: "ok" });
  const text = [
    `Claude sorted ${storiesN(r.sorted)}: ${plural(r.deals, "deal", "deals")}, ${plural(r.sorted - r.deals, "non-deal", "non-deals")}.`,
    r.failed ? `${storiesN(r.failed)} couldn't be sorted. The reason is on the Logs tab.` : "",
    r.left ? `${storiesN(r.left)} left because time ran out. Click the button to continue.` : "",
  ].filter(Boolean).join(" ");
  sortProgress(text, { tone: r.failed || r.left ? "warn" : "ok" });
}

let sorting = false;
$("#ai-organize").addEventListener("click", guard(async () => {
  if (sorting) return;
  sorting = true;
  const btn = $("#ai-organize");
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Sorting…";
  $("#ai-detail").hidden = true; // the progress line replaces the counts while sorting
  sortProgress("Checking what needs sorting…");
  // Not awaited: this can take minutes, and guard() would show the whole page as busy until it ends.
  sortStories().catch((err) => {
    console.error("[Forecaster] Sorting stories failed:", err);
    sortProgress(`Couldn't sort the stories. ${err.message}`, { tone: "warn" });
  }).finally(async () => {
    await loadAiStatus().catch((err) => console.warn("[Forecaster] Could not refresh the AI sorting status", err));
    $("#ai-detail").hidden = false;
    btn.disabled = false;
    btn.textContent = label;
    sorting = false;
  });
}, "sort recent stories"));

// ------------------------------------------------------------------ email (Microsoft 365)
async function loadEmailSettings() {
  const st = must(await sb.rpc("email_settings_status")) ?? {};
  const f = $("#email-form").elements;
  f.tenant_id.value = st.tenant_id ?? "";
  f.client_id.value = st.client_id ?? "";
  f.sender.value = st.sender ?? "";
  f.client_secret.value = "";
  f.client_secret.placeholder = st.has_secret ? "•••••••• saved (leave blank to keep)" : "Paste the client secret value";
  $("#email-secret-note").textContent = st.has_secret && st.secret_updated_at
    ? `Saved ${new Date(st.secret_updated_at).toLocaleDateString()}. Client secrets expire; paste a new one here when it does.` : "";
  $("#email-fields").disabled = !isAdmin();
  $(".admin-note-email").hidden = isAdmin();
  // What the collect function will actually use (function secrets take precedence over these settings).
  auto.email = await invoke({ action: "email_status" }).catch((err) => ({ error: err.message }));
  renderEmailStatus();
  const e = auto.email;
  $("#email-state").innerHTML = e?.error ? `<span class="pill warn" title="${esc(e.error)}">Status unavailable</span>`
    : e?.configured ? `<span class="pill ok">On · sends from ${esc(e.sender)}</span>`
    : `<span class="pill warn">Not set up</span>`;
}

$("#email-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const tenant = f.tenant_id.value.trim(), client = f.client_id.value.trim(), sender = f.sender.value.trim().toLowerCase();
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (tenant && !guid.test(tenant) && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(tenant)) {
    throw new AppError("The tenant ID is a GUID (Entra admin center > Overview > Tenant ID) or your domain, e.g. restack.com.");
  }
  if (client && !guid.test(client)) throw new AppError("The application (client) ID is a GUID from the app registration's Overview page.");
  if (sender && !isEmail(sender)) throw new AppError("Enter the mailbox address emails are sent from, e.g. forecaster@restack.com.");
  const res = await sb.rpc("save_email_settings", {
    p_tenant_id: tenant, p_client_id: client, p_sender: sender, p_client_secret: f.client_secret.value.trim() || null,
  });
  if (res.error?.code === "23514") throw new AppError("One of the values isn't in the expected format. Check the IDs and the mailbox address.", res.error);
  must(res);
  $("#email-msg").textContent = "Saved.";
  setTimeout(() => ($("#email-msg").textContent = ""), 2500);
  await loadEmailSettings();
}, "save the email settings"));

// ------------------------------------------------------------------ schedule
// Browser copy of supabase/functions/_shared/schedule.ts (nextRunAt). Keep the two in step.
function tzOffset(at, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(at).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(at.getTime() / 1000) * 1000;
}
function zonedToUtc(y, m, d, hh, mm, tz) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - tzOffset(new Date(guess), tz);
  t = guess - tzOffset(new Date(t), tz);
  return new Date(t);
}
function zonedDate(at, tz, delta) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(at).map((x) => [x.type, x.value]));
  const b = new Date(Date.UTC(+p.year, +p.month - 1, +p.day + delta));
  return [b.getUTCFullYear(), b.getUTCMonth() + 1, b.getUTCDate()];
}
function validTz(tz) { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } }
function dailySlots(s, now, from, to) {
  const tz = validTz(s.timezone) ? s.timezone : "UTC";
  const out = [];
  for (let d = from; d <= to; d++) {
    const [y, m, day] = zonedDate(now, tz, d);
    if (s.weekdays?.length && !s.weekdays.includes(new Date(Date.UTC(y, m - 1, day)).getUTCDay() || 7)) continue;
    for (const t of s.daily_times ?? []) { const [hh, mm] = t.split(":").map(Number); out.push(zonedToUtc(y, m, day, hh, mm, tz)); }
  }
  return out.sort((a, b) => a - b);
}
function nextScheduledRun(s, last, now = new Date()) {
  if (s.schedule_mode === "interval") {
    if (!last) return now;
    const next = new Date(last.getTime() + s.interval_minutes * 60_000);
    return next < now ? now : next;
  }
  if (s.schedule_mode === "daily") {
    const passed = dailySlots(s, now, -1, 0).filter((t) => t <= now && now - t <= 6 * 3600_000);
    const latest = passed.at(-1);
    if (latest && (!last || last < latest)) return now;
    return dailySlots(s, now, 0, 7).find((t) => t > now) ?? null;
  }
  return null;
}
function formatWhen(d) {
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? `at ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    : d.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

const sched = { mode: "interval", times: ["09:00"] };
const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

function fillSchedule(s) {
  sched.mode = s.schedule_mode;
  sched.times = [...(s.daily_times ?? ["09:00"])];
  $("#schedule-form").elements.interval_minutes.value = s.interval_minutes;
  const zones = (Intl.supportedValuesOf?.("timeZone") ?? ["UTC", "Asia/Kolkata", "America/New_York", "America/Vancouver", "Europe/London"]);
  // Until a daily schedule has been saved, suggest this browser's time zone rather than UTC.
  const tz = s.schedule_mode !== "daily" && s.timezone === "UTC" ? browserTz : s.timezone;
  const all = [...new Set(["UTC", tz, browserTz, ...zones])];
  $("#sched-tz").innerHTML = all.map((z) => `<option value="${esc(z)}">${esc(z.replace(/_/g, " "))}${z === browserTz ? " (this device)" : ""}</option>`).join("");
  $("#sched-tz").value = tz;
  renderScheduleForm();
}

function scheduleDraft() {
  const f = $("#schedule-form").elements;
  return {
    schedule_mode: sched.mode,
    interval_minutes: Number(f.interval_minutes.value),
    daily_times: [...new Set(sched.times.filter(Boolean))].sort(),
    timezone: f.timezone.value,
  };
}

function renderScheduleForm() {
  $$("#sched-mode button").forEach((b) => {
    b.classList.toggle("on", b.dataset.mode === sched.mode);
    b.setAttribute("aria-checked", String(b.dataset.mode === sched.mode));
  });
  $$("[data-for-mode]").forEach((el) => (el.hidden = el.dataset.forMode !== sched.mode));
  $("#sched-times").innerHTML = sched.times.map((t, i) => `
    <span class="time-chip"><input type="time" value="${esc(t)}" data-i="${i}" required>${sched.times.length > 1 && isAdmin()
      ? `<button type="button" data-remove="${i}" aria-label="Remove ${esc(t)}">×</button>` : ""}</span>`).join("");
  renderNextRun();
}

function renderNextRun() {
  const draft = scheduleDraft();
  const last = state.runs[0] ? new Date(state.runs[0].started_at) : null;
  const next = nextScheduledRun(draft, last);
  const desc = draft.schedule_mode === "off" ? "Automatic runs are off. Use Run now to collect."
    : draft.schedule_mode === "interval" ? `Runs every ${draft.interval_minutes || "?"} minutes.`
    : `Runs daily at ${draft.daily_times.join(", ")} (${draft.timezone.replace(/_/g, " ")}).`;
  $("#sched-next").textContent = desc + (next ? ` Next run ${next <= new Date() ? "within 5 minutes" : formatWhen(next)}.` : "");
}

$("#sched-mode").addEventListener("click", (e) => {
  const mode = e.target.closest("[data-mode]")?.dataset.mode;
  if (mode && isAdmin()) { sched.mode = mode; renderScheduleForm(); }
});
$("#sched-times").addEventListener("input", (e) => {
  if (e.target.dataset.i !== undefined) { sched.times[Number(e.target.dataset.i)] = e.target.value; renderNextRun(); }
});
$("#sched-times").addEventListener("click", (e) => {
  const i = e.target.dataset.remove;
  if (i !== undefined) { sched.times.splice(Number(i), 1); renderScheduleForm(); }
});
$("#sched-add-time").addEventListener("click", () => {
  if (sched.times.length >= 24) return toast("Up to 24 times a day");
  const last = sched.times.at(-1) ?? "09:00";
  const [h, m] = last.split(":").map(Number);
  sched.times.push(`${String((h + 4) % 24).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
  renderScheduleForm();
});
["#sched-tz"].forEach((sel) => $(sel).addEventListener("change", renderNextRun));
$("#schedule-form").elements.interval_minutes.addEventListener("input", renderNextRun);

$("#schedule-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const draft = scheduleDraft();
  if (draft.schedule_mode === "interval" && !(draft.interval_minutes >= 5 && draft.interval_minutes <= 1440)) {
    throw new AppError("Choose an interval between 5 and 1440 minutes.");
  }
  if (draft.schedule_mode === "daily" && !draft.daily_times.length) throw new AppError("Add at least one time of day.");
  must(await sb.from("app_settings").update({ ...draft, updated_at: new Date().toISOString() }).eq("id", 1));
  state.settings = { ...state.settings, ...draft };
  sched.times = draft.daily_times;
  renderScheduleForm();
  renderRunStatus();
  $("#schedule-msg").textContent = "Saved.";
  setTimeout(() => ($("#schedule-msg").textContent = ""), 2500);
  await loadSchedulerStatus();
}, "save the schedule"));

async function loadSchedulerStatus() {
  const st = must(await sb.rpc("scheduler_status"));
  const box = $("#sched-setup");
  const pill = $("#sched-status");
  const checkedMin = st?.last_cron_at ? (Date.now() - new Date(st.last_cron_at).getTime()) / 60_000 : null;
  box.hidden = true;
  box.classList.remove("err");

  if (!st?.configured) {
    pill.innerHTML = `<span class="pill warn">Scheduler not set up</span>`;
    box.hidden = false;
    box.innerHTML = isAdmin()
      ? `<div><b>Automatic runs aren't switched on for this project yet.</b> Until they are, only Run now collects anything.</div>
         <button class="btn primary" id="sched-enable">Turn on the scheduler</button>`
      : `<div><b>Automatic runs aren't switched on yet.</b> Ask an admin to turn on the scheduler here.</div>`;
    $("#sched-enable")?.addEventListener("click", guard(enableScheduler, "turn on the scheduler"));
  } else if (!st.job_active) {
    pill.innerHTML = `<span class="pill err">Scheduler job missing</span>`;
    box.hidden = false;
    box.classList.add("err");
    box.innerHTML = `<div>The <code>soclistening-collect</code> cron job is missing or paused in the database. Run <code>npm run db:push</code> again, or check Database &gt; Cron in the Supabase dashboard.</div>`;
  } else if (checkedMin === null || checkedMin > 15) {
    pill.innerHTML = `<span class="pill warn">Waiting for first check</span>`;
    box.hidden = false;
    box.innerHTML = `<div>The scheduler is set up but ${checkedMin === null ? "hasn't checked in yet" : `last checked in ${Math.round(checkedMin)} minutes ago`}. It checks every 5 minutes.
      If this doesn't change within 10 minutes, open the Logs tab, or Supabase Dashboard &gt; Database &gt; Cron &gt; soclistening-collect for the job history.</div>`;
  } else {
    pill.innerHTML = `<span class="pill ok" title="The scheduler checks every 5 minutes whether a run is due">Scheduler active · checked ${timeAgo(st.last_cron_at)}</span>`;
  }
}

async function enableScheduler() {
  must(await sb.rpc("enable_scheduler", { p_project_url: cfg.supabaseUrl }));
  toast("Scheduler turned on. It checks every 5 minutes.");
  await loadSchedulerStatus();
}

// ------------------------------------------------------------------ clear collected data
$("#clear-data").addEventListener("click", guard(async () => {
  const keepStarred = $("#clear-keep-starred").checked;
  const clearHistory = $("#clear-history").checked;
  let q = sb.from("mentions").select("id", { count: "exact", head: true });
  if (keepStarred) q = q.eq("starred", false);
  const { count } = must(await q) ?? {};
  const what = `${fmt.format(count ?? 0)} mention(s)${keepStarred ? " (starred ones are kept)" : ""}${clearHistory ? ", plus all run history and logs" : ""}`;
  const typed = prompt(`This permanently deletes ${what}.\n\nKeywords, channels, websites, settings and members are kept.\n\nType DELETE to confirm.`);
  if (typed === null) return;
  if (typed.trim() !== "DELETE") throw new AppError("Nothing was deleted: the confirmation text didn't match DELETE.");
  const btn = $("#clear-data");
  const label = btn.textContent;
  btn.disabled = true;
  try {
    // A run in progress would keep adding mentions, so the database refuses until it finishes.
    // Runs stop within a few minutes; wait for it and clear then, rather than making the admin retry.
    const giveUp = Date.now() + 10 * 60_000;
    let res = await sb.rpc("clear_collected_data", { p_keep_starred: keepStarred, p_clear_history: clearHistory });
    while (res.error?.hint === "run_in_progress" && Date.now() < giveUp) {
      if (btn.textContent !== "Waiting for the current run to finish…") {
        btn.textContent = "Waiting for the current run to finish…";
        toast("A collection run is in progress. Data will be cleared as soon as it finishes.");
      }
      await new Promise((r) => setTimeout(r, 5000));
      res = await sb.rpc("clear_collected_data", { p_keep_starred: keepStarred, p_clear_history: clearHistory });
    }
    const r = must(res);
    toast(`Deleted ${fmt.format(r.mentions)} mention(s)${clearHistory ? `, ${fmt.format(r.runs)} run(s) and ${fmt.format(r.logs)} log entries` : ""}.`);
    clearError();
    await Promise.all([loadRuns(), loadSettings()]);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}, "clear collected data"));

// ------------------------------------------------------------------ sites we collect from
async function renderSites() {
  const [enabled, feeds, stats] = await Promise.all([
    sb.from("sources").select("key, enabled").then(must),
    sb.from("feeds").select("*").order("name").then(must),
    sb.rpc("mention_stats", { f: {} }).then(must),
    state.sources === FALLBACK_SOURCES ? loadCatalogue() : null,
  ]);
  const on = new Map(enabled.map((r) => [r.key, r.enabled]));
  const counts = new Map(stats.by_source.map((r) => [r.source, r.n]));
  const lastRun = state.runs.find((r) => r.status !== "running");

  // Mentions per custom feed: web mentions carry the feed's name as source_name.
  const feedCounts = await Promise.all(feeds.map((f) =>
    sb.from("mentions").select("id", { count: "exact", head: true }).eq("source", "web").eq("source_name", f.name)
      .then(({ count, error }) => (error ? null : count))));

  const status = (isOn, configured, missing) =>
    !isOn ? `<span class="pill">Off</span>`
    : !configured ? `<span class="pill warn" title="Set ${esc(missing.join(", "))}">On · needs key</span>`
    : `<span class="pill ok">On</span>`;
  const runCell = (key, feedName) => {
    if (!lastRun) return `<span class="muted">No runs yet</span>`;
    const s = lastRun.summary?.[key];
    if (!s) return `<span class="muted">Not checked</span>`;
    const errs = feedName ? s.errors.filter((e) => e.startsWith(`${feedName}:`)) : s.errors;
    if (errs.length) return `<span class="pill err" title="${esc(errs.join("\n"))}">${esc(errs[0])}</span>`;
    return feedName ? `<span class="muted">OK</span>` : `${fmt.format(s.new)} new${s.deferred ? ` <span class="muted">· ${s.deferred} deferred</span>` : ""}`;
  };
  const link = (url) => /^https?:\/\//.test(url) && !url.includes("{")
    ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>` : `<code>${esc(url)}</code>`;

  const rows = state.sources.filter((s) => s.key !== "web").map((s) => `
    <tr>
      <td><b>${esc(s.label)}</b><div class="muted small">${esc(s.category)}</div></td>
      <td>${esc(s.site ?? "")}</td>
      <td class="url">${s.endpoint ? `<code>${esc(s.endpoint)}</code>` : ""}</td>
      <td>${status(on.get(s.key), s.configured, s.missing ?? [])}</td>
      <td class="num">${fmt.format(counts.get(s.key) ?? 0)}</td>
      <td>${runCell(s.key)}</td>
    </tr>`);

  const webOn = on.get("web");
  rows.push(`<tr class="group"><td colspan="6"><b>Your websites &amp; RSS feeds</b>
    ${webOn ? "" : ' <span class="pill">Websites &amp; RSS channel is off</span>'}</td></tr>`);
  rows.push(...(feeds.length ? feeds.map((f, i) => `
    <tr>
      <td><b>${esc(f.name)}</b><div class="muted small">${f.kind === "rss" ? "RSS / Atom feed" : "Web page"}</div></td>
      <td>${esc(new URL(f.url).hostname)}</td>
      <td class="url">${link(f.url)}</td>
      <td>${status(f.enabled && webOn, true, [])}</td>
      <td class="num">${feedCounts[i] == null ? "–" : fmt.format(feedCounts[i])}</td>
      <td>${f.enabled && webOn ? runCell("web", f.name) : '<span class="muted">Not checked</span>'}</td>
    </tr>`) : [`<tr><td colspan="6" class="muted">None yet. Add sites and feeds on the Sources tab.</td></tr>`]));

  $("#site-list").innerHTML = rows.join("");
}

$("#sites-manage").addEventListener("click", () => $$(".tab").find((t) => t.dataset.view === "sources").click());

$("#member-form").addEventListener("submit", guard(async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  must(await sb.rpc("add_member", { p_email: f.get("email"), p_role: f.get("role") }));
  e.target.reset();
  toast("Member saved");
  await loadSettings();
}, "add the member"));
$("#member-list").addEventListener("click", guard(async (e) => {
  const tr = e.target.closest("tr");
  if (tr && e.target.classList.contains("member-del") && confirm("Remove this member's access?")) {
    must(await sb.rpc("remove_member", { p_user_id: tr.dataset.id }));
    await loadSettings();
  }
}, "remove the member"));

async function loadRuns() {
  state.runs = must(await sb.from("runs").select("*").order("id", { ascending: false }).limit(20));
  renderRunStatus();
  if ($("#view-settings").classList.contains("active")) renderRuns();
}

function renderRuns() {
  const cls = { ok: "ok", partial: "warn", failed: "err", interrupted: "err", running: "" };
  $("#run-list").innerHTML = state.runs.map((r) => {
    const details = Object.entries(r.summary || {}).map(([k, v]) =>
      `${esc(k === "_run" ? "Run" : sourceLabel(k))}: ${v.new} new${v.deferred ? ` <span class="muted" title="Didn't fit in this run's time budget; these go first next run">(${v.deferred} deferred)</span>` : ""}${v.errors.length ? ` <span class="pill err" title="${esc(v.errors.join("\n"))}">${esc(v.errors[0])}${v.errors.length > 1 ? ` +${v.errors.length - 1}` : ""}</span>` : ""}`).join(" · ");
    return `<tr><td title="${esc(r.started_at)}">${new Date(r.started_at).toLocaleString()}</td><td>${esc(r.trigger)}${r.requested_by ? `<div class="muted small">for ${esc(r.requested_by)}</div>` : ""}${r.watchlist_id ? `<div class="muted small">${esc(listName(r.watchlist_id))}</div>` : ""}${r.email_status ? `<div class="muted small" title="Email">✉ ${esc(r.email_status)}</div>` : ""}</td>
      <td>${isDeadRun(r) ? `<span class="pill err">stopped</span>` : `<span class="pill ${cls[r.status] ?? ""}">${esc(r.status)}</span>`}</td>
      <td class="num">${fmt.format(r.new_mentions)}</td><td class="errs">${isDeadRun(r) ? "Stopped without finishing. Press Run now to start a new run." : details}</td>
      <td><button class="link" data-run-logs="${r.id}">Logs</button></td></tr>`;
  }).join("") || `<tr><td colspan="6" class="empty">No runs yet.</td></tr>`;
}

$("#run-list").addEventListener("click", (e) => {
  const id = e.target.dataset.runLogs;
  if (id) openLogs({ run: id });
});

function renderRunAlert() {
  const last = state.runs.find((r) => r.status !== "running");
  const el = $("#run-alert");
  const bad = last && ["failed", "partial", "interrupted"].includes(last.status);
  el.hidden = !bad || state.dismissedRunAlert === last?.id;
  if (!bad) return;
  const errors = Object.entries(last.summary || {}).filter(([, v]) => v.errors?.length)
    .map(([k, v]) => `${k === "_run" ? "Run" : sourceLabel(k)}: ${v.errors[0]}`);
  el.classList.toggle("err", last.status !== "partial");
  el.innerHTML = `<div><b>Last run ${last.status === "partial" ? "finished with errors" : last.status}</b> (${timeAgo(last.started_at)}).
    ${esc(errors.slice(0, 3).join(" · "))}${errors.length > 3 ? ` · +${errors.length - 3} more` : ""}</div>
    <div><button class="link" data-alert-logs>View logs</button> <button class="link" data-alert-dismiss>Dismiss</button></div>`;
  $("[data-alert-logs]", el).onclick = () => openLogs({ run: last.id });
  $("[data-alert-dismiss]", el).onclick = () => { state.dismissedRunAlert = last.id; el.hidden = true; };
}

// ------------------------------------------------------------------ logs
const LOG_PAGE = 100;
let logOffset = 0;

function openLogs({ run = "", level = "" } = {}) {
  $("#log-run").value = String(run);
  if (run && !$("#log-run").value) { // run not in the dropdown yet
    $("#log-run").insertAdjacentHTML("beforeend", `<option value="${esc(run)}">Run #${esc(run)}</option>`);
    $("#log-run").value = String(run);
  }
  $("#log-level").value = level;
  $$(".tab").find((t) => t.dataset.view === "logs").click();
}

function emptyLogsText() {
  const run = state.runs.find((r) => String(r.id) === $("#log-run").value);
  if (isDeadRun(run)) return "This run stopped before it could save its logs. Press Run now to start a new run.";
  if (run?.status === "running") return "This run is still searching. Its logs appear here once the searches finish.";
  return "No log entries match. Logs appear after the first collection run.";
}

async function loadLogs(append) {
  logOffset = append ? logOffset + LOG_PAGE : 0;
  let q = sb.from("logs").select("*").order("id", { ascending: false }).range(logOffset, logOffset + LOG_PAGE - 1);
  const level = $("#log-level").value;
  if (level === "warn") q = q.in("level", ["warn", "error"]);
  if (level === "error") q = q.eq("level", "error");
  if ($("#log-run").value) q = q.eq("run_id", Number($("#log-run").value));
  if ($("#log-kind").value === "settings") q = q.eq("source", "settings");
  if ($("#log-kind").value === "collector") q = q.neq("source", "settings");
  const text = $("#log-q").value.trim();
  if (text) q = q.ilike("message", `%${text.replace(/[%_\\]/g, (c) => "\\" + c)}%`);
  const rows = must(await q);
  const html = rows.map((l) => `
    <tr class="log-row" data-id="${l.id}">
      <td class="when" title="${esc(l.created_at)}">${new Date(l.created_at).toLocaleString()}</td>
      <td><span class="pill lvl-${esc(l.level)}">${esc(l.level)}</span></td>
      <td>${esc(l.source === "settings" ? "Settings change" : l.source === "run" || l.source.includes(":") ? l.source : sourceLabel(l.source))}</td>
      <td>${esc(l.message)}</td>
      <td class="num">${l.run_id ? `#${l.run_id}` : ""}</td>
    </tr>
    <tr class="log-details" data-for="${l.id}" hidden><td colspan="5"><pre>${esc(JSON.stringify(l.details, null, 2))}</pre></td></tr>`).join("");
  const list = $("#log-list");
  list.innerHTML = append ? list.innerHTML + html : (html || `<tr><td colspan="5" class="empty">${emptyLogsText()}</td></tr>`);
  $("#log-more").hidden = rows.length < LOG_PAGE;
  const runSel = $("#log-run"), current = runSel.value;
  runSel.innerHTML = `<option value="">All runs</option>` + state.runs.map((r) =>
    `<option value="${r.id}">#${r.id} · ${new Date(r.started_at).toLocaleString()} · ${esc(r.status)}</option>`).join("");
  if (current && !runSel.querySelector(`option[value="${current}"]`)) runSel.insertAdjacentHTML("beforeend", `<option value="${esc(current)}">Run #${esc(current)}</option>`);
  runSel.value = current;
}

$("#log-list").addEventListener("click", (e) => {
  const row = e.target.closest(".log-row");
  if (row) { const d = $(`.log-details[data-for="${row.dataset.id}"]`); d.hidden = !d.hidden; }
});
["#log-level", "#log-kind", "#log-run"].forEach((sel) => $(sel).addEventListener("change", guard(() => loadLogs(false), "load logs")));
let logTimer;
$("#log-q").addEventListener("input", () => { clearTimeout(logTimer); logTimer = setTimeout(guard(() => loadLogs(false), "search logs"), 300); });
$("#log-refresh").addEventListener("click", guard(() => loadLogs(false), "load logs"));
$("#log-more").addEventListener("click", guard(() => loadLogs(true), "load more logs"));

let wasRunning = false;
function renderRunStatus() {
  const last = state.runs[0];
  const dead = isDeadRun(last);
  const running = last?.status === "running" && !dead;
  const btn = $("#run-now");
  btn.disabled = running;
  // The Events tab has its own Run button; it follows the same run.
  const evRun = $("#ev-run");
  evRun.disabled = running || !eventsReady;
  evRun.textContent = running ? "Collecting…" : "Run now";
  const l = currentList();
  btn.textContent = running ? "Collecting…" : l ? "Run watchlist" : "Run now";
  btn.title = l ? `Collect only the companies on "${l.name}"` : "Collect the companies on active watchlists (stories that also contain one of your keywords)";
  const nextAt = state.settings ? nextScheduledRun(state.settings, last ? new Date(last.started_at) : null) : null;
  const next = !nextAt ? "auto-run off" : nextAt <= new Date() ? "next run within 5 min" : `next ${formatWhen(nextAt)}`;
  $("#run-status").textContent = running ? "" :
    [dead ? `Last run stopped without finishing (${timeAgo(last.started_at)})` : last ? `Last run ${timeAgo(last.started_at)}${last.new_mentions ? ` · ${last.new_mentions} new` : ""}` : "", next].filter(Boolean).join(" · ");
  renderRunAlert();
  if (wasRunning && !running && last) {
    if (dead) showError(new AppError("The run stopped without finishing. Anything it had already found is kept. Press Run now to start a new one.", { run_id: last.id }), "complete the collection run");
    else if (last.status === "ok") toast(`Run finished: ${last.new_mentions} new mention(s)`);
    else showError(new AppError(`The run finished with status "${last.status}" and ${last.new_mentions} new mention(s). Open the Logs tab for details.`,
      { run_id: last.id, summary: last.summary }), "complete the collection run");
    refreshActiveView();
  }
  wasRunning = running;
}

function refreshActiveView() {
  const v = $(".tab.active").dataset.view;
  if (v === "dashboard") guard(refreshDashboard, "refresh the dashboard")();
  else if (v === "watchlist") guard(loadWatchlist, "refresh the watchlist")();
  else if (v === "keywords") guard(loadKeywords, "refresh keywords")();
  else if (v === "events") guard(loadEvents, "refresh events")();
  else if (v === "logs") guard(() => loadLogs(false), "refresh logs")();
}

async function startRun(keywordId, watchlistId) {
  await invoke({ action: "run", ...(keywordId ? { keyword_id: keywordId } : {}), ...(watchlistId ? { watchlist_id: watchlistId } : {}) });
  toast(watchlistId ? `Collecting "${listName(watchlistId)}"…` : "Collection started…");
  await loadRuns();
}
$("#run-now").addEventListener("click", guard(() => startRun(null, currentList()?.id), "start a collection run"));
// Events tab: runs the watchlist picked there ("All watchlists" runs every active list).
$("#ev-run").addEventListener("click", guard(async () => {
  const id = Number($("#ev-watchlist").value);
  if (!eventsReady) throw new AppError("Event tracking isn't set up in the database yet, so a run can't collect event stories. Follow the steps in the yellow notice above, click Check again, then run.");
  const enabled = ev.terms.filter((t) => t.enabled).length;
  if (!enabled) throw new AppError("All event terms are switched off, so a run won't find event stories. Switch on at least one term under Event terms, then run again.");
  await startRun(null, Number.isFinite(id) && id > 0 ? id : null);
  toast(`Collecting… Event stories appear here when the run finishes (${enabled} event term${enabled === 1 ? "" : "s"} on).`);
}, "start a collection run"));

// ------------------------------------------------------------------ boot
async function boot() {
  state.booted = true;
  const [keywords, settings] = await Promise.all([
    fetchKeywords(),
    sb.from("app_settings").select("*").eq("id", 1).single().then(must),
    loadCatalogue(),
  ]);
  state.keywords = keywords;
  state.settings = settings;
  await guard(loadWatchlists, "load watchlists")(); // the dashboard filter and Run now follow the chosen list
  fillFilterOptions();
  await Promise.all([refreshDashboard(), loadRuns()]);
  // Live run updates; the interval is a fallback in case the realtime socket drops.
  sb.channel("runs").on("postgres_changes", { event: "*", schema: "public", table: "runs" }, () => guard(loadRuns, "refresh run status")()).subscribe();
  sb.channel("logs").on("postgres_changes", { event: "INSERT", schema: "public", table: "logs" }, () => {
    if ($("#view-logs").classList.contains("active") && logOffset === 0) guard(() => loadLogs(false), "refresh logs")();
  }).subscribe();
  setInterval(guard(loadRuns, "refresh run status"), 20_000);
}

sb.auth.onAuthStateChange((_event, session) => {
  currentToken = session?.access_token ?? null; // synchronous, so authFetch has it before any reload work starts
  setTimeout(() => guard(onSession, "load your workspace")(session), 0);
});
