import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const html = readFileSync(fileURLToPath(new URL("./index.html", import.meta.url)), "utf8");
const m = html.match(/\/\/ <logic>([\s\S]*?)\/\/ <\/logic>/);
assert.ok(m, "page has a // <logic> block");
const { nextView, BACKOFF, validVisitor, checkRequestReply, shouldRestart, makeGate, busyClearsVisitor } = new Function(`${m[1]}; return { nextView, BACKOFF, validVisitor, checkRequestReply, shouldRestart, makeGate, busyClearsVisitor };`)();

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
test("I1: first idle reply for a stored visitor restarts the request", () => {
  assert.equal(shouldRestart(true, true, "idle"), true);
});
test("I1: a later idle is not a restart (stays unavailable)", () => {
  assert.equal(shouldRestart(false, true, "idle"), false);
  assert.equal(nextView({ status: "idle", own: true }, NOW, false, req(MIN)), "unavailable");
});
test("I1: first reply that is not idle, or no stored visitor, does not restart", () => {
  assert.equal(shouldRestart(true, true, "requested"), false);
  assert.equal(shouldRestart(true, true, "live"), false);
  assert.equal(shouldRestart(true, false, "idle"), false);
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
  assert.equal(nextView({ status: "idle", own: false }, NOW, false, req(MIN)), "busy");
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
