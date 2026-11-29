import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { searchPlayers } from "./sports-data.ts";
import { cleanupTestData, closePool, createTestCompetition, createTestPlayer, createTestTeam, newFixtureTracker } from "./test-helpers.ts";

after(async () => {
  await closePool();
});

describe("searchPlayers", () => {
  test("finds a diacritic name when the query is typed in plain ASCII", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const teamId = await createTestTeam(tracker, competitionId);
      await createTestPlayer(tracker, teamId, "__test__ Kristijan Bajić");

      const results = await searchPlayers("bajic");
      assert.ok(
        results.some((p) => p.displayName === "__test__ Kristijan Bajić"),
        "expected 'bajic' (no diacritic) to find 'Bajić' (with diacritic)"
      );
    } finally {
      await cleanupTestData(tracker);
    }
  });

  test("finds a plain-ASCII-stored name when the query uses the diacritic form", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const teamId = await createTestTeam(tracker, competitionId);
      await createTestPlayer(tracker, teamId, "__test__ Darijo Markovic");

      const results = await searchPlayers("Marković");
      assert.ok(
        results.some((p) => p.displayName === "__test__ Darijo Markovic"),
        "expected the diacritic query 'Marković' to find the plain-ASCII-stored 'Markovic'"
      );
    } finally {
      await cleanupTestData(tracker);
    }
  });
});
