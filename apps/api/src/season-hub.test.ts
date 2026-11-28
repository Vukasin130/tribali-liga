import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { configureCompetition, generateCompetitionSchedule } from "./competition-builder.ts";
import { activateCompetitionSeason } from "./season-hub.ts";
import { query } from "./db.ts";
import { cleanupTestData, closePool, createTestCompetition, createTestTeam, newFixtureTracker } from "./test-helpers.ts";
import type { Actor } from "./types.ts";

const testActor: Actor = { id: "", role: "admin" };

after(async () => {
  await closePool();
});

describe("activateCompetitionSeason", () => {
  test("names a group phase's gameweeks 'Kolo N', not the phase's own name", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const teamIds: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        teamIds.push(await createTestTeam(tracker, competitionId, `__test__ team${i}`));
      }
      await query("update public.teams set group_name = 'Grupa A' where id = any($1::uuid[])", [teamIds]);
      await configureCompetition(
        competitionId,
        {
          formatType: "tournament",
          phases: [{ code: "group", name: "Grupna faza", type: "group", sequence: 1, legs: 1 }]
        },
        testActor
      );

      const startAt = new Date(2026, 8, 1, 18, 0, 0).toISOString();
      await generateCompetitionSchedule(competitionId, { phaseCode: "group", legs: 1, startAt, intervalMinutes: 60 }, testActor);

      await activateCompetitionSeason(competitionId, {}, testActor);

      const gameweeks = await query<{ name: string }>(
        "select name from public.gameweeks where competition_id = $1 order by starts_at",
        [competitionId]
      );
      // A 4-team single round robin is 3 rounds - each must be its own gameweek, named by
      // round number, never the group phase's configured name.
      assert.equal(gameweeks.rowCount, 3);
      assert.deepEqual(
        gameweeks.rows.map((row) => row.name),
        ["Kolo 1", "Kolo 2", "Kolo 3"]
      );
    } finally {
      await query("delete from public.gameweeks where competition_id = any($1::uuid[])", [tracker.competitionIds]);
      await query("delete from public.competition_phases where competition_id = any($1::uuid[])", [tracker.competitionIds]);
      await query("delete from public.competition_formats where competition_id = any($1::uuid[])", [tracker.competitionIds]);
      await cleanupTestData(tracker);
    }
  });
});
