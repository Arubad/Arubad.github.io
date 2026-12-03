import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const html = readFileSync(fileURLToPath(new URL("./index.html", import.meta.url)), "utf8");
const m = html.match(/\/\/ <logic>([\s\S]*?)\/\/ <\/logic>/);
assert.ok(m, "page has a // <logic> block");
const { nextView, BACKOFF } = new Function(`${m[1]}; return { nextView, BACKOFF };`)();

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
