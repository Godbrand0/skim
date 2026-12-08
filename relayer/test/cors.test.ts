import { test } from "node:test";
import assert from "node:assert/strict";
import { corsFor } from "../src/cors.ts";

test("a single origin is always returned", () => {
  assert.equal(corsFor("https://skim.app", "https://evil.example"), "https://skim.app");
  assert.equal(corsFor("https://skim.app", undefined), "https://skim.app");
});

test("with several origins, the request's own origin is echoed only when listed", () => {
  const allowed = "https://skim.app, https://taskify.app/";
  assert.equal(corsFor(allowed, "https://taskify.app"), "https://taskify.app");
  assert.equal(corsFor(allowed, "https://skim.app"), "https://skim.app");
  assert.equal(corsFor(allowed, "https://evil.example"), "https://skim.app");
});

test("a wildcard allows any origin", () => {
  assert.equal(corsFor("*", "https://anything.example"), "*");
});
