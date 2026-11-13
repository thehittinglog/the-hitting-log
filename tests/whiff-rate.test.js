"use strict";

const assert = require("node:assert/strict");
const stats = require("../scripts/non-proprietary-stats");

function calculateWhiffRate(totalSwings, swingingMisses) {
  const pitches = [
    ...Array.from({ length: swingingMisses }, () => ({ result: "swinging_strike" })),
    ...Array.from({ length: totalSwings - swingingMisses }, () => ({ result: "foul_ball" })),
  ];
  return stats.calculateMetrics([{ outcome: "single", pitches }]).whiffRate;
}

[
  [100, 20, 0.2],
  [50, 12, 0.24],
  [25, 5, 0.2],
  [10, 0, 0],
].forEach(([totalSwings, swingingMisses, expected]) => {
  assert.equal(
    calculateWhiffRate(totalSwings, swingingMisses),
    expected,
    `${swingingMisses} misses in ${totalSwings} swings should equal ${expected}`,
  );
});

const noSwings = stats.calculateMetrics([{ outcome: "walk", pitches: [] }]);
assert.equal(noSwings.swings, 0);
assert.equal(noSwings.swingingMisses, 0);
assert.equal(noSwings.whiffRate, null, "no recorded swings should use the existing no-data state");

const classifications = stats.calculateMetrics([{
  outcome: "single",
  pitches: [
    { result: "swinging_strike" },
    { result: "foul_ball" },
    {
      result: "batted_ball",
      primaryResult: "batted_ball",
      battedBallType: "line_drive",
      battedBallOutcome: "single",
    },
    { result: "called_strike" },
    { result: "ball" },
    { result: "hit_by_pitch" },
  ],
}]);

assert.equal(classifications.swings, 3, "misses, fouls, and balls in play should each count as one swing");
assert.equal(classifications.swingingMisses, 1, "a swinging strike should count as one miss");
assert.equal(classifications.whiffRate, 1 / 3);
assert.equal(classifications.contactRate, 2 / 3, "the existing contact-rate result should remain unchanged");
assert.equal(classifications.chaseRate, null, "the existing chase-rate result should remain unchanged");

assert.equal(stats.isSwing({ result: "called_strike" }), false);
assert.equal(stats.isSwing({ result: "ball" }), false);
assert.equal(stats.isSwing({ result: "hit_by_pitch" }), false);

console.log("Whiff-rate tests passed");
