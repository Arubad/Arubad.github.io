import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const html = readFileSync(fileURLToPath(new URL("./index.html", import.meta.url)), "utf8");
const m = html.match(/\/\/ <logic>([\s\S]*?)\/\/ <\/logic>/);
assert.ok(m, "page has a // <logic> block");
const {
  nextView, BACKOFF, validVisitor, checkRequestReply, makeGate, busyClearsVisitor,
  ownDrop, mayRequest, pollPlan, checkAgainAction, MAX_REREQUESTS, FAST_MS, SLOW_MS, SLOW_FOR_MS,
} = new Function(`${m[1]}; return { nextView, BACKOFF, validVisitor, checkRequestReply, makeGate, busyClearsVisitor,
  ownDrop, mayRequest, pollPlan, checkAgainAction, MAX_REREQUESTS, FAST_MS, SLOW_MS, SLOW_FOR_MS };`)();

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const req = (ageMs) => NOW - ageMs;
const requested = { status: "requested" };

test("waiting under 10 minutes", () => {
  assert.equal(nextView(requested, NOW, false, req(9 * MIN + 59_000)), "waiting");
  assert.equal(nextView(requested, NOW, false, req(0)), "waiting");
});
test("waiting before the first reply", () => {
  assert.equal(nextView(null, NOW, false, undefined), "waiting");
});
test("unavailable at exactly 10 minutes", () => {
  assert.equal(nextView(requested, NOW, false, req(10 * MIN)), "unavailable");
  assert.equal(nextView(requested, NOW, true, req(11 * MIN)), "unavailable");
});
test("busy wins regardless of time", () => {
  assert.equal(nextView({ status: "busy" }, NOW, false, req(0)), "busy");
  assert.equal(nextView({ status: "busy" }, NOW, true, req(60 * MIN)), "busy");
});
test("banner not redirect while video plays", () => {
  assert.equal(nextView({ status: "live" }, NOW, true, req(MIN)), "banner");
});
test("redirect when live and no video", () => {
  assert.equal(nextView({ status: "live" }, NOW, false, req(MIN)), "redirect");
});
test("live beats the 10 minute mark", () => {
  assert.equal(nextView({ status: "live" }, NOW, false, req(20 * MIN)), "redirect");
});
test("banner past sign-in deadline becomes unavailable", () => {
  const past = new Date(NOW - 1000).toISOString();
  const future = new Date(NOW + 5 * MIN).toISOString();
  assert.equal(nextView({ status: "live", signinDeadline: past }, NOW, true, req(MIN)), "unavailable");
  assert.equal(nextView({ status: "live", signinDeadline: new Date(NOW).toISOString() }, NOW, true, req(MIN)), "unavailable");
  assert.equal(nextView({ status: "live", signinDeadline: future }, NOW, true, req(MIN)), "banner");
  assert.equal(nextView({ status: "live", signinDeadline: future }, NOW, false, req(MIN)), "redirect");
});
test("idle for our own visitor is unavailable", () => {
  assert.equal(nextView({ status: "idle" }, NOW, false, req(MIN)), "unavailable");
});
test("network error shows error, even over other state", () => {
  assert.equal(nextView({ status: "requested", error: true }, NOW, false, req(MIN)), "error");
  assert.equal(nextView({ error: true }, NOW, true, undefined), "error");
});
test("recovery from error returns to normal views", () => {
  assert.equal(nextView({ status: "requested" }, NOW, false, req(MIN)), "waiting");
});
test("backoff doubles from 4 s to a 30 s cap", () => {
  assert.equal(BACKOFF.next(4000), 8000);
  assert.equal(BACKOFF.next(16000), 30000);
  assert.equal(BACKOFF.next(30000), 30000);
  assert.equal(BACKOFF.first, 4000);
});

const V = "0123456789abcdef0123456789abcdef";
// ownDrop: our own id came back idle or open (R-P3-19, R-P3-25).
const drop = (o) => ownDrop({ status: "idle", wasLive: false, rerequests: 0, visible: true, nowMs: NOW,
  requestedAtMs: req(5 * MIN), lastOkMs: NOW - 4000, awaySinceOk: false, ...o });
test("R-P3-19: idle after the page was hidden -> re-request", () => {
  assert.equal(drop({ awaySinceOk: true }), "rerequest");
  assert.equal(drop({ awaySinceOk: true, requestedAtMs: req(40 * MIN) }), "rerequest"); // dropped while away, not expired
});
test("R-P3-19: idle after timers were frozen for over 2 minutes -> re-request", () => {
  assert.equal(drop({ lastOkMs: NOW - 2 * MIN, requestedAtMs: req(40 * MIN) }), "rerequest");
});
test("R-P3-19: first reply after a reload (no reply yet this load) -> re-request", () => {
  assert.equal(drop({ lastOkMs: undefined, awaySinceOk: true, requestedAtMs: undefined }), "rerequest");
});
test("R-P3-19: open -> re-request, even after the request expired", () => {
  assert.equal(drop({ status: "open" }), "rerequest");
  assert.equal(drop({ status: "open", requestedAtMs: req(31 * MIN) }), "rerequest");
});
test("R-P3-19: idle while polling steadily past 30 minutes is an expiry", () => {
  assert.equal(drop({ requestedAtMs: req(30 * MIN) }), "expired");
  assert.equal(nextView({ status: "idle", own: true }, NOW, false, req(30 * MIN)), "unavailable");
});
test("R-P3-28: after an expiry, later idle replies never re-request, even once the steady clock lapses", () => {
  // the page polls every 60 s once unavailable: the 2nd slow poll is past ABANDON_MS since the last requested reply
  assert.equal(drop({ expired: true, lastOkMs: NOW - 2 * MIN - 4000, requestedAtMs: req(32 * MIN) }), "expired");
  assert.equal(drop({ expired: true, lastOkMs: NOW - 10 * MIN, requestedAtMs: req(40 * MIN) }), "expired");
  // hidden and shown again after the expiry: still not a drop to recover from
  assert.equal(drop({ expired: true, awaySinceOk: true, requestedAtMs: req(45 * MIN) }), "expired");
  assert.equal(drop({ expired: true, awaySinceOk: true, visible: false }), "expired");
});
test("R-P3-28: the expiry polling loop re-requests nothing", () => {
  // The page's loop: FAST_MS polls while requested, the Worker expires the request at 30 min, then SLOW_MS polls.
  const start = NOW;
  let t = start, lastOk, expired = false, rerequests = 0;
  for (; t < start + 30 * MIN; t += FAST_MS) lastOk = t; // requested replies
  for (const end = t + SLOW_FOR_MS; t < end; t += SLOW_MS) {
    const act = ownDrop({ status: "idle", wasLive: false, rerequests, visible: true, nowMs: t,
      requestedAtMs: start, lastOkMs: lastOk, awaySinceOk: false, expired });
    if (act === "rerequest") rerequests++;
    if (act === "expired") expired = true;
  }
  assert.equal(rerequests, 0);
  assert.equal(expired, true);
});
test("R-P3-28: an expiry does not stop a re-request when a demo is open", () => {
  assert.equal(drop({ status: "open", expired: true, requestedAtMs: req(31 * MIN) }), "rerequest");
});
test("R-P3-28: a live-then-idle request is ended, not expired", () => {
  assert.equal(drop({ wasLive: true, expired: true }), "ended");
});
test("R-P3-19: at most 3 automatic re-requests per page load", () => {
  assert.equal(MAX_REREQUESTS, 3);
  let n = 0;
  for (let i = 0; i < 10; i++) if (drop({ status: i % 2 ? "open" : "idle", awaySinceOk: true, rerequests: n }) === "rerequest") n++;
  assert.equal(n, 3);
  assert.equal(drop({ status: "open", rerequests: 3 }), "unavailable");
  assert.equal(drop({ awaySinceOk: true, rerequests: 3 }), "unavailable");
});
test("R-P3-19: a hidden page does not re-request until it is visible", () => {
  assert.equal(drop({ awaySinceOk: true, visible: false }), "unavailable");
  assert.equal(drop({ status: "open", visible: false }), "unavailable");
});
test("R-P3-19: other statuses are not a drop", () => {
  for (const status of ["requested", "live", "busy"]) assert.equal(drop({ status, awaySinceOk: true }), null);
});
test("R-P3-25: live then idle is ended, never a re-request", () => {
  assert.equal(drop({ wasLive: true, awaySinceOk: true }), "ended");
  assert.equal(nextView({ status: "idle", own: true, wasLive: true }, NOW, false, req(MIN)), "ended");
  assert.equal(nextView({ status: "idle", own: true, wasLive: false }, NOW, false, req(MIN)), "unavailable");
  assert.equal(nextView({ status: "open", own: true }, NOW, false, req(MIN)), "unavailable");
});
test("R-P3-26: the first /request waits until the page is visible", () => {
  assert.equal(mayRequest("visible"), true);
  for (const v of ["hidden", "prerender", undefined, ""]) assert.equal(mayRequest(v), false);
});
test("I2: 429 body and malformed replies are rejected", () => {
  assert.throws(() => checkRequestReply({ error: "too many requests" }));
  assert.throws(() => checkRequestReply({ status: "requested" }));
  assert.throws(() => checkRequestReply({ status: "requested", visitor: "undefined" }));
  assert.throws(() => checkRequestReply({ status: "live", visitor: V.toUpperCase() }));
  assert.throws(() => checkRequestReply(null));
});
test("I2: valid replies pass, busy needs no visitor", () => {
  assert.equal(checkRequestReply({ status: "requested", visitor: V }).visitor, V);
  assert.equal(checkRequestReply({ status: "live", visitor: V, url: "https://x/" }).status, "live");
  assert.equal(checkRequestReply({ status: "busy" }).status, "busy");
});
test("I2: stored visitor validation", () => {
  assert.equal(validVisitor(V), true);
  assert.equal(validVisitor("undefined"), false);
  assert.equal(validVisitor(""), false);
  assert.equal(validVisitor(null), false);
  assert.equal(validVisitor(V + "0"), false);
});
test("R-P3-18: bad live url stays in the error view", () => {
  assert.equal(nextView({ status: "live", badUrl: true }, NOW, false, req(MIN)), "error");
  assert.equal(nextView({ status: "live", badUrl: true }, NOW, true, req(MIN)), "error");
});
test("R-P3-18: a live status that is not ours never redirects", () => {
  assert.equal(nextView({ status: "live", own: false }, NOW, false, req(MIN)), "busy");
  assert.equal(nextView({ status: "idle", own: false }, NOW, false, req(MIN)), "free"); // R-P3-23
  assert.equal(nextView({ status: "live", own: true }, NOW, false, req(MIN)), "redirect");
});

test("round 2: gate allows one operation at a time", () => {
  const g = makeGate();
  assert.equal(g.enter(), true);
  assert.equal(g.enter(), false);
  assert.equal(g.busy(), true);
  g.leave();
  assert.equal(g.enter(), true);
});
test("round 2: busy reply never clears an id from a successful request", () => {
  assert.equal(busyClearsVisitor(V), false);
  assert.equal(busyClearsVisitor(null), true);
  assert.equal(busyClearsVisitor("undefined"), true);
});

test("R-P3-23: a busy demo that turns idle or open shows the demo is free", () => {
  assert.equal(nextView({ status: "busy", own: false }, NOW, false, undefined), "busy");
  assert.equal(nextView({ status: "idle", own: false }, NOW, false, undefined), "free");
  assert.equal(nextView({ status: "open", own: false }, NOW, false, undefined), "free");
});

// pollPlan: cadence and stop (R-P3-23).
const plan = (o) => pollPlan({ view: "waiting", own: true, status: "requested", error: false, backoffMs: 8000, limited: false,
  nowMs: NOW, slowSinceMs: null, ...o });
test("R-P3-23: 4 s while our request is requested or live", () => {
  assert.equal(FAST_MS, 4000);
  assert.deepEqual(plan({}), { delayMs: 4000, slowSinceMs: null });
  assert.deepEqual(plan({ status: "live", view: "banner" }), { delayMs: 4000, slowSinceMs: null });
  assert.deepEqual(plan({ view: "unavailable" }), { delayMs: 4000, slowSinceMs: null }); // past 10 min, still requested
  assert.deepEqual(plan({ status: undefined, own: false }), { delayMs: 4000, slowSinceMs: null }); // no reply yet
  assert.deepEqual(plan({ slowSinceMs: NOW - 5 * MIN }), { delayMs: 4000, slowSinceMs: null }); // back to fast resets
});
test("R-P3-23: 60 s in unavailable, busy and free, from when that began", () => {
  assert.equal(SLOW_MS, 60_000);
  assert.deepEqual(plan({ view: "unavailable", status: "idle" }), { delayMs: 60_000, slowSinceMs: NOW });
  assert.deepEqual(plan({ view: "busy", own: false, status: "busy" }), { delayMs: 60_000, slowSinceMs: NOW });
  assert.deepEqual(plan({ view: "free", own: false, status: "open" }), { delayMs: 60_000, slowSinceMs: NOW });
  assert.deepEqual(plan({ view: "busy", own: true, status: "busy" }), { delayMs: 60_000, slowSinceMs: NOW });
  assert.deepEqual(plan({ view: "busy", own: false, status: "busy", slowSinceMs: NOW - 59 * MIN }), { delayMs: 60_000, slowSinceMs: NOW - 59 * MIN });
});
test("R-P3-23: stops after an hour of the slow cadence", () => {
  assert.equal(SLOW_FOR_MS, 60 * MIN);
  assert.equal(plan({ view: "busy", own: false, status: "busy", slowSinceMs: NOW - 60 * MIN }).delayMs, null);
  assert.equal(plan({ view: "unavailable", status: "idle", slowSinceMs: NOW - 61 * MIN }).delayMs, null);
});
test("R-P3-23: network errors keep their backoff; ended stops", () => {
  assert.equal(plan({ error: true }).delayMs, 8000);
  assert.equal(plan({ error: true, view: "error", status: "busy", own: false, slowSinceMs: NOW - MIN }).slowSinceMs, NOW - MIN);
  assert.equal(plan({ view: "ended", status: "idle" }).delayMs, null);
});
test("R-P3-22: a 429 on /request shows unavailable and stops polling", () => {
  assert.equal(nextView({ limited: true }, NOW, false, undefined), "unavailable");
  assert.equal(nextView({ limited: true, status: "busy", own: false }, NOW, false, undefined), "unavailable");
  assert.equal(plan({ limited: true, view: "unavailable", status: undefined, own: false }).delayMs, null);
});
test("R-P3-23: Check again requests when we hold no request, else polls once", () => {
  assert.equal(checkAgainAction({ limited: true, own: false, busyKnown: false }), "request");
  assert.equal(checkAgainAction({ limited: true, own: false, busyKnown: true, status: "busy" }), "request");
  assert.equal(checkAgainAction({ limited: false, own: true, status: "idle", wasLive: false }), "request");
  assert.equal(checkAgainAction({ limited: false, own: true, status: "open", wasLive: false }), "request");
  assert.equal(checkAgainAction({ limited: false, own: true, status: "requested" }), "poll");
  assert.equal(checkAgainAction({ limited: false, own: true, status: "busy" }), "poll");
  assert.equal(checkAgainAction({ limited: false, own: false, busyKnown: true, status: "busy" }), "poll");
  assert.equal(checkAgainAction({ limited: false, own: false, busyKnown: false }), "request");
});
