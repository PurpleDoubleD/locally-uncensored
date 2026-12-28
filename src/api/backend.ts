/**
 * Backend abstraction layer for LU.
 *
 * - DEV MODE (npm run dev): Routes to Vite middleware via fetch("/local-api/...")
 * - PRODUCTION (Tauri .exe): Routes to Rust backend via invoke()
 *
 * IMPORTANT: In Tauri, direct fetch() to localhost is blocked by CORS.
 * All Ollama/ComfyUI calls must go through invoke('proxy_localhost').
 */

import { log } from "../lib/logger";
import { ollamaTarget } from "../lib/ollama-address";
import { shouldLogRepeat } from "../lib/probe-backoff";
import { chatFirstReplyMs, FIRST_REPLY_TIMEOUT } from "../lib/chat-reply-timeout";
import { useSettingsStore } from "../stores/settingsStore";
import { isIOS, isAndroid, isMobile, isMacOS } from "../lib/device-kind";

// Hosts whose proxy failure has already been logged, host -> timestamp. Keeps
// a dead local backend from filling the console with the same line forever.
const proxyWarnSeen = new Map<string, number>();

let _invoke: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null = null;

// Lives in its own store-free module so `main.tsx` can reach it without
// hydrating `settingsStore` before the onboarding handover (api/in-tauri.ts).
import { isTauri } from "./in-tauri";
export { isTauri };


// isIOS, isAndroid and isMobile live in lib/device-kind.ts, a leaf without
// imports. They are re-exported here because this is where callers look for
// platform questions. The leaf exists so lib/capabilities.ts can ask "is this
// a phone?" without going through this module, which half the test suite
// replaces with a hand-written mock that knows nothing about phones.
// isMacOS too, since 3.0.8: settingsStore asks it, and this module imports
// settingsStore, so the store takes it from the leaf.
export { isIOS, isAndroid, isMobile, isMacOS };

/** True on Linux (WebKitGTK reports "Linux ..." / "X11; Linux"). Same
 *  runtime-check rule as isMacOS — one dist serves all three OS builds. */
export function isLinux(): boolean {
  if (typeof navigator === "undefined") return false;
  const plat = navigator.platform || "";
  const ua = navigator.userAgent || "";
  return (/Linux/.test(plat) || /Linux/.test(ua)) && !/Android/.test(ua);
}

/** True on Windows (WebView2 reports "Win32" / "Windows NT"). Same
 *  runtime-check rule as isMacOS and isLinux, one dist serves all three. */
export function isWindows(): boolean {
  if (typeof navigator === "undefined") return false;
  const plat = navigator.platform || "";
  const ua = navigator.userAgent || "";
  return /Win/.test(plat) || /Windows NT/.test(ua);
}

/**
 * Launch policy: the macOS desktop app is now a full local+cloud app like
 * Windows/Linux (2026-07-22 — local mode built + tested). The former
 * Cloud-ONLY mac wall is lifted; the Local/Cloud switch, local-hardware
 * surfaces and local onboarding are available again. Kept as a function
 * returning false so the (dead) call sites collapse to the normal switchable
 * behaviour; call sites are being removed in a follow-up cleanup.
 */
export function isCloudOnly(): boolean {
  return false;
}

async function getInvoke() {
  if (!_invoke) {
    const { invoke } = await import("@tauri-apps/api/core");
    _invoke = invoke;
  }
  return _invoke;
}

/**
 * The Rust proxy commands reject with the STRING `"HTTP <status>: <body>"`
 * when the local backend answered non-2xx (vs. a transport error like
 * "connection refused" when it could not be reached at all). Parse that shape
 * so the JS side can rebuild a faithful Response — callers check
 * `res.status === 400` for the Ollama think-field downgrade and similar, and
 * those checks must behave identically whether the bytes traveled through the
 * proxy (Windows/WebView2) or a direct fetch (Linux/macOS/dev).
 */
export function parseProxyHttpError(msg: string): { status: number; body: string } | null {
  const m = /(?:^|:\s*)HTTP (\d{3}):\s?([\s\S]*)$/.exec(msg)
  if (!m) return null
  const status = Number(m[1])
  if (status < 100 || status > 599) return null
  return { status, body: m[2] ?? '' }
}

/**
 * Fetch a localhost URL, bypassing CORS in Tauri mode.
 * In dev mode: uses normal fetch().
 * In Tauri .exe: routes through Rust proxy_localhost command.
 *
 * `timeoutMs` is forwarded to the Rust proxy as `timeout_ms` so probes that
 * hit "TCP connect succeeds but server never sends HTTP response" don't
 * freeze the caller for the 5-minute default. Probe sites pass ~2000;
 * long-running endpoints (Ollama pull, ComfyUI generate) omit it for
 * the 300 s default. The dev-mode direct fetch path mirrors the same
 * timeout via AbortController.
 */
export async function localFetch(
  url: string,
  options?: {
    method?: string;
    body?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
  }
): Promise<Response> {
  if (!isTauri()) {
    // Mirror the Rust-side timeout in dev mode by chaining an
    // AbortController onto whatever signal the caller provided.
    let signal = options?.signal;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    if (typeof options?.timeoutMs === "number" && options.timeoutMs > 0) {
      const controller = new AbortController();
      abortTimer = setTimeout(() => controller.abort(), options.timeoutMs);
      // Plumb the user's signal too so they can still cancel manually.
      if (options.signal) {
        const userSig = options.signal;
        if (userSig.aborted) controller.abort();
        else userSig.addEventListener("abort", () => controller.abort(), { once: true });
      }
      signal = controller.signal;
    }
    try {
      return await fetch(url, {
        method: options?.method || "GET",
        headers: options?.headers,
        body: options?.body,
        signal,
      });
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
    }
  }

  // In Tauri: route through Rust to bypass CORS, with direct fetch fallback
  const invoke = await getInvoke();
  const method = options?.method || "GET";

  // Same callId/cancel mechanic as the chunked streaming path
  // (proxyStreamChunked below): without it, Stop only settled the JS
  // promise as "cancelled" while the Rust proxy sent the request to
  // completion against the local engine: a non-streaming tool call (e.g.
  // chatWithTools against the built-in engine or Ollama) kept computing
  // after the user stopped it (review 2026-09-18, "Loch 3": the local
  // engine ignores Stop). Already-aborted signals never open a call at all.
  const signal = options?.signal;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const callId =
    (globalThis.crypto as Crypto | undefined)?.randomUUID?.() ??
    `c_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const cancelUpstream = () => { void invoke("cancel_proxy_call", { callId }).catch(() => { /* best-effort */ }); };
  let onAbort: (() => void) | null = null;
  if (signal) {
    onAbort = () => cancelUpstream();
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const detachAbort = () => { if (signal && onAbort) { signal.removeEventListener("abort", onAbort); onAbort = null; } };

  try {
    const text = await invoke("proxy_localhost", {
      url,
      method,
      body: options?.body || null,
      // Camel-case, because Tauri's invoke layer DOES auto-convert the
      // command's snake_case parameter names to camelCase for the JS side
      // (tauri-macros, command/wrapper.rs: key.to_lower_camel_case(), unless
      // the command opts out with rename_all). proxy_localhost declares
      // timeout_ms; sending timeout_ms from here landed in nothing, so
      // every probe silently ran with the 300 s default instead of its
      // real timeout (review 2026-09-18, R3 Nachbesserung 4).
      timeoutMs: options?.timeoutMs ?? null,
      // Forward caller headers (Authorization for keyed OpenAI-compat
      // backends). The proxy silently dropped them before, so a LAN vLLM/
      // TabbyAPI with an api key always got 401 through this path.
      headers: options?.headers ?? null,
      callId,
    }) as string;

    return new Response(text, { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (proxyErr) {
    const proxyErrMsg = String(proxyErr)

    // The user aborted: Rust has already cancelled (or is cancelling) the
    // upstream request via cancel_proxy_call. Surface the abort and stop
    // here, since falling back to a direct fetch would fire a SECOND real
    // request for work the caller no longer wants an answer to.
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    // The Rust proxy DID reach the backend and the backend answered non-2xx
    // (Err("HTTP <status>: <body>")). That is a real HTTP response, not a
    // transport failure — surface it faithfully so callers' status checks
    // (think-field 400 downgrade, buildError) behave exactly like a direct
    // fetch does on Linux/macOS. Retrying via direct fetch would be pointless
    // and on WebView2 149 just adds a second guaranteed failure (a user
    // Discord 2026-06-10: Win11 "agent error" while Kubuntu was fine).
    const httpErr = parseProxyHttpError(proxyErrMsg)
    if (httpErr) {
      return new Response(httpErr.body, { status: httpErr.status })
    }

    // One line per host per minute, not one per attempt. A backend that is
    // not installed used to write two console lines every 1.5 seconds, over
    // forty inside a single chat round, and the real errors drowned in it
    // (counter-check round 2, 2026-08-29). The poller behind it now backs off
    // as well; this is the belt for anything else that keeps trying.
    if (shouldLogRepeat(proxyWarnSeen, hostnameOf(url), Date.now())) {
      log.warn('[localFetch] Proxy failed, trying direct fetch (repeats within the next minute are not logged)', { err: proxyErrMsg })
    }

    // Fallback: try direct fetch (works when ComfyUI names the app in --enable-cors-header)
    // Apply the same timeout to the fallback so a hanging probe doesn't sit
    // for minutes on this path either.
    let fallbackSignal = signal;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    if (typeof options?.timeoutMs === "number" && options.timeoutMs > 0) {
      const controller = new AbortController();
      abortTimer = setTimeout(() => controller.abort(), options.timeoutMs);
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", () => controller.abort(), { once: true });
      }
      fallbackSignal = controller.signal;
    }
    try {
      return await fetch(url, {
        method,
        headers: {
          ...(options?.body ? { "Content-Type": "application/json" } : {}),
          ...(options?.headers ?? {}),
        },
        body: options?.body,
        signal: fallbackSignal,
      });
    } catch (fetchErr) {
      // Both failed — return the proxy error with details preserved
      const detail = proxyErrMsg || String(fetchErr)
      return new Response(JSON.stringify({ error: detail }), { status: 500 });
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
    }
  } finally {
    detachAbort();
  }
}

/**
 * Streaming fetch for localhost — real token-by-token streaming via direct
 * fetch when CORS permits (Ollama on 11434 has CORS open), Rust proxy as
 * fallback (collects all bytes first — no real streaming but keeps things
 * working if direct fetch is blocked).
 *
 * Used for Ollama streaming endpoints (pull, chat).
 */
export async function localFetchStream(
  url: string,
  options?: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal }
): Promise<Response> {
  const method = options?.method || "GET";
  const body = options?.body;
  const extraHeaders = options?.headers;
  const headers = body || extraHeaders
    ? { ...(body ? { "Content-Type": "application/json" } : {}), ...(extraHeaders ?? {}) }
    : undefined;

  // Transport order (Discord 2026-06-10, Win11 "agent error"):
  // on WebView2 the direct fetch to a loopback backend is dead on arrival —
  // Ollama's CORS rejects the tauri.localhost origin and WebView2 149 made
  // the failure mode flaky instead of clean. Burning that attempt first cost
  // latency and, worse, a direct fetch that dies MID-stream cannot fall back
  // (the body is already partially consumed). So in Tauri, loopback targets
  // go proxy-FIRST; the direct fetch remains as fallback. Dev mode and
  // non-loopback (LAN) targets keep the old order.
  const proxyFirst = isTauri() && isLoopbackHost(hostnameOf(url));

  const tryDirect = async (): Promise<Response | null> => {
    try {
      const res = await fetch(url, { method, headers, body, signal: options?.signal });
      // Guard: some Tauri WebView setups still reject — if the Response is
      // malformed (no body at all), fall through to the proxy.
      if (res.body || res.ok || res.status >= 400) return res;
      return null;
    } catch (directErr) {
      if (options?.signal?.aborted) throw directErr;
      log.warn('[localFetchStream] Direct fetch failed', { err: String(directErr) });
      return null;
    }
  };

  if (!proxyFirst) {
    const direct = await tryDirect();
    if (direct) return direct;
    if (!isTauri()) {
      // No proxy to fall back to in plain browser dev mode. The wording is not
      // decoration: this body is the only thing a provider gets to read, and
      // `isLocalTransportFailure` needs the address in the text before it may
      // turn it into a sentence. "Network error" carried neither the address
      // nor a shape the filter knows, so a web build printed a bare, useless
      // line where a Tauri build printed a real one.
      return new Response(JSON.stringify({ error: `error sending request for url (${url}): failed to fetch, no proxy in this build` }), { status: 500 });
    }
  }

  const proxied = await proxyStreamChunked(url, method, body, extraHeaders, options?.signal);
  if (proxied) return proxied;

  // Proxy layer itself unavailable (invoke/Channel import died) — give the
  // direct fetch one shot if we skipped it above.
  if (proxyFirst) {
    const direct = await tryDirect();
    if (direct) return direct;
  }
  // Same reason as above: name the address, in the shape the filter reads.
  return new Response(JSON.stringify({ error: `error sending request for url (${url}): proxy and direct fetch both failed` }), { status: 503 });
}

/**
 * STREAMING proxy (2026-06-02): a Tauri Channel forwards each chunk from
 * Rust as it arrives, fed into a ReadableStream → real token-by-token streaming
 * (the old buffered path produced NOTHING until the body was complete — the
 * multi-minute "model loading" hang, Discord report).
 *
 * Status fidelity (Discord 2026-06-10): the Rust command rejects with the
 * string "HTTP <status>: <body>" when the backend answered non-2xx — BEFORE any
 * chunk is sent. The old code turned that into a stream error with no
 * statusCode, so callers' `res.status === 400` handling (Ollama think-field
 * downgrade, "does not support tools") never ran on the proxy path — Windows
 * behaved differently from Linux for the SAME backend answer. Now the Response
 * is deferred until the first signal:
 *   - invoke rejects "HTTP <s>: <body>"  → faithful Response(<s>, body)
 *   - invoke rejects otherwise           → Response 503 (transport: retryable)
 *   - first chunk / EOF / invoke resolve → streaming Response 200
 *
 * Returns null when the invoke/Channel layer itself is unavailable so the
 * caller can decide on a last-resort transport.
 */
async function proxyStreamChunked(url: string, method: string, body?: string, headers?: Record<string, string>, signal?: AbortSignal): Promise<Response | null> {
  let invoke: Awaited<ReturnType<typeof getInvoke>>;
  let ChannelCtor: typeof import("@tauri-apps/api/core").Channel;
  try {
    invoke = await getInvoke();
    ChannelCtor = (await import("@tauri-apps/api/core")).Channel;
  } catch (err) {
    log.warn('[localFetchStream] invoke/Channel unavailable', { err: String(err) });
    return null;
  }

  // Deterministic backend cancellation: tag this stream with an id and, when the
  // caller aborts (Stop button / chat delete/close), tell Rust to cancel the
  // upstream request so Ollama actually stops generating — not just the JS loop
  // (2026-06-15: "Aktivität komplett stoppen"). Without this, the proxy
  // kept pulling from Ollama to completion after an abort, burning GPU.
  const streamId =
    (globalThis.crypto as Crypto | undefined)?.randomUUID?.() ??
    `s_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  // Already aborted before we start: cancelling a stream id that has never
  // been opened cancels nothing, and the old code then opened it anyway. On the
  // Tauri loopback path that is a real upstream request fired after the user
  // pressed Stop (review 2026-08-14). Refuse first, cancel nothing.
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const cancelUpstream = () => { void invoke("cancel_proxy_stream", { streamId }).catch(() => { /* best-effort */ }); };
  let onAbort: (() => void) | null = null;
  if (signal) {
    onAbort = () => cancelUpstream();
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const detachAbort = () => { if (signal && onAbort) { signal.removeEventListener("abort", onAbort); onAbort = null; } };

  try {
    const channel = new ChannelCtor<number[]>();
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      start(c) { ctrl = c; },
    });
    const closeStream = () => {
      if (closed) return;
      closed = true;
      detachAbort();
      try { ctrl?.close(); } catch { /* already closed */ }
    };

    let responseSettled = false;
    let settle!: (res: Response) => void;
    const settled = new Promise<Response>((resolve) => {
      settle = (res) => { if (!responseSettled) { responseSettled = true; resolve(res) } };
    });
    const settleStreaming = () => {
      if (responseSettled) return;
      settle(new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } }));
    };

    channel.onmessage = (chunk: number[]) => {
      if (closed) return;
      // Empty chunk = Rust's explicit EOF marker (data chunks are never
      // empty). Closing HERE instead of on the invoke result is the fix for
      // the silent no-reply chats (live find 2026-06-11): WebView2 149
      // delivers queued channel messages AFTER the invoke promise resolves,
      // so closing on the result raced ahead of the data and dropped every
      // chunk — the user message appeared, the reply never did.
      if (!chunk || chunk.length === 0) {
        settleStreaming();
        closeStream();
        return;
      }
      try { ctrl?.enqueue(new Uint8Array(chunk)); } catch { /* reader gone */ }
      settleStreaming();
    };

    // Issue 177: the wait for the first byte is the user's setting (0 = Off),
    // read at the moment the request leaves so a change applies to the next
    // message without a restart.
    const firstChunkTimeoutMs = chatFirstReplyMs(useSettingsStore.getState().settings);
    void invoke("proxy_localhost_stream_chunked", { url, method, body: body || null, headers: headers ?? null, onChunk: channel, streamId, firstChunkTimeoutMs })
      .then(() => {
        // Do NOT close here — the EOF marker does that (it may arrive after
        // this resolves; see above). Grace fallback so a lost EOF can't leak
        // the stream forever: anything still open 15s after the command
        // returned closes with whatever was delivered by then.
        settleStreaming();
        setTimeout(closeStream, 15_000);
      })
      .catch((err: unknown) => {
        const msg = String(err);
        const httpErr = parseProxyHttpError(msg);
        // Backend answered non-2xx (rejected before any chunk): faithful status.
        // Transport failure (connection refused / validation): 503 so callers
        // treat it as retryable instead of a deterministic 4xx.
        // Issue 177: the first reply window ran out. The wait the user set has
        // already passed once, so this is no transport hiccup: a retry would
        // only wait the same window again (Windows run d307-j: 30 s set, three
        // attempts, the error after 98 s). Its own code keeps it out of both
        // retry ladders (api/providers/retry.ts, lib/http-status.ts).
        const firstReplyTimeout = !httpErr && /sent nothing for \d+ s/.test(msg);
        settle(httpErr
          ? new Response(httpErr.body, { status: httpErr.status })
          : firstReplyTimeout
            ? new Response(JSON.stringify({ error: msg, code: FIRST_REPLY_TIMEOUT }), { status: 504 })
            : new Response(JSON.stringify({ error: msg }), { status: 503 }));
        closed = true;
        detachAbort();
        // If a reader is already consuming (mid-stream death), surface there too.
        try { ctrl?.error(err instanceof Error ? err : new Error(msg)); } catch { /* no reader */ }
      });

    return await settled;
  } catch (chanErr) {
    // Channel unavailable → legacy buffered proxy (still works, just not streamed).
    detachAbort();
    log.warn('[localFetchStream] Channel stream unavailable, buffering via proxy', { err: String(chanErr) });
    try {
      const bytes = await invoke("proxy_localhost_stream", {
        url,
        method,
        body: body || null,
        headers: headers ?? null,
      }) as number[];
      const uint8 = new Uint8Array(bytes);
      return new Response(uint8, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
    } catch (err) {
      const msg = String(err);
      const httpErr = parseProxyHttpError(msg);
      return httpErr
        ? new Response(httpErr.body, { status: httpErr.status })
        : new Response(JSON.stringify({ error: msg }), { status: 503 });
    }
  }
}

/**
 * Call a backend command. Routes to Tauri invoke() or Vite fetch() automatically.
 */
export async function backendCall<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
  options?: { method?: string; body?: BodyInit; headers?: Record<string, string> }
): Promise<T> {
  if (isTauri()) {
    const invoke = await getInvoke();
    return invoke(command, args || {}) as Promise<T>;
  }

  // Dev mode: map command to /local-api/ endpoint
  const endpointMap: Record<string, { path: string; method?: string }> = {
    start_comfyui: { path: "/local-api/start-comfyui", method: "POST" },
    stop_comfyui: { path: "/local-api/stop-comfyui", method: "POST" },
    comfyui_status: { path: "/local-api/comfyui-status" },
    comfyui_last_output: { path: "/local-api/comfyui-last-output" },
    // GH #368: how our ComfyUI ended. The dev server keeps no exit reading,
    // so it answers "alive" or "unknown" and Create keeps its old sentence.
    comfyui_after_crash: { path: "/local-api/comfyui-after-crash" },
    find_comfyui: { path: "/local-api/find-comfyui" },
    // K8 (GH #134): the primary auto-detect ComfyStep.tsx calls before
    // falling back to find_comfyui above, see dev-server/comfy.ts for why
    // both were needed, not just one.
    detect_all_comfyui_installs: { path: "/local-api/detect-all-comfyui-installs" },
    set_comfyui_path: { path: "/local-api/set-comfyui-path", method: "POST" },
    install_comfyui: { path: "/local-api/install-comfyui", method: "POST" },
    install_comfyui_status: { path: "/local-api/install-comfyui" },
    install_git: { path: "/local-api/install-git", method: "POST" },
    install_git_status: { path: "/local-api/install-git-status" },
    install_ollama: { path: "/local-api/install-ollama", method: "POST" },
    install_ollama_status: { path: "/local-api/install-ollama-status" },
    set_comfyui_port: { path: "/local-api/set-comfyui-port", method: "POST" },
    set_comfyui_autostart: { path: "/local-api/set-comfyui-autostart", method: "POST" },
    set_comfyui_host: { path: "/local-api/set-comfyui-host", method: "POST" },
    set_ollama_host: { path: "/local-api/set-ollama-host", method: "POST" },
    get_ollama_host: { path: "/local-api/get-ollama-host" },
    install_custom_node: { path: "/local-api/install-custom-node", method: "POST" },
    // C60-S5: desktop app only (dev-server/remote-stubs.ts answers 501).
    install_lu_node_pack: { path: "/local-api/install-lu-node-pack", method: "POST" },
    workflow_fetch: { path: "/local-api/workflow-fetch", method: "POST" },
    // The node pack manager (Settings, Pictures and video, ComfyUI node packs) lives in Rust; the
    // plain vite server answers these three with the desktop-only 501.
    list_custom_nodes: { path: "/local-api/list-custom-nodes" },
    remove_custom_node: { path: "/local-api/remove-custom-node", method: "POST" },
    custom_node_log: { path: "/local-api/custom-node-log" },
    whisper_status: { path: "/local-api/transcribe-status" },
    install_whisper: { path: "/local-api/install-whisper", method: "POST" },
    install_whisper_status: { path: "/local-api/install-whisper" },
    // Bug B10: TTS install has no real dev-server backend (Piper pip + voice
    // download run only in the packaged app). Mapped so the browser surface gets
    // an honest "desktop-only" status instead of "Unknown backend command".
    install_tts: { path: "/local-api/install-tts", method: "POST" },
    install_tts_status: { path: "/local-api/install-tts" },
    // K7 (GH #135): the MLX image/video pipeline had NO dev-server route at
    // all, so any of these thrown from the browser dev surface (Mac running
    // `npm run dev` without Tauri) surfaced as "Unknown backend command: X"
    // instead of the same honest desktop-only answer install_tts already
    // gives. See dev-server/mlx-media-stubs.ts for the shared stub handler
    // and its reasoning; the systematic check behind this list is
    // dev-server/__tests__/mlx-media-endpoint-coverage.test.ts.
    // Desktop only, answered by a 501 stub in dev-server/remote-stubs.ts:
    // the Local API usage counter and the download speed limit live in Rust.
    local_api_usage: { path: "/local-api/local-api-usage" },
    set_download_limit: { path: "/local-api/set-download-limit", method: "POST" },
    set_engine_idle_unload: { path: "/local-api/set-engine-idle-unload", method: "POST" },
    // A137: the live memory meters of the Model Manager read the machine in
    // Rust; the dev server answers 501 and the meters stay away.
    memory_live: { path: "/local-api/memory-live" },
    mlx_status: { path: "/local-api/mlx-status" },
    mlx_start: { path: "/local-api/mlx-start", method: "POST" },
    mlx_unload: { path: "/local-api/mlx-unload", method: "POST" },
    mlx_generate: { path: "/local-api/mlx-generate", method: "POST" },
    mlx_generate_progress: { path: "/local-api/mlx-generate-progress" },
    mlx_generate_cancel: { path: "/local-api/mlx-generate-cancel", method: "POST" },
    mlx_enhance_prompt: { path: "/local-api/mlx-enhance-prompt", method: "POST" },
    mlx_upscale: { path: "/local-api/mlx-upscale", method: "POST" },
    mlx_loras: { path: "/local-api/mlx-loras" },
    mlx_loras_open_folder: { path: "/local-api/mlx-loras-open-folder", method: "POST" },
    mlx_lora_delete: { path: "/local-api/mlx-lora-delete", method: "POST" },
    mlx_output_trash: { path: "/local-api/mlx-output-trash", method: "POST" },
    // 3.1.4 (W15): "Open file location" in the large view of the gallery,
    // desktop only (Explorer or Finder); the dev server answers 501.
    mlx_output_reveal: { path: "/local-api/mlx-output-reveal", method: "POST" },
    reveal_comfy_output: { path: "/local-api/reveal-comfy-output", method: "POST" },
    // C27 (3.1.0): "Restore from the output folder" reads a local ComfyUI's
    // output folder from the Rust process; desktop-only answer in the browser.
    scan_comfy_output: { path: "/local-api/scan-comfy-output" },
    mlx_cutout: { path: "/local-api/mlx-cutout", method: "POST" },
    mlx_image_models: { path: "/local-api/mlx-image-models" },
    mlx_image_install_model: { path: "/local-api/mlx-image-install-model", method: "POST" },
    mlx_image_install_status: { path: "/local-api/mlx-image-install-status" },
    mlx_image_cancel_install: { path: "/local-api/mlx-image-cancel-install", method: "POST" },
    mlx_image_delete_model: { path: "/local-api/mlx-image-delete-model", method: "POST" },
    install_mlx_diffusion: { path: "/local-api/install-mlx-diffusion", method: "POST" },
    install_mlx_diffusion_status: { path: "/local-api/install-mlx-diffusion" },
    set_hf_token: { path: "/local-api/set-hf-token", method: "POST" },
    hf_token_present: { path: "/local-api/hf-token-present" },
    video_status: { path: "/local-api/video-status" },
    video_list_models: { path: "/local-api/video-list-models" },
    video_install_mlx: { path: "/local-api/video-install-mlx", method: "POST" },
    video_install_mlx_status: { path: "/local-api/video-install-mlx" },
    video_install_model: { path: "/local-api/video-install-model", method: "POST" },
    video_install_model_status: { path: "/local-api/video-install-model-status" },
    video_cancel_model_install: { path: "/local-api/video-cancel-model-install", method: "POST" },
    video_delete_model: { path: "/local-api/video-delete-model", method: "POST" },
    video_stage_start_image: { path: "/local-api/video-stage-start-image", method: "POST" },
    video_stage_motion_video: { path: "/local-api/video-stage-motion-video", method: "POST" },
    video_stage_voice: { path: "/local-api/video-stage-voice", method: "POST" },
    video_generate: { path: "/local-api/video-generate", method: "POST" },
    video_add_sound: { path: "/local-api/video-add-sound", method: "POST" },
    video_progress: { path: "/local-api/video-progress" },
    video_cancel: { path: "/local-api/video-cancel", method: "POST" },
    // W46: the scenes of a long video joined into one clip (Mac).
    video_join_clips: { path: "/local-api/video-join-clips", method: "POST" },
    // B18: the colour settle of a long clip runs in the desktop app only
    // (commands/video_settle.rs); the dev server answers 501.
    video_color_settle: { path: "/local-api/video-color-settle", method: "POST" },
    read_media_file: { path: "/local-api/read-media-file", method: "POST" },
    // A33: answered "not misspelled" by the dev server (system-routes.ts).
    spell_suggestions: { path: "/local-api/spell-suggestions", method: "POST" },
    // The music engine of the Mac (commands/music.rs), desktop only like the
    // MLX commands above: the dev server answers 501 (mlx-media-stubs.ts).
    mlx_music_status: { path: "/local-api/mlx-music-status" },
    mlx_music_install: { path: "/local-api/mlx-music-install", method: "POST" },
    mlx_music_install_status: { path: "/local-api/mlx-music-install-status" },
    mlx_music_cancel_install: { path: "/local-api/mlx-music-cancel-install", method: "POST" },
    mlx_music_delete: { path: "/local-api/mlx-music-delete", method: "POST" },
    mlx_music_generate: { path: "/local-api/mlx-music-generate", method: "POST" },
    mlx_music_stage_guide: { path: "/local-api/mlx-music-stage-guide", method: "POST" },
    mlx_music_progress: { path: "/local-api/mlx-music-progress" },
    mlx_music_cancel: { path: "/local-api/mlx-music-cancel", method: "POST" },
    // The 3D engine of the Mac (commands/mesh3d.rs, 3.1.0), desktop only:
    // the dev server answers 501 (mlx-media-stubs.ts).
    mlx_mesh3d_status: { path: "/local-api/mlx-mesh3d-status" },
    mlx_mesh3d_install: { path: "/local-api/mlx-mesh3d-install", method: "POST" },
    mlx_mesh3d_install_status: { path: "/local-api/mlx-mesh3d-install-status" },
    mlx_mesh3d_cancel_install: { path: "/local-api/mlx-mesh3d-cancel-install", method: "POST" },
    mlx_mesh3d_delete: { path: "/local-api/mlx-mesh3d-delete", method: "POST" },
    mlx_mesh3d_generate: { path: "/local-api/mlx-mesh3d-generate", method: "POST" },
    mlx_mesh3d_progress: { path: "/local-api/mlx-mesh3d-progress" },
    mlx_mesh3d_cancel: { path: "/local-api/mlx-mesh3d-cancel", method: "POST" },
    mlx_train_status: { path: "/local-api/mlx-train-status" },
    mlx_train_stage: { path: "/local-api/mlx-train-stage", method: "POST" },
    mlx_train_clear: { path: "/local-api/mlx-train-clear", method: "POST" },
    mlx_train_start: { path: "/local-api/mlx-train-start", method: "POST" },
    mlx_train_progress: { path: "/local-api/mlx-train-progress" },
    mlx_train_cancel: { path: "/local-api/mlx-train-cancel", method: "POST" },
    // Astra voice loop: installed and run by the Rust process only. Mapped so
    // the browser dev surface gets the desktop-only answer from
    // dev-server/voice-loop-stubs.ts instead of "Unknown backend command".
    voice_loop_requirements: { path: "/local-api/voice-loop-requirements" },
    voice_loop_install: { path: "/local-api/voice-loop-install", method: "POST" },
    voice_loop_install_status: { path: "/local-api/voice-loop-install-status" },
    voice_loop_install_cancel: { path: "/local-api/voice-loop-install-cancel", method: "POST" },
    voice_loop_status: { path: "/local-api/voice-loop-status" },
    engine_key_for: { path: "/local-api/engine-key-for", method: "POST" },
    voice_loop_start: { path: "/local-api/voice-loop-start", method: "POST" },
    voice_loop_set_voice: { path: "/local-api/voice-loop-set-voice", method: "POST" },
    voice_loop_install_language: { path: "/local-api/voice-loop-install-language", method: "POST" },
    voice_loop_voice_status: { path: "/local-api/voice-loop-voice-status" },
    voice_loop_voice_cancel: { path: "/local-api/voice-loop-voice-cancel", method: "POST" },
    voice_loop_stop: { path: "/local-api/voice-loop-stop", method: "POST" },
    // The "Whole computer" grant of a voice session lives in the Rust file
    // jail. The dev server has none to give and answers 501.
    fs_whole_computer: { path: "/local-api/fs-whole-computer", method: "POST" },
    fs_whole_computer_forget: { path: "/local-api/fs-whole-computer-forget", method: "POST" },
    // 3.1.7: an agent chat outside its folder (lib/agent-reach-live.ts). The
    // dev server keeps the agent in its folder and answers 501.
    fs_agent_reach: { path: "/local-api/fs-agent-reach", method: "POST" },
    fs_reach_info: { path: "/local-api/fs-reach-info", method: "POST" },
    // 3.1.8: "Allow this folder for this chat" on a stopped step
    // (lib/agent-block-live.ts). The dev server has no folder to grant.
    agent_folder_offer: { path: "/local-api/agent-folder-offer", method: "POST" },
    agent_folder_grant: { path: "/local-api/agent-folder-grant", method: "POST" },
    voice_loop_uninstall: { path: "/local-api/voice-loop-uninstall", method: "POST" },
    // REA, the reverse engineering plugin of the agents: the pinned package
    // is fetched and checked by the Rust process only (commands/plugin_rea.rs).
    plugin_rea_status: { path: "/local-api/plugin-rea-status" },
    mcp_child_path: { path: "/local-api/mcp-child-path" },
    plugin_rea_fetch: { path: "/local-api/plugin-rea-fetch", method: "POST" },
    plugin_rea_guard: { path: "/local-api/plugin-rea-guard", method: "POST" },
    // Astra computer use: mouse, keyboard and screen belong to the Rust
    // process. Mapped for the same reason as the voice loop above; the
    // answers come from dev-server/computer-stubs.ts.
    computer_status: { path: "/local-api/computer-status" },
    computer_permissions: { path: "/local-api/computer-permissions" },
    computer_permission_request: { path: "/local-api/computer-permission-request", method: "POST" },
    computer_permission_reset: { path: "/local-api/computer-permission-reset", method: "POST" },
    computer_chat_ask: { path: "/local-api/computer-chat-ask", method: "POST" },
    computer_chat_answer: { path: "/local-api/computer-chat-answer", method: "POST" },
    computer_session_begin: { path: "/local-api/computer-session-begin", method: "POST" },
    computer_session_allow_app: { path: "/local-api/computer-session-allow-app", method: "POST" },
    computer_session_revoke_app: { path: "/local-api/computer-session-revoke-app", method: "POST" },
    computer_session_set_autonomous: { path: "/local-api/computer-session-set-autonomous", method: "POST" },
    computer_session_end: { path: "/local-api/computer-session-end", method: "POST" },
    computer_stop: { path: "/local-api/computer-stop", method: "POST" },
    computer_request_attention: { path: "/local-api/computer-request-attention", method: "POST" },
    computer_guard: { path: "/local-api/computer-guard" },
    computer_windows: { path: "/local-api/computer-windows" },
    computer_screen: { path: "/local-api/computer-screen", method: "POST" },
    computer_action: { path: "/local-api/computer-action", method: "POST" },
    computer_tree: { path: "/local-api/computer-tree", method: "POST" },
    computer_pause: { path: "/local-api/computer-pause", method: "POST" },
    computer_takeover_answer: { path: "/local-api/computer-takeover-answer", method: "POST" },
    computer_watch: { path: "/local-api/computer-watch" },
    computer_surface: { path: "/local-api/computer-surface", method: "POST" },
    computer_surface_corner: { path: "/local-api/computer-surface-corner", method: "POST" },
    transcribe: { path: "/local-api/transcribe", method: "POST" },
    transcribe_external: { path: "/local-api/transcribe-external", method: "POST" },
    // Parakeet dictation (#233) is desktop only; the dev server answers 501.
    parakeet_status: { path: "/local-api/parakeet-status" },
    parakeet_install: { path: "/local-api/parakeet-install", method: "POST" },
    parakeet_cancel: { path: "/local-api/parakeet-cancel", method: "POST" },
    parakeet_stop: { path: "/local-api/parakeet-stop", method: "POST" },
    parakeet_transcribe: { path: "/local-api/parakeet-transcribe", method: "POST" },
    // Edit Audio (#308) is desktop only as well; the dev server answers 501.
    audio_edit_ready: { path: "/local-api/audio-edit-ready" },
    audio_edit_pick: { path: "/local-api/audio-edit-pick", method: "POST" },
    audio_edit_transcribe: { path: "/local-api/audio-edit-transcribe", method: "POST" },
    audio_edit_render: { path: "/local-api/audio-edit-render", method: "POST" },
    audio_edit_job: { path: "/local-api/audio-edit-job", method: "POST" },
    audio_edit_cancel: { path: "/local-api/audio-edit-cancel", method: "POST" },
    audio_edit_reveal: { path: "/local-api/audio-edit-reveal", method: "POST" },
    execute_code: { path: "/local-api/execute-code", method: "POST" },
    // file_read / file_write: ABSICHTLICH NICHT HIER. Die beiden Dev-Endpunkte
    // sind entfernt (siehe vite.config.ts), weil sie keinen Aufrufer mehr
    // hatten und eine dritte, von Rust abweichende Pfadregel waren. Ein Eintrag
    // ohne Endpunkt waere schlimmer als keiner: `backendCall('file_read', …)`
    // liefe dann im Dev-Modus in einen nackten HTTP 404, statt mit
    // "Unknown backend command: file_read" zu sagen, was los ist. Der Weg auf
    // die Platte ist fs_read / fs_write.
    download_model: { path: "/local-api/download-model", method: "POST" },
    download_model_to_path: { path: "/local-api/download-model-to-path", method: "POST" },
    detect_model_path: { path: "/local-api/detect-model-path", method: "POST" },
    check_model_sizes: { path: "/local-api/check-model-sizes", method: "POST" },
    delete_comfy_model: { path: "/local-api/delete-comfy-model", method: "POST" },
    // D1: Details for a ComfyUI file. Rust only, the dev server answers 501.
    comfy_model_info: { path: "/local-api/comfy-model-info", method: "POST" },
    // W69: which other computers use the model folder. Rust only.
    shared_folder_status: { path: "/local-api/shared-folder-status", method: "POST" },
    // C41 / C17: show a model file in the file manager, and what Delete would
    // take for an LU Engine row. Rust only, the dev server answers 501.
    comfy_model_reveal: { path: "/local-api/comfy-model-reveal", method: "POST" },
    // A26 (3.1.0): Settings → Chat Backup, clear the chats only the backup
    // holds and show its folder. Rust only, the dev server answers 501.
    chat_backup_clear: { path: "/local-api/chat-backup-clear", method: "POST" },
    chat_backup_reveal: { path: "/local-api/chat-backup-reveal", method: "POST" },
    bundled_model_delete_plan: { path: "/local-api/bundled-model-delete-plan", method: "POST" },
    // Check files and Repair (GH #113): Rust only, the dev server answers
    // 501 (dev-server/remote-stubs.ts).
    verify_model_files: { path: "/local-api/verify-model-files", method: "POST" },
    verify_model_files_status: { path: "/local-api/verify-model-files-status", method: "POST" },
    verify_model_files_cancel: { path: "/local-api/verify-model-files-cancel", method: "POST" },
    trash_model_file: { path: "/local-api/trash-model-file", method: "POST" },
    // The training photos of a local character live in the Rust process; the
    // dev server answers 501 (dev-server/remote-stubs.ts).
    character_photos: { path: "/local-api/character-photos", method: "POST" },
    // The LoRA folder of this machine and a LoRA file dropped on "New
    // character" (3.1.0) are the Rust process's too; the dev server answers
    // 501 (dev-server/remote-stubs.ts), and the page asks only in the app.
    character_lora_folder: { path: "/local-api/character-lora-folder", method: "POST" },
    character_lora_folder_open: { path: "/local-api/character-lora-folder-open", method: "POST" },
    character_lora_import: { path: "/local-api/character-lora-import", method: "POST" },
    character_lora_import_cancel: { path: "/local-api/character-lora-import-cancel", method: "POST" },
    // The GGUF file dialog of the Model Manager is native (D17); the dev
    // server answers 501 (dev-server/remote-stubs.ts).
    pick_gguf_file: { path: "/local-api/pick-gguf-file", method: "POST" },
    // 3.0.8 (A2): the card per task lives in the Rust process (it forwards
    // it to the spawns); the dev server answers 501 (dev-server/remote-stubs.ts).
    set_gpu_roles: { path: "/local-api/set-gpu-roles", method: "POST" },
    describe_gpu_roles: { path: "/local-api/describe-gpu-roles" },
    // Remove refusals (A14): Python processes the Rust side starts and owns.
    // Neuron tweaker (3.0.9, P11): desktop only, stubbed 501 in dev-server.
    neuron_presets: { path: "/local-api/neuron-presets" },
    neuron_info: { path: "/local-api/neuron-info", method: "POST" },
    neuron_build: { path: "/local-api/neuron-build", method: "POST" },
    neuron_feature_add: { path: "/local-api/neuron-feature-add", method: "POST" },
    neuron_mlp_add: { path: "/local-api/neuron-mlp-add", method: "POST" },
    neuron_delete: { path: "/local-api/neuron-delete", method: "POST" },
    neuron_sae_download: { path: "/local-api/neuron-sae-download", method: "POST" },
    neuron_sae_search: { path: "/local-api/neuron-sae-search", method: "POST" },
    neuron_status: { path: "/local-api/neuron-status" },
    neuron_cancel: { path: "/local-api/neuron-cancel", method: "POST" },
    neuron_dismiss: { path: "/local-api/neuron-dismiss", method: "POST" },
    neuron_apply: { path: "/local-api/neuron-apply", method: "POST" },
    // 3.1.0: Neurons as a plugin, its on/off switch in Rust.
    neuron_plugin_set: { path: "/local-api/neuron-plugin-set", method: "POST" },
    neuron_plugin_status: { path: "/local-api/neuron-plugin-status" },
    neuron_compare: { path: "/local-api/neuron-compare", method: "POST" },
    abliterate_plan: { path: "/local-api/abliterate-plan", method: "POST" },
    abliterate_start: { path: "/local-api/abliterate-start", method: "POST" },
    abliterate_status: { path: "/local-api/abliterate-status" },
    abliterate_cancel: { path: "/local-api/abliterate-cancel", method: "POST" },
    abliterate_dismiss: { path: "/local-api/abliterate-dismiss", method: "POST" },
    abliterate_runs: { path: "/local-api/abliterate-runs" },
    abliterate_trash_copy: { path: "/local-api/abliterate-trash-copy", method: "POST" },
    download_progress: { path: "/local-api/download-progress" },
    pause_download: { path: "/local-api/pause-download", method: "POST" },
    cancel_download: { path: "/local-api/cancel-download", method: "POST" },
    resume_download: { path: "/local-api/resume-download", method: "POST" },
    web_search: { path: "/local-api/web-search", method: "POST" },
    search_status: { path: "/local-api/search-status" },
    install_searxng: { path: "/local-api/install-searxng", method: "POST" },
    searxng_status: { path: "/local-api/install-searxng" },
    ollama_search: { path: "/ollama-search" },
    fetch_external: { path: "/local-api/proxy-download" },
    fetch_external_bytes: { path: "/local-api/proxy-download" },
    // Remote Access
    start_remote_server: { path: "/local-api/start-remote-server", method: "POST" },
    stop_remote_server: { path: "/local-api/stop-remote-server", method: "POST" },
    remote_server_status: { path: "/local-api/remote-server-status" },
    regenerate_remote_token: { path: "/local-api/regenerate-remote-token", method: "POST" },
    remote_qr_code: { path: "/local-api/remote-qr-code" },
    remote_connected_devices: { path: "/local-api/remote-connected-devices" },
    set_remote_permissions: { path: "/local-api/set-remote-permissions", method: "POST" },
    set_remote_page_title: { path: "/local-api/set-remote-page-title", method: "POST" },
    set_remote_share_clock: { path: "/local-api/set-remote-share-clock", method: "POST" },
    start_tunnel: { path: "/local-api/start-tunnel", method: "POST" },
    stop_tunnel: { path: "/local-api/stop-tunnel", method: "POST" },
    tunnel_status: { path: "/local-api/tunnel-status" },
    // Sealed channel (REMOTE-PROTOKOLL v2): desktop only, 501 in the dev
    // server (dev-server/remote-stubs.ts).
    remote_pairing_qr: { path: "/local-api/remote-pairing-qr" },
    remote_pairing_window: { path: "/local-api/remote-pairing-window", method: "POST" },
    remote_paired_devices: { path: "/local-api/remote-paired-devices" },
    remote_forget_device: { path: "/local-api/remote-forget-device", method: "POST" },
    remote_set_device_rights: { path: "/local-api/remote-set-device-rights", method: "POST" },
    remote_set_new_device_rights: { path: "/local-api/remote-set-new-device-rights", method: "POST" },
    remote_firewall_status: { path: "/local-api/remote-firewall-status" },
    remote_firewall_allow: { path: "/local-api/remote-firewall-allow", method: "POST" },
    remote_pair_decide: { path: "/local-api/remote-pair-decide", method: "POST" },
    remote_pair_requests: { path: "/local-api/remote-pair-requests" },
    remote_set_anywhere: { path: "/local-api/remote-set-anywhere", method: "POST" },
    remote_set_legacy_access: { path: "/local-api/remote-set-legacy-access", method: "POST" },
    remote_signin_requests: { path: "/local-api/remote-signin-requests" },
    remote_signin_decide: { path: "/local-api/remote-signin-decide", method: "POST" },
    // Create over the desktop (lib/remote-create-runner.ts): desktop only,
    // the dev server answers with the same Remote stub.
    remote_create_progress: { path: "/local-api/remote-create-progress", method: "POST" },
    remote_create_finish: { path: "/local-api/remote-create-finish", method: "POST" },
    remote_create_capabilities_reply: { path: "/local-api/remote-create-capabilities-reply", method: "POST" },
    remote_create_gallery_reply: { path: "/local-api/remote-create-gallery-reply", method: "POST" },
    // Shared chats (lib/remote-chats-bridge.ts): desktop only.
    remote_chats_sync: { path: "/local-api/remote-chats-sync", method: "POST" },
    remote_chats_event: { path: "/local-api/remote-chats-event", method: "POST" },
    remote_chats_reply: { path: "/local-api/remote-chats-reply", method: "POST" },
    // Watchers (src-tauri/src/watchers.rs): the clock and the notification
    // are Rust, so the dev server answers with the desktop-only stub.
    watchers_list: { path: "/local-api/watchers-list" },
    watchers_create: { path: "/local-api/watchers-create", method: "POST" },
    watchers_update: { path: "/local-api/watchers-update", method: "POST" },
    watchers_delete: { path: "/local-api/watchers-delete", method: "POST" },
    watchers_run_now: { path: "/local-api/watchers-run-now", method: "POST" },
    watchers_finished: { path: "/local-api/watchers-finished", method: "POST" },
    watchers_runner_ready: { path: "/local-api/watchers-runner-ready", method: "POST" },
    watchers_dismiss_hint: { path: "/local-api/watchers-dismiss-hint", method: "POST" },
    watchers_notify: { path: "/local-api/watchers-notify", method: "POST" },
    // Device tests only (Cargo feature e2e-remote); other builds have no such command.
    remote_e2e_mode: { path: "/local-api/remote-e2e-mode" },
    remote_create_cancel: { path: "/local-api/remote-create-cancel", method: "POST" },
    remote_create_snapshot: { path: "/local-api/remote-create-snapshot" },
    // Agent tools (Phase 1 — new commands)
    shell_execute: { path: "/local-api/shell-execute", method: "POST" },
    // T1: a shell_execute that outran its timeout runs on as a task in the
    // dev server too (dev-server/exec-routes.ts), so the bench can read and
    // stop it like the app does.
    shell_task_status: { path: "/local-api/shell-task-status", method: "POST" },
    shell_task_kill: { path: "/local-api/shell-task-kill", method: "POST" },
    shell_task_list: { path: "/local-api/shell-task-list", method: "POST" },
    // The Terminal view of the right panel (4.0.0). A shell needs the app's
    // Rust process; the dev server says so (dev-server/pty-stubs.ts).
    pty_open: { path: "/local-api/pty-open", method: "POST" },
    pty_write: { path: "/local-api/pty-write", method: "POST" },
    pty_resize: { path: "/local-api/pty-resize", method: "POST" },
    pty_close: { path: "/local-api/pty-close", method: "POST" },
    fs_read: { path: "/local-api/fs-read", method: "POST" },
    // Capped, jailed byte read for the Explorer image preview (2.6.6 C3).
    // Without this entry the browser dev surface answered "Unknown backend
    // command" and every preview fell over.
    fs_read_bytes: { path: "/local-api/fs-read-bytes", method: "POST" },
    fs_write: { path: "/local-api/fs-write", method: "POST" },
    // One base64 chunk of a file attached in the chat, on its way into the
    // working folder (3.0.5, lib/chat-files.ts).
    fs_write_bytes: { path: "/local-api/fs-write-bytes", method: "POST" },
    fs_list: { path: "/local-api/fs-list", method: "POST" },
    fs_search: { path: "/local-api/fs-search", method: "POST" },
    fs_info: { path: "/local-api/fs-info", method: "POST" },
    system_info: { path: "/local-api/system-info" },
    process_list: { path: "/local-api/process-list" },
    screenshot: { path: "/local-api/screenshot" },
  };

  const endpoint = endpointMap[command];
  if (!endpoint) {
    throw new Error(`Unknown backend command: ${command}`);
  }

  const method = options?.method || endpoint.method || "GET";
  const fetchOptions: RequestInit = { method };
  const headers: Record<string, string> = { "x-locally-uncensored": "true" };

  if (options?.body) {
    fetchOptions.body = options.body;
    if (options.headers) {
      Object.assign(headers, options.headers);
    }
  } else if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    fetchOptions.body = JSON.stringify(args || {});
  }
  fetchOptions.headers = headers;

  // For GET with args, append as query params
  let url = endpoint.path;
  if (args && method === "GET") {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(args)) {
      params.set(key, String(value));
    }
    url += `?${params.toString()}`;
  }

  const res = await fetch(url, fetchOptions);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

/**
 * Configurable Ollama base URL. Default `http://localhost:11434`.
 * Can be set to any URL so users can point LU at a remote Ollama
 * (e.g. LAN machine, Docker container, cluster node). Supports the
 * OLLAMA_HOST env var on Tauri startup via the Rust side, and GUI-
 * configured endpoint via `set_ollama_host` — whichever comes last
 * wins, matching how other providers behave.
 *
 * Stored without trailing slash so `${_ollamaBase}/api${path}` never
 * produces a double slash.
 */
let _ollamaBase = 'http://localhost:11434';

/** Accepts bare host:port, scheme-less host, or full URL. Returns a full URL
 *  LU can connect to: 0.0.0.0 becomes 127.0.0.1 (see lib/ollama-address.ts). */
export function normalizeOllamaBase(input: string): string {
  return ollamaTarget(input, 'saved')
}

export function setOllamaBase(input: string) {
  _ollamaBase = normalizeOllamaBase(input)
}
export function getOllamaBase(): string { return _ollamaBase }

export function isOllamaLocal(): boolean {
  try {
    const h = new URL(_ollamaBase).hostname.toLowerCase()
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '0.0.0.0'
  } catch {
    return true
  }
}

/** Get the base URL for Ollama API calls.
 *  - Tauri: `${_ollamaBase}/api${path}` — honors GUI + env var.
 *  - Dev: `/api${path}` — Vite proxy target is set from OLLAMA_HOST env var
 *    at dev-server startup time.
 */
export function ollamaUrl(path: string): string {
  if (isTauri()) {
    return `${_ollamaBase}/api${path}`;
  }
  return `/api${path}`;
}

/** Configurable ComfyUI port — default 8188, can be changed at runtime */
let _comfyPort = 8188;
export function setComfyPort(port: number) { _comfyPort = port; }
export function getComfyPort(): number { return _comfyPort; }

/**
 * Configurable ComfyUI host — default "localhost".
 * Can be set to any hostname/IP so users can point LU at a remote ComfyUI
 * (e.g. headless server, Docker container on another box, LAN machine).
 * When the host is non-local, Settings hides Start/Stop/Restart controls
 * because LU can't manage the lifecycle of a remote Python process.
 */
let _comfyHost = 'localhost';
export function setComfyHost(host: string) {
  // Never allow empty — that would produce "http://:8188" which breaks fetch.
  _comfyHost = (host && host.trim()) ? host.trim() : 'localhost';
}
export function getComfyHost(): string { return _comfyHost; }
export function isComfyLocal(): boolean {
  const h = _comfyHost.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0';
}

/** Get the base URL for ComfyUI API calls */
export function comfyuiUrl(path: string): string {
  if (isTauri()) {
    return `http://${_comfyHost}:${_comfyPort}${path}`;
  }
  return `/comfyui${path}`;
}

/**
 * Web-build fallback for a relative ComfyUI media URL (a user 2026-06-08 chat,
 * 2026-06-25 Create page). In the browser build, media URLs are the RELATIVE
 * Vite-proxy path (`/comfyui/view?…`). That loads fine under `npm run dev`, but
 * a static host — or a reverse-proxy / SSH tunnel in front of a remote ComfyUI —
 * can mishandle the `<video>` byte-range subrequest and never paint it, while a
 * plain `<img>` GET and a direct top-level navigation to the same URL still work
 * (exactly a user's "video not in gallery, direct link works" report). When the
 * relative load fires onError, retry with an ABSOLUTE URL straight to the
 * ComfyUI host — `<img>`/`<video>` display is not CORS-gated, so it needs no
 * proxy. Tauri URLs are already absolute (never start with '/') and pass through
 * untouched. The chat path (ToolCallBlock) has shipped this since 2026-06-08;
 * this is the same logic, shared so the Create-page renderers match it. */
export function comfyAbsoluteFallback(url: string): string {
  if (!url.startsWith('/')) return url;
  const path = url.startsWith('/comfyui/') ? url.slice('/comfyui'.length) : url;
  return `http://${_comfyHost}:${_comfyPort}${path}`;
}

/** Get the WebSocket URL for ComfyUI */
export function comfyuiWsUrl(): string {
  return `ws://${_comfyHost}:${_comfyPort}/ws`;
}

/** Download a ComfyUI output file — works in both dev and Tauri mode */
export async function downloadComfyFile(filename: string, subfolder: string = '', type: string = 'output'): Promise<void> {
  const params = new URLSearchParams({ filename, subfolder, type })
  const url = comfyuiUrl(`/view?${params.toString()}`)

  if (!isTauri()) {
    // Dev mode: direct anchor download
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    return
  }

  // Tauri mode: fetch the bytes through the proxy, then a NATIVE Save-As dialog.
  // The old blob-URL + anchor-click pattern is UNRELIABLE in WebView2 — the
  // webview navigates to the blob URL instead of saving it, so clicking Download
  // did nothing (2026-06-12: "der download button geht nicht für video und
  // image mcp"). save_binary_file_dialog writes the real bytes to the chosen path
  // (same native dialog the chat file-artifact card uses, which works).
  const invoke = await getInvoke()
  try {
    const bytes = await invoke('proxy_localhost_stream', {
      url,
      method: 'GET',
      body: null,
    }) as number[]
    const ext = filename.includes('.') ? filename.split('.').pop()! : 'bin'
    // Returns the chosen path, or null if the user cancelled — nothing to do then.
    await invoke('save_binary_file_dialog', {
      bytes,
      defaultName: filename,
      extension: ext,
      extLabel: ext.toUpperCase(),
    })
  } catch (err) {
    log.error('[downloadComfyFile] Failed', { err })
    // Last-resort fallback: blob-anchor (unreliable in WebView2, but better than
    // a silent no-op if the native dialog command is somehow unavailable).
    try {
      const bytes = await invoke('proxy_localhost_stream', { url, method: 'GET', body: null }) as number[]
      const blobUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)]))
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = filename
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(blobUrl)
    } catch { /* give up */ }
  }
}

// ── Provider key keychain (H5) ──────────────────────────────────
// Thin wrappers over the Rust secret_* commands (Windows Credential Manager /
// macOS Keychain / on Linux the Secret Service, else a 0600 file, GitHub
// #226). They reject on the web build (no Tauri), which is how providerStore
// detects "no keychain here" and falls back to the obfuscated-localStorage
// path.
export async function secretSet(account: string, value: string): Promise<void> {
  if (!isTauri()) throw new Error('keychain unavailable (web build)')
  const invoke = await getInvoke()
  await invoke('secret_set', { account, value })
}

export async function secretGet(account: string): Promise<string | null> {
  if (!isTauri()) throw new Error('keychain unavailable (web build)')
  const invoke = await getInvoke()
  return (await invoke('secret_get', { account })) as string | null
}

export async function secretDelete(account: string): Promise<void> {
  if (!isTauri()) throw new Error('keychain unavailable (web build)')
  const invoke = await getInvoke()
  await invoke('secret_delete', { account })
}

/**
 * Where `secretSet` puts a value on this machine: the platform's credential
 * store (`os`), a file only this user can read (`file`, Linux without a
 * Secret Service, `path` names it), or nowhere Rust-side (`none`).
 */
export interface SecretStoreInfo {
  kind: 'os' | 'file' | 'none'
  path?: string | null
}

export async function secretStoreInfo(): Promise<SecretStoreInfo> {
  if (!isTauri()) return { kind: 'none' }
  const invoke = await getInvoke()
  return (await invoke('secret_store_info')) as SecretStoreInfo
}

// ── Parked provider key keychain (R9) ────────────────────────────
// Same vault as secretSet/Get/Delete above, but a second, narrower namespace
// (Rust: PARKED_PREFIX "parked-key:") for a backend that is NOT one of the
// four fixed provider slots, e.g. an OpenAI-compatible backend the shared
// `openai` slot just displaced. `backendId` must already be a valid slug
// ([a-z0-9-]{1,64}, see lib/parked-key.ts) before it reaches here; an
// invalid one is rejected on the Rust side with an error starting
// "refused:", which never echoes the id or the value, and is a caller bug,
// not a "no keychain here" signal (that is "keychain unavailable"/
// "keychain unsupported", same two strings secretSet/Get/Delete's callers
// already check for).
export async function secretParkSet(backendId: string, value: string): Promise<void> {
  if (!isTauri()) throw new Error('keychain unavailable (web build)')
  const invoke = await getInvoke()
  await invoke('secret_park_set', { backendId, value })
}

export async function secretParkGet(backendId: string): Promise<string | null> {
  if (!isTauri()) throw new Error('keychain unavailable (web build)')
  const invoke = await getInvoke()
  return (await invoke('secret_park_get', { backendId })) as string | null
}

export async function secretParkDelete(backendId: string): Promise<void> {
  if (!isTauri()) throw new Error('keychain unavailable (web build)')
  const invoke = await getInvoke()
  await invoke('secret_park_delete', { backendId })
}

// OAuth loopback (LU Cloud Google/GitHub login): bind a 127.0.0.1 port from
// the fixed ladder, then await the browser round-trip. Rust side single-shots
// the accept; the returned string is the raw callback query (code=… / error=…).
export async function oauthStart(): Promise<number> {
  if (!isTauri()) throw new Error('OAuth loopback unavailable (web build)')
  const invoke = await getInvoke()
  return (await invoke('oauth_start')) as number
}

export async function oauthWait(port: number, timeoutSecs: number): Promise<string> {
  if (!isTauri()) throw new Error('OAuth loopback unavailable (web build)')
  const invoke = await getInvoke()
  return (await invoke('oauth_wait', { port, timeoutSecs })) as string
}

/** Fetch an external URL as text — works in both Tauri and dev mode */
export async function fetchExternal(url: string, authToken?: string | null): Promise<string> {
  if (isTauri()) {
    const invoke = await getInvoke();
    // Rust sends this as a Bearer header and only to a CivitAI host. The web
    // path below deliberately sends NO token: the dev proxy takes the URL as a
    // query parameter, and a credential in a query parameter is a credential in
    // every log that quotes it. An anonymous CivitAI search still works, it is
    // only filtered and rate limited.
    return invoke('fetch_external', { url, authToken: authToken ?? null }) as Promise<string>;
  }
  const res = await fetch(`/local-api/proxy-download?url=${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** Fetch an external URL as bytes — works in both Tauri and dev mode */
export async function fetchExternalBytes(url: string): Promise<ArrayBuffer> {
  if (isTauri()) {
    const invoke = await getInvoke();
    const bytes = await invoke('fetch_external_bytes', { url }) as number[];
    return new Uint8Array(bytes).buffer;
  }
  const res = await fetch(`/local-api/proxy-download?url=${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.arrayBuffer();
}

/**
 * Fetch a localhost URL as raw bytes (Tauri-aware). Used to pull a generated
 * ComfyUI image back so a vision-capable chat model can actually SEE it. In
 * Tauri the browser can't fetch localhost directly (CORS) so we route through
 * the Rust byte proxy; in dev a plain fetch works.
 */
export async function fetchLocalhostBytes(url: string): Promise<Uint8Array<ArrayBuffer>> {
  if (isTauri()) {
    const invoke = await getInvoke()
    const bytes = (await invoke('proxy_localhost_stream', { url, method: 'GET', body: null })) as number[]
    return new Uint8Array(bytes)
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

/**
 * True only for URLs that are safe to hand to the OS shell / a new window:
 * http, https, or mailto. Rejects file://, custom protocol handlers, UNC
 * paths, javascript:/data: URIs, and relative paths (no base = throws). This
 * is the guard for the main "untrusted text (model/web link) → native action"
 * bridge: a markdown link like `[results](file:///C:/Windows/System32/calc.exe)`
 * must never reach `plugin:shell|open`.
 */
export function isSafeExternalUrl(url: string): boolean {
  try {
    const proto = new URL(url).protocol
    return proto === 'http:' || proto === 'https:' || proto === 'mailto:'
  } catch {
    return false
  }
}

/** Open a URL in the system's default browser (works in both dev and Tauri) */
export async function openExternal(url: string): Promise<void> {
  if (!isSafeExternalUrl(url)) {
    console.warn('[openExternal] blocked non-web URL:', url)
    return
  }
  if (isMobile()) {
    // A phone has no shell: `plugin:shell|open` starts a program, and an
    // iPhone has none to start. The plugin lu-native asks the system itself
    // (UIApplication.open, Intent ACTION_VIEW), the opener of the phone shell.
    const native = await import('../lib/lu-native')
    await native.openExternal(url)
    return
  }
  if (isTauri()) {
    // Use Tauri's invoke to open URL in system browser via shell plugin
    const invoke = await getInvoke()
    try {
      await invoke('plugin:shell|open', { path: url })
    } catch {
      // Fallback if plugin command format differs
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

/** Git availability for the Codex coding view (v2.5.0). */
export interface GitStatus {
  installed: boolean
  native: boolean
  version?: string | null
  hint?: string | null
  download_url: string
}

/**
 * Check whether `git` is available so the Codex view can show an install
 * banner when it's missing. In a plain browser (dev without Tauri) we assume
 * git is present so the banner never shows during web-only development.
 */
export async function checkGitInstalled(): Promise<GitStatus> {
  if (!isTauri()) {
    return { installed: true, native: true, download_url: 'https://git-scm.com/downloads' }
  }
  const invoke = await getInvoke()
  return (await invoke('check_git_installed')) as GitStatus
}

// ── LAN / private-host detection + proxy registration (Bug A / GH #49) ──────
//
// A LAN OpenAI-compat endpoint (LM Studio / vLLM bound to 0.0.0.0 and reached
// over the network as e.g. http://192.168.1.50:1234) cannot be fetched directly
// from the Tauri webview: the CSP `connect-src` only whitelists localhost +
// 127.0.0.1, and the backend doesn't send CORS headers for the tauri.localhost
// origin. So those requests must go through the Rust proxy, exactly like
// Ollama/ComfyUI. These helpers classify a host (proxy vs direct fetch) and
// register the host with the proxy's allow-list (validate_proxy_url).

/** Strip IPv6 brackets and lowercase. */
function _canonHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
}

/** localhost / loopback — always proxy-allowed, no registration needed. */
export function isLoopbackHost(hostname: string): boolean {
  const h = _canonHost(hostname)
  return h === 'localhost' || h === '127.0.0.1' || h === '::1'
    || h === '0.0.0.0' || h.endsWith('.localhost')
}

/**
 * True for localhost AND private/LAN addresses: RFC1918 (10/8, 172.16/12,
 * 192.168/16), CGNAT/Tailscale (100.64/10), IPv6 ULA (fc00::/7) + link-local
 * (fe80::/10), the common LAN DNS suffixes, and bare machine names (no dots).
 *
 * Deliberately NOT treated as LAN: IPv4 link-local 169.254/16. It is never a
 * real LLM backend and 169.254.169.254 is the classic cloud-metadata SSRF
 * target — the Rust proxy hard-blocks it regardless.
 */
export function isPrivateOrLanHost(hostname: string): boolean {
  const h = _canonHost(hostname)
  if (!h) return false
  if (isLoopbackHost(h)) return true
  if (/\.(local|lan|internal|intra|home|home\.arpa)$/.test(h)) return true
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const a = +v4[1], b = +v4[2]
    if (a > 255 || b > 255 || +v4[3] > 255 || +v4[4] > 255) return false
    if (a === 169 && b === 254) return false        // link-local / metadata: not LAN
    if (a === 10) return true                        // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
    if (a === 192 && b === 168) return true          // 192.168.0.0/16
    if (a === 127) return true                       // loopback
    if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT (Tailscale)
    return false                                     // public IPv4
  }
  if (h.includes(':')) {                             // IPv6 literal
    if (/^f[cd]/.test(h)) return true                // fc00::/7 unique-local
    if (/^fe[89ab]/.test(h)) return true             // fe80::/10 link-local
    return false                                     // public IPv6
  }
  if (!h.includes('.')) return true                  // bare LAN machine name (nas, mypc)
  return false                                       // FQDN → public/cloud
}

/** Lowercase hostname from a URL, or '' if unparseable. */
export function hostnameOf(url: string): string {
  try { return _canonHost(new URL(url).hostname) } catch { return '' }
}

/**
 * Hosts the webview is allowed to fetch DIRECTLY. Mirrors `connect-src` in
 * src-tauri/tauri.conf.json — keep the two in sync. Everything else has to take
 * the Rust proxy, because the pinned CSP kills the request inside the webview
 * before it reaches the network. That is why a user's own cloud endpoint (a
 * custom OpenAI-compatible provider on their domain, or a vendor LU ships no
 * preset for) used to fail with an unexplainable network error.
 */
const CSP_DIRECT_HOSTS = new Set([
  'lu-labs.ai',
  'lrrhheztdytyfpizvuup.supabase.co',
  'openrouter.ai',
  'api.openai.com',
  'api.groq.com',
  'api.together.xyz',
  'api.deepseek.com',
  'api.mistral.ai',
  'api.minimax.io',
  'api.anthropic.com',
  'ollama.com',
  'huggingface.co',
  'civitai.com',
])

export function isDirectFetchAllowed(hostname: string): boolean {
  const h = _canonHost(hostname)
  if (!h) return false
  return CSP_DIRECT_HOSTS.has(h)
    || h.endsWith('.huggingface.co')
    || h.endsWith('.civitai.com')
}

// Hosts already registered with the proxy this session (avoid duplicate IPC).
const _registeredProxyHosts = new Set<string>()

/**
 * Ensure the Rust proxy's allow-list contains this endpoint's host so
 * `proxy_localhost` will forward to a user-configured LAN backend. No-op for
 * loopback (already allowed), in browser dev mode (no Rust proxy), and for
 * hosts already registered this session. Best-effort: a failure (e.g. an older
 * build without the command) is swallowed — the direct-fetch fallback applies.
 */
export async function ensureProxyAllowsHost(baseUrl: string): Promise<void> {
  if (!isTauri()) return
  const host = hostnameOf(baseUrl)
  if (!host || isLoopbackHost(host)) return
  if (_registeredProxyHosts.has(host)) return
  try {
    const invoke = await getInvoke()
    await invoke('register_openai_host', { host })
    _registeredProxyHosts.add(host)
  } catch (err) {
    log.warn('[ensureProxyAllowsHost] proxy host registration failed', { host, err: String(err) })
  }
}
