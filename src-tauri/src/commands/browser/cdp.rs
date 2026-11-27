//! C53 (3.1.4): LU's scripts in a world of their own on Windows.
//!
//! WebView2's `ExecuteScript` runs in the world of the page: a page could read
//! or replace the element store and bend `click`, `value` or `requestSubmit`.
//! macOS has `WKContentWorld`; WebView2 has the DevTools protocol built in
//! (`ICoreWebView2::CallDevToolsProtocolMethod`, no port is opened). The same
//! isolated world Chrome extensions use comes from there:
//!
//! 1. `Page.getFrameTree`: the id of the main frame.
//! 2. `Page.createIsolatedWorld`: a world of LU's own in that frame.
//! 3. `Runtime.evaluate` with that `contextId`: every snapshot, plan and act.
//!
//! The world is kept per page load (`BrowserState::starts`): the element store
//! of a snapshot must still be there for the plan and the act after it. A new
//! page load means a new world; a world whose page went away is never used
//! again.
//!
//! Everything here is plain logic over JSON and a small [`Cdp`] trait, so it is
//! tested on any system against a stand-in. The Windows half
//! (`platform::eval_native`) only sends the calls. It stays off until the box
//! has shown it works ([`WINDOWS_ISOLATED_WORLD`]).
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use serde_json::{json, Value};
use std::sync::{Arc, LazyLock, Mutex};

/// Switched on only after the box has shown the isolated world works
/// (WINDOWS-BLOCK-C53.md). Until then Windows reads through `ExecuteScript`
/// exactly as in 3.1.3, and acting stays refused there.
pub(crate) const WINDOWS_ISOLATED_WORLD: bool = false;

/// The name the world carries in the DevTools of the LU browser.
pub(crate) const WORLD_NAME: &str = "lu-agent";

/// One DevTools call: method, parameters as JSON text, answer as JSON text or
/// the error the browser gave. WebView2 answers later, on the UI thread.
pub(crate) trait Cdp: Clone + 'static {
    fn call(&self, method: &'static str, params: String, done: Box<dyn FnOnce(Result<String, String>)>);
}

/// The world of one page load.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct World {
    /// `BrowserState::starts` when it was made.
    pub starts: u64,
    pub context: i64,
}

pub(crate) type WorldCache = Arc<Mutex<Option<World>>>;

/// The one LU browser window has one world at a time.
pub(crate) static WORLD: LazyLock<WorldCache> = LazyLock::new(WorldCache::default);

/// The window closed or a new one opened: no context id of the old window may
/// ever be sent to the new one, where it could name the page's own world.
pub(crate) fn forget_world() {
    if let Ok(mut c) = WORLD.lock() {
        *c = None;
    }
}

/// The world for this page load, if one was made for it.
pub(crate) fn world_for(cache: &WorldCache, starts: u64) -> Option<i64> {
    let w = (*cache.lock().ok()?)?;
    (w.starts == starts).then_some(w.context)
}

pub(crate) fn create_world_params(frame_id: &str) -> String {
    // "grantUniveralAccess" is spelled so in the protocol. False: the world
    // sees the page's DOM and nothing more.
    json!({ "frameId": frame_id, "worldName": WORLD_NAME, "grantUniveralAccess": false }).to_string()
}

pub(crate) fn evaluate_params(context: i64, expr: &str) -> String {
    json!({
        "expression": expr,
        "contextId": context,
        "returnByValue": true,
        "awaitPromise": true,
        "userGesture": true,
    })
    .to_string()
}

fn protocol_error(v: &Value) -> Option<String> {
    v.get("error").map(|e| e.get("message").and_then(Value::as_str).unwrap_or("unknown error").to_string())
}

pub(crate) fn main_frame_id(answer: &str) -> Result<String, String> {
    let v: Value = serde_json::from_str(answer).map_err(|_| "the browser answered no frame tree".to_string())?;
    if let Some(e) = protocol_error(&v) {
        return Err(format!("the browser gave no frame tree: {e}"));
    }
    v.pointer("/frameTree/frame/id").and_then(Value::as_str).map(str::to_string).ok_or_else(|| "the frame tree has no main frame".to_string())
}

pub(crate) fn context_id(answer: &str) -> Result<i64, String> {
    let v: Value = serde_json::from_str(answer).map_err(|_| "the browser made no world for LU".to_string())?;
    if let Some(e) = protocol_error(&v) {
        return Err(format!("the browser made no world for LU: {e}"));
    }
    v.get("executionContextId").and_then(Value::as_i64).ok_or_else(|| "the browser made no world for LU".to_string())
}

/// Did the answer say the world is gone (the page went away under it)?
pub(crate) fn world_gone(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("cannot find context") || t.contains("execution context was destroyed") || t.contains("context with specified id")
}

/// What our expression answered: it always ends in `JSON.stringify(...)`, a string.
pub(crate) fn evaluated_string(answer: &str) -> Result<String, String> {
    let v: Value = serde_json::from_str(answer).map_err(|_| "the page script answered nothing".to_string())?;
    if let Some(e) = protocol_error(&v) {
        return Err(format!("the page script failed: {e}"));
    }
    if let Some(ex) = v.get("exceptionDetails") {
        let msg = ex.pointer("/exception/description").and_then(Value::as_str).or_else(|| ex.get("text").and_then(Value::as_str)).unwrap_or("an exception");
        return Err(format!("the page script failed: {}", msg.lines().next().unwrap_or(msg)));
    }
    match v.pointer("/result/value") {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err("the page script answered no text".to_string()),
    }
}

pub(crate) type Done = Box<dyn FnOnce(Result<String, String>) + 'static>;

/// Run `expr` in LU's world of the current page load and answer its string.
///
/// Makes the world when this page load has none. A world that turns out to be
/// gone is dropped and NOT made again here: the element store went with it,
/// so the caller reads the page anew.
pub(crate) fn isolated_eval<C: Cdp>(cdp: C, cache: WorldCache, starts: u64, expr: String, done: Done) {
    match world_for(&cache, starts) {
        Some(context) => evaluate(cdp, cache, context, expr, done),
        None => {
            let cdp2 = cdp.clone();
            cdp.call("Page.getFrameTree", "{}".into(), Box::new(move |r| {
                let frame = match r.and_then(|a| main_frame_id(&a)) {
                    Ok(f) => f,
                    Err(e) => return done(Err(e)),
                };
                let cdp3 = cdp2.clone();
                cdp2.call("Page.createIsolatedWorld", create_world_params(&frame), Box::new(move |r| {
                    let context = match r.and_then(|a| context_id(&a)) {
                        Ok(c) => c,
                        Err(e) => return done(Err(e)),
                    };
                    if let Ok(mut c) = cache.lock() {
                        *c = Some(World { starts, context });
                    }
                    evaluate(cdp3, cache, context, expr, done);
                }));
            }));
        }
    }
}

fn evaluate<C: Cdp>(cdp: C, cache: WorldCache, context: i64, expr: String, done: Done) {
    cdp.call("Runtime.evaluate", evaluate_params(context, &expr), Box::new(move |r| {
        let out = r.and_then(|a| evaluated_string(&a));
        if let Err(e) = &out {
            if world_gone(e) {
                if let Ok(mut c) = cache.lock() {
                    if c.map(|w| w.context) == Some(context) {
                        *c = None;
                    }
                }
                return done(Err("The page changed while LU was reading it. Read it again with browser_snapshot.".into()));
            }
        }
        done(out);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A stand-in browser: answers from a script, records every call.
    #[derive(Clone, Default)]
    struct Fake {
        calls: Arc<Mutex<Vec<(String, Value)>>>,
        next_context: Arc<Mutex<i64>>,
        dead: Arc<Mutex<Vec<i64>>>,
        page_answer: Arc<Mutex<String>>,
    }

    impl Cdp for Fake {
        fn call(&self, method: &'static str, params: String, done: Box<dyn FnOnce(Result<String, String>)>) {
            let p: Value = serde_json::from_str(&params).unwrap();
            self.calls.lock().unwrap().push((method.to_string(), p.clone()));
            let answer = match method {
                "Page.getFrameTree" => Ok(json!({ "frameTree": { "frame": { "id": "F1", "url": "https://example.com/" }, "childFrames": [] } }).to_string()),
                "Page.createIsolatedWorld" => {
                    let mut n = self.next_context.lock().unwrap();
                    *n += 1;
                    Ok(json!({ "executionContextId": *n + 100 }).to_string())
                }
                "Runtime.evaluate" => {
                    let ctx = p["contextId"].as_i64().unwrap();
                    if self.dead.lock().unwrap().contains(&ctx) {
                        Ok(json!({ "error": { "code": -32000, "message": "Cannot find context with specified id" } }).to_string())
                    } else {
                        Ok(json!({ "result": { "type": "string", "value": *self.page_answer.lock().unwrap() } }).to_string())
                    }
                }
                _ => Err("unknown method".into()),
            };
            done(answer);
        }
    }

    fn run(fake: &Fake, cache: &WorldCache, starts: u64, expr: &str) -> Result<String, String> {
        let out = Arc::new(Mutex::new(None));
        let o = out.clone();
        isolated_eval(fake.clone(), cache.clone(), starts, expr.into(), Box::new(move |r| *o.lock().unwrap() = Some(r)));
        let r = out.lock().unwrap().take().expect("answered");
        r
    }

    fn methods(fake: &Fake) -> Vec<String> {
        fake.calls.lock().unwrap().iter().map(|(m, _)| m.clone()).collect()
    }

    #[test]
    fn the_first_look_makes_a_world_of_lus_own_and_runs_there() {
        let fake = Fake::default();
        *fake.page_answer.lock().unwrap() = r#"{"title":"Example"}"#.into();
        let cache = WorldCache::default();
        assert_eq!(run(&fake, &cache, 1, "JSON.stringify({})").unwrap(), r#"{"title":"Example"}"#);
        assert_eq!(methods(&fake), ["Page.getFrameTree", "Page.createIsolatedWorld", "Runtime.evaluate"]);
        let calls = fake.calls.lock().unwrap();
        assert_eq!(calls[1].1, json!({ "frameId": "F1", "worldName": "lu-agent", "grantUniveralAccess": false }));
        let ev = &calls[2].1;
        assert_eq!(ev["contextId"], 101, "never the page's own context");
        assert_eq!(ev["returnByValue"], true);
        assert_eq!(ev["awaitPromise"], true);
        assert_eq!(ev["expression"], "JSON.stringify({})");
    }

    #[test]
    fn snapshot_plan_and_act_of_one_page_share_one_world() {
        let fake = Fake::default();
        *fake.page_answer.lock().unwrap() = "\"x\"".into();
        let cache = WorldCache::default();
        for _ in 0..3 {
            run(&fake, &cache, 7, "1").unwrap();
        }
        assert_eq!(methods(&fake).iter().filter(|m| *m == "Page.createIsolatedWorld").count(), 1);
        let ctxs: Vec<i64> = fake.calls.lock().unwrap().iter().filter(|(m, _)| m == "Runtime.evaluate").map(|(_, p)| p["contextId"].as_i64().unwrap()).collect();
        assert_eq!(ctxs, [101, 101, 101]);
    }

    #[test]
    fn a_new_page_load_gets_a_new_world() {
        let fake = Fake::default();
        *fake.page_answer.lock().unwrap() = "\"x\"".into();
        let cache = WorldCache::default();
        run(&fake, &cache, 1, "1").unwrap();
        run(&fake, &cache, 2, "1").unwrap();
        assert_eq!(methods(&fake).iter().filter(|m| *m == "Page.createIsolatedWorld").count(), 2);
        assert_eq!(world_for(&cache, 2), Some(102));
        assert_eq!(world_for(&cache, 1), None, "the old page's world is never used again");
    }

    #[test]
    fn a_world_that_went_away_is_dropped_and_the_model_reads_again() {
        let fake = Fake::default();
        *fake.page_answer.lock().unwrap() = "\"x\"".into();
        let cache = WorldCache::default();
        run(&fake, &cache, 3, "1").unwrap();
        fake.dead.lock().unwrap().push(101);
        let e = run(&fake, &cache, 3, "1").unwrap_err();
        assert!(e.contains("Read it again"), "{e}");
        assert_eq!(world_for(&cache, 3), None);
        // No silent new world in the same call: the element store went with the old one.
        assert_eq!(methods(&fake).iter().filter(|m| *m == "Page.createIsolatedWorld").count(), 1);
        // The next read makes one.
        run(&fake, &cache, 3, "1").unwrap();
        assert_eq!(world_for(&cache, 3), Some(102));
    }

    #[test]
    fn closing_the_window_forgets_the_world() {
        // The shared one, as the window code uses it.
        *WORLD.lock().unwrap() = Some(World { starts: 9, context: 5 });
        assert_eq!(world_for(&WORLD, 9), Some(5));
        forget_world();
        assert_eq!(world_for(&WORLD, 9), None);
    }

    #[test]
    fn answers_are_read_strictly() {
        assert_eq!(evaluated_string(r#"{"result":{"type":"string","value":"{\"a\":1}"}}"#).unwrap(), r#"{"a":1}"#);
        assert!(evaluated_string(r#"{"result":{"type":"number","value":3}}"#).is_err());
        assert!(evaluated_string(r#"{"result":{"type":"undefined"}}"#).is_err());
        let ex = r#"{"result":{"type":"object"},"exceptionDetails":{"text":"Uncaught","exception":{"description":"TypeError: x is not a function\n    at <anonymous>:1:1"}}}"#;
        assert_eq!(evaluated_string(ex).unwrap_err(), "the page script failed: TypeError: x is not a function");
        assert!(evaluated_string("not json").is_err());
        assert_eq!(main_frame_id(r#"{"frameTree":{"frame":{"id":"ABC"}}}"#).unwrap(), "ABC");
        assert!(main_frame_id(r#"{"error":{"message":"nope"}}"#).is_err());
        assert!(main_frame_id(r#"{"frameTree":{}}"#).is_err());
        assert_eq!(context_id(r#"{"executionContextId":42}"#).unwrap(), 42);
        assert!(context_id(r#"{"executionContextId":"42"}"#).is_err());
        assert!(world_gone("Cannot find context with specified id"));
        assert!(world_gone("Execution context was destroyed."));
        assert!(!world_gone("TypeError"));
    }

    #[test]
    fn a_failed_step_answers_once_and_stores_no_world() {
        #[derive(Clone)]
        struct NoWorld;
        impl Cdp for NoWorld {
            fn call(&self, method: &'static str, _p: String, done: Box<dyn FnOnce(Result<String, String>)>) {
                done(match method {
                    "Page.getFrameTree" => Ok(r#"{"frameTree":{"frame":{"id":"F"}}}"#.into()),
                    _ => Err("E_FAIL".into()),
                })
            }
        }
        let cache = WorldCache::default();
        let n = Arc::new(Mutex::new(0));
        let n2 = n.clone();
        isolated_eval(NoWorld, cache.clone(), 1, "1".into(), Box::new(move |r| {
            assert!(r.is_err());
            *n2.lock().unwrap() += 1;
        }));
        assert_eq!(*n.lock().unwrap(), 1);
        assert_eq!(world_for(&cache, 1), None);
    }

    #[test]
    fn the_isolated_world_stays_off_until_the_box_has_shown_it() {
        // Flip only together with the three places in WINDOWS-BLOCK-C53.md.
        const { assert!(!WINDOWS_ISOLATED_WORLD) };
    }
}
