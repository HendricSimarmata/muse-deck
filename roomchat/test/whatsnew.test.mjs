// What's-new gate logic test. Imports the real src/whatsnew.ts
// (Node >= 22.6 strips the types). Run: node roomchat/test/whatsnew.test.mjs
import assert from "node:assert/strict";
import { compareVersions, shouldShowWhatsNew, WHATS_NEW_VERSION } from "../../src/whatsnew.ts";

let passed = 0;
const ok = (label) => console.log(`PASS ${++passed} ${label}`);

// Version comparison
assert.equal(compareVersions("0.4.0", "0.4.0"), 0);
assert.equal(compareVersions("0.3.7", "0.4.0"), -1);
assert.equal(compareVersions("0.4.1", "0.4.0"), 1);
assert.equal(compareVersions("1.0", "0.9.9"), 1);
assert.equal(compareVersions("0.4", "0.4.0"), 0);
assert.equal(compareVersions("garbage", "0.4.0"), -1); // never crashes
ok("compareVersions orders releases and tolerates garbage");

// The v0.4.0 scenarios Dre asked for:
assert.equal(WHATS_NEW_VERSION, "0.4.0");
// Existing user updating from v0.3.x (no seen marker yet): show once.
assert.equal(shouldShowWhatsNew({ needsOnboarding: false, seenVersion: null }), true);
ok("existing user updating to 0.4.0 sees What's new");
// After Skip/Done the marker is 0.4.0: never again.
assert.equal(shouldShowWhatsNew({ needsOnboarding: false, seenVersion: "0.4.0" }), false);
ok("dismissed What's new never shows again");
// New user: language picker -> regular tour, no What's-new stacked.
assert.equal(shouldShowWhatsNew({ needsOnboarding: true, seenVersion: null }), false);
ok("new user gets onboarding only, not What's new");
// Future release with new features shows again for older markers.
assert.equal(
  shouldShowWhatsNew({ needsOnboarding: false, seenVersion: "0.4.0", currentVersion: "0.5.0" }),
  true,
);
assert.equal(
  shouldShowWhatsNew({ needsOnboarding: false, seenVersion: "0.5.0", currentVersion: "0.5.0" }),
  false,
);
ok("next feature release re-arms the tour exactly once");

console.log(`\nALL ${passed} CHECKS PASSED`);
