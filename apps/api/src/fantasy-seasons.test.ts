import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  applyFantasyPoolPriceAdjustment,
  backfillUnmovedPlayerPrices,
  createFantasySeason,
  recomputeGameweekPoints,
  releaseAllLockedPrices,
  runFantasyGameweekSweep,
  scoreFantasySeasonGameweek,
  setFantasyPoolPlayerAvailability,
  setFantasyPoolPlayerPrice,
  setFantasySeasonPicks,
  syncFantasySeasonPool
} from "./fantasy-seasons.ts";
import { deleteMatchDb, upsertLineupDb } from "./matches-db.ts";
import { query } from "./db.ts";
import {
  cleanupTestData,
  closePool,
  createTestCompetition,
  createTestFantasySeason,
  createTestGameweek,
  createTestMatch,
  createTestPlayer,
  createTestPlayerMatchStats,
  createTestTeam,
  createTestUser,
  newFixtureTracker
} from "./test-helpers.ts";
import type { Actor } from "./types.ts";

// audit_logs.actor_user_id has a real FK to profiles, and these tests don't create a
// profile fixture - an empty id makes the audit insert use NULL (actor?.id || null in
// fantasy-seasons.ts's audit()/auditWithClient()), which the FK allows, instead of a
// well-formed but nonexistent UUID, which it doesn't.
const testActor: Actor = { id: "", role: "admin" };

function hoursFromNow(hours: number): Date {
  return new Date(Date.now() + hours * 60 * 60 * 1000);
}

function daysFromNow(days: number): Date {
  return hoursFromNow(days * 24);
}

interface GameweekRow {
  id: string;
  name: string;
  starts_at: string;
  locks_at: string;
  ends_at: string;
  status: string;
}

async function fetchGameweeksForSeason(seasonId: string): Promise<GameweekRow[]> {
  const result = await query<GameweekRow>(
    `select id, name, starts_at, locks_at, ends_at, status from public.fantasy_gameweeks where fantasy_season_id = $1 order by starts_at`,
    [seasonId]
  );
  return result.rows;
}

describe("runFantasyGameweekSweep", () => {
  test("a week with matches far in the future becomes an open round", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      await createTestMatch(tracker, competitionId, home, away, daysFromNow(14));
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);

      await runFantasyGameweekSweep();

      const gameweeks = await fetchGameweeksForSeason(seasonId);
      assert.equal(gameweeks.length, 1);
      assert.equal(gameweeks[0].name, "Kolo 1");
      assert.equal(gameweeks[0].status, "open");
      assert.ok(new Date(gameweeks[0].locks_at).getTime() > Date.now());
    } finally {
      await cleanupTestData(tracker);
    }
  });

  // Regression test for a real request: a round's matches are always done well before
  // the calendar week itself ends (e.g. every league's last match is on a Thursday,
  // never Friday-Sunday) - ends_at used to sit at the following Monday regardless, so
  // scoring/locking/price movement all waited days after the games were already over.
  test("a round's window ends shortly after its own last kickoff, not the calendar week", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const lastKickoff = daysFromNow(14);
      await createTestMatch(tracker, competitionId, home, away, lastKickoff);
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);

      await runFantasyGameweekSweep();

      const gameweeks = await fetchGameweeksForSeason(seasonId);
      const endsAtMs = new Date(gameweeks[0].ends_at).getTime();
      assert.equal(endsAtMs, lastKickoff.getTime() + 6 * 60 * 60 * 1000);
    } finally {
      await cleanupTestData(tracker);
    }
  });

  test("a round whose first match already kicked off this week is locked", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      await createTestMatch(tracker, competitionId, home, away, hoursFromNow(-2));
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);

      await runFantasyGameweekSweep();

      const gameweeks = await fetchGameweeksForSeason(seasonId);
      assert.equal(gameweeks.length, 1);
      assert.equal(gameweeks[0].status, "locked");
    } finally {
      await cleanupTestData(tracker);
    }
  });

  test("a fully-played past week with a finished match is scored and marked finished", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const scorer = await createTestPlayer(tracker, home, "__test__ scorer");
      const matchId = await createTestMatch(tracker, competitionId, home, away, daysFromNow(-21), { status: "finished" });
      await createTestPlayerMatchStats(matchId, home, scorer, { fantasyPoints: 7 });
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);

      await runFantasyGameweekSweep();

      const gameweeks = await fetchGameweeksForSeason(seasonId);
      assert.equal(gameweeks.length, 1);
      assert.equal(gameweeks[0].status, "finished");
    } finally {
      await cleanupTestData(tracker);
    }
  });

  test("a past week with no finished match yet stays locked instead of being scored empty", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      await createTestMatch(tracker, competitionId, home, away, daysFromNow(-21), { status: "scheduled" });
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);

      await runFantasyGameweekSweep();

      const gameweeks = await fetchGameweeksForSeason(seasonId);
      assert.equal(gameweeks.length, 1);
      assert.equal(gameweeks[0].status, "locked");
    } finally {
      await cleanupTestData(tracker);
    }
  });

  test("re-running the sweep never changes a round that's already finished", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const scorer = await createTestPlayer(tracker, home, "__test__ scorer");
      const matchId = await createTestMatch(tracker, competitionId, home, away, daysFromNow(-21), { status: "finished" });
      await createTestPlayerMatchStats(matchId, home, scorer, { fantasyPoints: 3 });
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);

      await runFantasyGameweekSweep();
      const before = await fetchGameweeksForSeason(seasonId);
      assert.equal(before[0].status, "finished");

      // A new, earlier match lands in the same already-finished week - if the guard
      // didn't hold, this would shift the round's recorded locks_at backward. Offset by
      // hours rather than a full day so this stays in the same Monday-Sunday week no
      // matter which weekday the suite happens to run on (a full day earlier crossed
      // into the previous week whenever "today" was a Monday).
      await createTestMatch(tracker, competitionId, home, away, hoursFromNow(-21 * 24 - 2), { status: "finished" });
      await runFantasyGameweekSweep();

      const after = await fetchGameweeksForSeason(seasonId);
      assert.equal(after.length, 1);
      assert.equal(new Date(after[0].locks_at).getTime(), new Date(before[0].locks_at).getTime());
      assert.equal(after[0].status, "finished");
    } finally {
      await cleanupTestData(tracker);
    }
  });

  // Regression test for the same bug as scoreFantasySeasonGameweek's "hasn't ended yet"
  // test above, seen from the sweep's side: a round the old per-match live-scoring hook
  // wrongly flipped to "finished" before its window actually closed used to be permanently
  // excluded from reconsideration (the sweep only ever looked at status != 'finished'
  // rounds), so it could never self-correct even once its window did close for real. The
  // sweep now excludes a round only once it's *both* finished and its window has passed.
  test("a round wrongly marked finished before its window closed is un-finished and reconsidered", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      await createTestMatch(tracker, competitionId, home, away, daysFromNow(-1), { status: "finished" });
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);

      const gameweekId = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-2),
        locksAt: daysFromNow(-1),
        endsAt: daysFromNow(3),
        status: "finished"
      });

      await runFantasyGameweekSweep();

      const gameweek = await query<{ status: string }>(`select status from public.fantasy_gameweeks where id = $1`, [
        gameweekId
      ]);
      assert.equal(gameweek.rows[0]?.status, "locked");
    } finally {
      await cleanupTestData(tracker);
    }
  });

  // Real complaint: a manager who never saves a new team for a round used to score a
  // blank squad instead of keeping last round's - FantasyScreen only ever pre-fills the
  // previous picks as a suggestion on screen, it never actually saves them on its own.
  test("a manager who never saved a team for the newly-locked round keeps last round's picks", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      // Sweep's own week-derivation needs at least one real match to not bail out early -
      // dated well outside round1/round2's window below so it can't collide with them.
      await createTestMatch(tracker, competitionId, home, await createTestTeam(tracker, competitionId, "__test__ away"), daysFromNow(-30));

      const gk = await createTestPlayer(tracker, home, "__test__ gk", "golman");
      const def1 = await createTestPlayer(tracker, home, "__test__ def1", "odbrana");
      const def2 = await createTestPlayer(tracker, home, "__test__ def2", "odbrana");
      const att1 = await createTestPlayer(tracker, home, "__test__ att1", "napad");
      const att2 = await createTestPlayer(tracker, home, "__test__ att2", "napad");
      const bench = await Promise.all([1, 2, 3, 4, 5].map((n) => createTestPlayer(tracker, home, `__test__ bench${n}`, "napad")));
      const squad = [
        { playerId: gk, slot: "GK", isCaptain: true },
        { playerId: def1, slot: "DEF1" },
        { playerId: def2, slot: "DEF2" },
        { playerId: att1, slot: "ATT1" },
        { playerId: att2, slot: "ATT2" },
        { playerId: bench[0], slot: "B1" },
        { playerId: bench[1], slot: "B2" },
        { playerId: bench[2], slot: "B3" },
        { playerId: bench[3], slot: "B4" },
        { playerId: bench[4], slot: "B5" }
      ];

      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      for (const pick of squad) {
        await setFantasyPoolPlayerPrice(seasonId, pick.playerId, { price: 4, isPriceLocked: true }, testActor);
      }

      // Round 1's own deadline is still ahead of "now" (its phase must be "open" for the
      // save below to succeed at all) - what matters for carrying forward is only that it
      // started before round 2, not that it's already played out itself.
      const round1Id = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-6),
        locksAt: hoursFromNow(1),
        endsAt: daysFromNow(2),
        status: "open"
      });
      // Starts out with its deadline still ahead, so the diligent manager's own save
      // below goes through the normal "open" path rather than "reposition" (which
      // assumes an existing squad to reposition, not a brand new one) - the deadline is
      // only pushed into the past afterward, once that save has already gone through.
      const round2Id = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-1),
        locksAt: hoursFromNow(2),
        endsAt: daysFromNow(1),
        status: "open"
      });

      const savesEveryRound = await createTestUser(tracker, "__test__ diligent manager");
      const neverTouchesRound2 = await createTestUser(tracker, "__test__ forgetful manager");

      // Both managers build the exact same squad for round 1.
      for (const userId of [savesEveryRound, neverTouchesRound2]) {
        await setFantasySeasonPicks({ id: userId, role: "fan" }, { fantasySeasonId: seasonId, fantasyGameweekId: round1Id, picks: squad });
      }
      // Only the diligent one also explicitly saves a team for round 2 (different
      // captain, so it's distinguishable from a carried-forward copy of round 1).
      const round2Squad = squad.map((pick) => ({ ...pick, isCaptain: pick.slot === "DEF1" }));
      await setFantasySeasonPicks(
        { id: savesEveryRound, role: "fan" },
        { fantasySeasonId: seasonId, fantasyGameweekId: round2Id, picks: round2Squad }
      );

      // Now the deadline passes - already past its own window's end being the trigger for
      // the sweep to transition it open -> locked on the very next call.
      await query("update public.fantasy_gameweeks set locks_at = $2 where id = $1", [round2Id, hoursFromNow(-1).toISOString()]);

      await runFantasyGameweekSweep();

      const lockedStatus = await query<{ status: string }>("select status from public.fantasy_gameweeks where id = $1", [round2Id]);
      assert.equal(lockedStatus.rows[0]?.status, "locked");

      // The diligent manager's own round-2 choice (DEF1 as captain) is untouched.
      const diligentPicks = await query<{ slot: string; is_captain: boolean }>(
        "select slot, is_captain from public.fantasy_team_picks ftp join public.fantasy_teams ft on ft.id = ftp.fantasy_team_id where ft.user_id = $1 and ftp.fantasy_gameweek_id = $2",
        [savesEveryRound, round2Id]
      );
      assert.equal(diligentPicks.rows.length, 10);
      assert.equal(diligentPicks.rows.find((row) => row.is_captain)?.slot, "DEF1");

      // The forgetful manager never saved round 2 - it's now an exact copy of their
      // round-1 squad, GK as captain, not an empty/zeroed team.
      const forgetfulPicks = await query<{ player_id: string; slot: string; is_captain: boolean }>(
        "select player_id, slot, is_captain from public.fantasy_team_picks ftp join public.fantasy_teams ft on ft.id = ftp.fantasy_team_id where ft.user_id = $1 and ftp.fantasy_gameweek_id = $2",
        [neverTouchesRound2, round2Id]
      );
      assert.equal(forgetfulPicks.rows.length, 10);
      assert.equal(forgetfulPicks.rows.find((row) => row.is_captain)?.player_id, gk);
      const forgetfulSlots = new Set(forgetfulPicks.rows.map((row) => row.slot));
      assert.equal(forgetfulSlots.size, 10);
    } finally {
      await cleanupTestData(tracker);
    }
  });

  // Regression test for a real incident: an admin schedule change that touches many
  // future weeks at once (adding a return leg, weaving a mid-season team into a dozen
  // future rounds) used to fire one real push per newly-created week, all at once - a
  // burst of "new round" notifications about rounds months away nobody needed right now.
  test("does not notify when several new rounds are discovered in the same sweep", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      // Three matches seven days apart land in three distinct weeks - exactly the shape a
      // bulk schedule operation produces, as opposed to one new week appearing at a time.
      await createTestMatch(tracker, competitionId, home, away, daysFromNow(7));
      await createTestMatch(tracker, competitionId, home, away, daysFromNow(14));
      await createTestMatch(tracker, competitionId, home, away, daysFromNow(21));
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);

      const before = await query<{ count: string }>(
        "select count(*)::int as count from public.audit_logs where action = 'notifications.automatic'"
      );

      await runFantasyGameweekSweep();

      const gameweeks = await fetchGameweeksForSeason(seasonId);
      assert.equal(gameweeks.length, 3, "all three weeks should still become real rounds");

      const after = await query<{ count: string }>(
        "select count(*)::int as count from public.audit_logs where action = 'notifications.automatic'"
      );
      assert.equal(
        Number(after.rows[0]?.count),
        Number(before.rows[0]?.count),
        "no notification should fire when several rounds open in the same sweep"
      );
    } finally {
      await cleanupTestData(tracker);
    }
  });
});

describe("scoreFantasySeasonGameweek", () => {
  test("throws when no match in the round's window has finished yet", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      const gameweekId = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-8),
        locksAt: daysFromNow(-7),
        endsAt: daysFromNow(-1)
      });

      await assert.rejects(
        () => scoreFantasySeasonGameweek(gameweekId, testActor),
        (error: any) => {
          assert.equal(error.statusCode, 400);
          return true;
        }
      );
    } finally {
      await cleanupTestData(tracker);
    }
  });

  test("moves an unlocked player's price but leaves a locked player's price untouched", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const star = await createTestPlayer(tracker, home, "__test__ star");
      const lockedPlayer = await createTestPlayer(tracker, home, "__test__ locked player");
      const matchId = await createTestMatch(tracker, competitionId, home, away, daysFromNow(-1), { status: "finished" });
      await createTestPlayerMatchStats(matchId, home, star, { fantasyPoints: 12 });
      await createTestPlayerMatchStats(matchId, home, lockedPlayer, { fantasyPoints: 12 });

      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      const lockedPrice = 9;
      await setFantasyPoolPlayerPrice(seasonId, lockedPlayer, { price: lockedPrice, isPriceLocked: true }, testActor);

      const gameweekId = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-2),
        locksAt: daysFromNow(-1),
        endsAt: hoursFromNow(-1)
      });

      const result = await scoreFantasySeasonGameweek(gameweekId, testActor);
      assert.equal(result.pricedPlayers, 1); // only the unlocked player moved

      const pool = await query<{ player_id: string; current_price: string }>(
        `select player_id, current_price from public.fantasy_player_pool where fantasy_season_id = $1`,
        [seasonId]
      );
      const lockedRow = pool.rows.find((row) => row.player_id === lockedPlayer);
      const unlockedRow = pool.rows.find((row) => row.player_id === star);
      assert.equal(Number(lockedRow?.current_price), lockedPrice);
      assert.notEqual(Number(unlockedRow?.current_price), 5);
    } finally {
      await cleanupTestData(tracker);
    }
  });

  // A gameweek's matches can span several days (different teams play on different days
  // of the same round) - scoring is fired live after every single match finishes, not
  // just once by the sweep at the very end. Regression test for a real bug: scoring used
  // to finalize the WHOLE round (lock it forever + move every price) the moment the
  // first match of a multi-day round finished, even though the round's own window
  // (ends_at) hadn't closed yet and other matches in it were still to be played.
  test("scoring a round whose window hasn't ended yet updates points live but leaves prices and status alone", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const star = await createTestPlayer(tracker, home, "__test__ star");
      // This match (yesterday) already finished, but the round it belongs to also
      // covers a second match-day tomorrow (endsAt in the future) - the round is still
      // being played out, not over.
      const matchId = await createTestMatch(tracker, competitionId, home, away, daysFromNow(-1), { status: "finished" });
      await createTestPlayerMatchStats(matchId, home, star, { fantasyPoints: 12 });

      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      const poolBefore = await query<{ current_price: string }>(
        `select current_price from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = $2`,
        [seasonId, star]
      );

      const gameweekId = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-2),
        locksAt: daysFromNow(-1),
        endsAt: daysFromNow(1),
        status: "locked"
      });

      const result = await scoreFantasySeasonGameweek(gameweekId, testActor);
      assert.equal(result.pricedPlayers, 0);

      const gameweeks = await fetchGameweeksForSeason(seasonId);
      assert.equal(gameweeks[0]?.status, "locked");

      const poolAfter = await query<{ current_price: string }>(
        `select current_price from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = $2`,
        [seasonId, star]
      );
      assert.equal(Number(poolAfter.rows[0]?.current_price), Number(poolBefore.rows[0]?.current_price));
    } finally {
      await cleanupTestData(tracker);
    }
  });

  // A match finished directly (setMatchStatus, no lineup or events ever recorded - see
  // the admin's "unesi konacan rezultat" action) leaves player_match_stats empty for
  // every player in it. The rule is every player, every round, no exceptions - a match
  // finished this way now counts as 0 points for everyone on both teams (not skipped),
  // so their price still moves down like any other round with no return to show for it.
  test("a match finished with no recorded player stats still moves every player's price down", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const player = await createTestPlayer(tracker, home, "__test__ untracked player");
      // Mirrors setMatchStatusDb("finished", { homeScore, awayScore }) with no lineup or
      // events - a final score exists, but public.player_match_stats stays empty.
      await createTestMatch(tracker, competitionId, home, away, daysFromNow(-1), {
        status: "finished",
        homeScore: 5,
        awayScore: 0
      });

      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      const startingPrice = 8;
      await setFantasyPoolPlayerPrice(seasonId, player, { price: startingPrice, isPriceLocked: false }, testActor);

      const gameweekId = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-2),
        locksAt: daysFromNow(-1),
        endsAt: hoursFromNow(-1)
      });

      const result = await scoreFantasySeasonGameweek(gameweekId, testActor);
      assert.equal(result.pricedPlayers, 1);

      const pool = await query<{ current_price: string }>(
        `select current_price from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = $2`,
        [seasonId, player]
      );
      assert.equal(Number(pool.rows[0]?.current_price), startingPrice - 0.1);
    } finally {
      await cleanupTestData(tracker);
    }
  });

  // The flip side of the test above: a team with no match at all this round (a bye, or a
  // league whose fixtures simply haven't reached this week yet) must not be treated as
  // "0 points" - its players' prices stay untouched, unlike the untracked-but-played case.
  test("a team with no match at all this round has its players' prices left alone", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const byeTeam = await createTestTeam(tracker, competitionId, "__test__ bye team");
      const byePlayer = await createTestPlayer(tracker, byeTeam, "__test__ bye player");
      await createTestMatch(tracker, competitionId, home, away, daysFromNow(-1), {
        status: "finished",
        homeScore: 1,
        awayScore: 1
      });

      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      const startingPrice = 8;
      await setFantasyPoolPlayerPrice(seasonId, byePlayer, { price: startingPrice, isPriceLocked: false }, testActor);

      const gameweekId = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-2),
        locksAt: daysFromNow(-1),
        endsAt: hoursFromNow(-1)
      });

      await scoreFantasySeasonGameweek(gameweekId, testActor);

      const pool = await query<{ current_price: string }>(
        `select current_price from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = $2`,
        [seasonId, byePlayer]
      );
      assert.equal(Number(pool.rows[0]?.current_price), startingPrice);
    } finally {
      await cleanupTestData(tracker);
    }
  });

  // A real distinction the admin draws live: when a match actually gets a lineup built
  // (RosterPhase), a player left out of it entirely (not present that day) takes a flat,
  // harsher penalty than someone who played and simply had a quiet match.
  test("a player left out of an actually-built lineup takes the flat exclusion penalty, not the normal step", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const inLineup = await createTestPlayer(tracker, home, "__test__ played");
      const leftOut = await createTestPlayer(tracker, home, "__test__ left out");
      const matchId = await createTestMatch(tracker, competitionId, home, away, daysFromNow(-1), { status: "finished" });
      // A real lineup was built for this match - inLineup is in it, leftOut deliberately
      // isn't (absent that day), same as an admin excluding a player in RosterPhase.
      await upsertLineupDb(matchId, { players: [{ playerId: inLineup, teamId: home, isStarter: true }] }, testActor);

      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      const startingPrice = 8;
      await setFantasyPoolPlayerPrice(seasonId, inLineup, { price: startingPrice, isPriceLocked: false }, testActor);
      await setFantasyPoolPlayerPrice(seasonId, leftOut, { price: startingPrice, isPriceLocked: false }, testActor);

      const gameweekId = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-2),
        locksAt: daysFromNow(-1),
        endsAt: hoursFromNow(-1)
      });

      await scoreFantasySeasonGameweek(gameweekId, testActor);

      const pool = await query<{ player_id: string; current_price: string }>(
        `select player_id, current_price from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = any($2::uuid[])`,
        [seasonId, [inLineup, leftOut]]
      );
      const byId = new Map(pool.rows.map((row) => [row.player_id, Number(row.current_price)]));
      // In the lineup but no recorded stats (0 points) - the normal, smaller step.
      assert.equal(byId.get(inLineup), startingPrice - 0.1);
      // Left out of an actually-built lineup entirely - the flat, harsher penalty.
      assert.equal(byId.get(leftOut), startingPrice - 1);
    } finally {
      await cleanupTestData(tracker);
    }
  });
});

describe("setFantasyPoolPlayerPrice / setFantasyPoolPlayerAvailability", () => {
  test("rejects a price outside the 4-15 range", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const team = await createTestTeam(tracker, competitionId);
      const player = await createTestPlayer(tracker, team);
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);

      await assert.rejects(() => setFantasyPoolPlayerPrice(seasonId, player, { price: 20, isPriceLocked: true }, testActor));
      await assert.rejects(() => setFantasyPoolPlayerPrice(seasonId, player, { price: 1, isPriceLocked: true }, testActor));
    } finally {
      await cleanupTestData(tracker);
    }
  });

  // Regression test: setFantasyPoolPlayerPrice/Availability used to `returning *` the bare
  // fantasy_player_pool row, which has no display_name/team_name/competition_name columns -
  // the pool card in the UI would blank out immediately after an edit until the page was
  // reloaded. Both functions now re-fetch through the same join the list endpoint uses.
  test("price and availability responses still carry the player's display info", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const team = await createTestTeam(tracker, competitionId, "__test__ regression team");
      const player = await createTestPlayer(tracker, team, "__test__ regression player");
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);

      const priced = await setFantasyPoolPlayerPrice(seasonId, player, { price: 8, isPriceLocked: true }, testActor);
      assert.equal(priced.displayName, "__test__ regression player");
      assert.equal(priced.teamName, "__test__ regression team");

      const toggled = await setFantasyPoolPlayerAvailability(seasonId, player, { isAvailable: false }, testActor);
      assert.equal(toggled.displayName, "__test__ regression player");
      assert.equal(toggled.teamName, "__test__ regression team");
    } finally {
      await cleanupTestData(tracker);
    }
  });
});

// A manual price edit locks the player unless isPriceLocked: false is passed explicitly
// (see setFantasyPoolPlayerPrice), so a whole pass of "set a fair starting price for every
// notable player" silently freezes each of them out of automatic movement forever - this
// is exactly what happened to the live pool. releaseAllLockedPrices is the bulk undo.
describe("releaseAllLockedPrices", () => {
  test("unlocks every locked player in the season and leaves others untouched", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const team = await createTestTeam(tracker, competitionId);
      const locked1 = await createTestPlayer(tracker, team);
      const locked2 = await createTestPlayer(tracker, team);
      const neverLocked = await createTestPlayer(tracker, team);
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);

      await setFantasyPoolPlayerPrice(seasonId, locked1, { price: 9, isPriceLocked: true }, testActor);
      await setFantasyPoolPlayerPrice(seasonId, locked2, { price: 7, isPriceLocked: true }, testActor);
      await setFantasyPoolPlayerPrice(seasonId, neverLocked, { price: 5, isPriceLocked: false }, testActor);

      const result = await releaseAllLockedPrices(seasonId, testActor);
      assert.equal(result.released, 2);

      const rows = await query<{ player_id: string; is_price_locked: boolean }>(
        "select player_id, is_price_locked from public.fantasy_player_pool where fantasy_season_id = $1",
        [seasonId]
      );
      for (const row of rows.rows) {
        assert.equal(row.is_price_locked, false, `${row.player_id} should be unlocked`);
      }
    } finally {
      await cleanupTestData(tracker);
    }
  });

  test("does nothing when no players are locked", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const team = await createTestTeam(tracker, competitionId);
      await createTestPlayer(tracker, team);
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);

      const result = await releaseAllLockedPrices(seasonId, testActor);
      assert.equal(result.released, 0);
    } finally {
      await cleanupTestData(tracker);
    }
  });
});

describe("syncFantasySeasonPool", () => {
  test("a brand-new player with no stats debuts at the established price floor, not calculate_base_price's own lower default", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const team = await createTestTeam(tracker, competitionId);
      const freshPlayer = await createTestPlayer(tracker, team);
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);

      await syncFantasySeasonPool(seasonId, testActor);

      const rows = await query<{ current_price: string; base_price: string }>(
        "select current_price, base_price from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = $2",
        [seasonId, freshPlayer]
      );
      assert.equal(rows.rowCount, 1);
      assert.ok(Number(rows.rows[0].current_price) >= 8, `expected debut price >= 8, got ${rows.rows[0].current_price}`);
      assert.ok(Number(rows.rows[0].base_price) >= 8, `expected debut base_price >= 8, got ${rows.rows[0].base_price}`);
    } finally {
      await cleanupTestData(tracker);
    }
  });
});

describe("applyFantasyPoolPriceAdjustment", () => {
  test("floors anyone below the floor, then raises everyone by the same amount, without locking anyone", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const team = await createTestTeam(tracker, competitionId);
      const cheap = await createTestPlayer(tracker, team);
      const mid = await createTestPlayer(tracker, team);
      const expensive = await createTestPlayer(tracker, team);
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);

      await setFantasyPoolPlayerPrice(seasonId, cheap, { price: 4, isPriceLocked: false }, testActor);
      await setFantasyPoolPlayerPrice(seasonId, mid, { price: 7, isPriceLocked: false }, testActor);
      await setFantasyPoolPlayerPrice(seasonId, expensive, { price: 11, isPriceLocked: false }, testActor);

      const result = await applyFantasyPoolPriceAdjustment(seasonId, { floor: 6, raise: 2 }, testActor);
      assert.equal(result.updatedPlayers, 3);

      const rows = await query<{ player_id: string; current_price: string; base_price: string; is_price_locked: boolean }>(
        "select player_id, current_price, base_price, is_price_locked from public.fantasy_player_pool where fantasy_season_id = $1",
        [seasonId]
      );
      const byPlayer = new Map(rows.rows.map((row) => [row.player_id, row]));

      // 4 is below the floor of 6, so it's lifted to 6 first, then +2 -> 8.
      assert.equal(Number(byPlayer.get(cheap)!.current_price), 8);
      // 7 is already above the floor, so the floor does nothing - just +2 -> 9.
      assert.equal(Number(byPlayer.get(mid)!.current_price), 9);
      // 11 is well above the floor - just +2 -> 13.
      assert.equal(Number(byPlayer.get(expensive)!.current_price), 13);

      for (const row of rows.rows) {
        assert.equal(Number(row.base_price), Number(row.current_price), "base_price should match the new current_price");
        assert.equal(row.is_price_locked, false, "this bulk adjustment must never lock a player's price");
      }
    } finally {
      await cleanupTestData(tracker);
    }
  });
});

describe("backfillUnmovedPlayerPrices", () => {
  // The real-world case this exists for: a player locked before the season's first round
  // ever scored sat frozen at the exact same price through several already-finished
  // rounds. Unlocking them (releaseAllLockedPrices) only stops them being skipped from
  // here on - this replays the rounds they missed so they land where they'd already be
  // if they had never been locked in the first place.
  test("catches a newly-unlocked player up on every round it missed, most-recent delta only", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const frozen = await createTestPlayer(tracker, home, "__test__ frozen star");

      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      const startingPrice = 8;
      await setFantasyPoolPlayerPrice(seasonId, frozen, { price: startingPrice, isPriceLocked: true }, testActor);

      const match1 = await createTestMatch(tracker, competitionId, home, away, daysFromNow(-4), { status: "finished" });
      await createTestPlayerMatchStats(match1, home, frozen, { fantasyPoints: 12 });
      const round1Id = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-5),
        locksAt: daysFromNow(-4),
        endsAt: daysFromNow(-3)
      });
      await scoreFantasySeasonGameweek(round1Id, testActor);

      const match2 = await createTestMatch(tracker, competitionId, home, away, daysFromNow(-1), { status: "finished" });
      await createTestPlayerMatchStats(match2, home, frozen, { fantasyPoints: 12 });
      const round2Id = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-2),
        locksAt: daysFromNow(-1),
        endsAt: hoursFromNow(-1)
      });
      await scoreFantasySeasonGameweek(round2Id, testActor);

      // Still exactly the locked-in price after two scored rounds - the freeze in effect.
      const beforeUnlock = await query<{ current_price: string }>(
        `select current_price from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = $2`,
        [seasonId, frozen]
      );
      assert.equal(Number(beforeUnlock.rows[0]?.current_price), startingPrice);

      await releaseAllLockedPrices(seasonId, testActor);
      const result = await backfillUnmovedPlayerPrices(seasonId, testActor);
      assert.equal(result.roundsReplayed, 2);
      assert.equal(result.playersMoved, 1);

      const pool = await query<{ current_price: string; last_price_delta: string }>(
        `select current_price, last_price_delta from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = $2`,
        [seasonId, frozen]
      );
      // 12 points beat the price both rounds - +0.1 each, same as if never locked.
      assert.equal(Number(pool.rows[0]?.current_price), startingPrice + 0.2);
      // last_price_delta reflects only the most recent replayed round, not the cumulative total.
      assert.equal(Number(pool.rows[0]?.last_price_delta), 0.1);
    } finally {
      await cleanupTestData(tracker);
    }
  });

  test("does nothing when every player has already moved off their base price", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const team = await createTestTeam(tracker, competitionId);
      const player = await createTestPlayer(tracker, team);
      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      await setFantasyPoolPlayerPrice(seasonId, player, { price: 6, isPriceLocked: false }, testActor);
      // Manually move it off base_price without a locked history to backfill.
      await query("update public.fantasy_player_pool set current_price = 6.1 where fantasy_season_id = $1 and player_id = $2", [
        seasonId,
        player
      ]);

      const result = await backfillUnmovedPlayerPrices(seasonId, testActor);
      assert.equal(result.playersMoved, 0);
      assert.equal(result.roundsReplayed, 0);
    } finally {
      await cleanupTestData(tracker);
    }
  });
});

// Real incident this exists for: a team was deleted from a league's history entirely
// (not just cancelled - gone, matches and all) weeks after a round it played in had
// already been scored - every pick that scored off a now-deleted match's stats was left
// holding points for a match that, as far as the record is concerned, never happened.
describe("recomputeGameweekPoints", () => {
  test("zeroes out a pick's points once its match is deleted, without touching price", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const away = await createTestTeam(tracker, competitionId, "__test__ away");
      const scorer = await createTestPlayer(tracker, home, "__test__ scorer");

      const matchId = await createTestMatch(tracker, competitionId, home, away, daysFromNow(-10), { status: "finished" });
      await createTestPlayerMatchStats(matchId, home, scorer, { fantasyPoints: 9 });

      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      await setFantasyPoolPlayerPrice(seasonId, scorer, { price: 5, isPriceLocked: false }, testActor);

      const gameweekId = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-11),
        locksAt: daysFromNow(-10),
        endsAt: daysFromNow(-9)
      });
      await scoreFantasySeasonGameweek(gameweekId, testActor);

      const userId = await createTestUser(tracker, "__test__ manager");
      // A real save would have gone through setFantasySeasonPicks before the round locked -
      // scoreFantasySeasonGameweek has already run above, so this inserts the pick and its
      // already-scored points directly, exactly mirroring what "a real squad, already
      // scored, weeks ago" looks like in the table (cleaned up via the season's cascade).
      const teamRow = await query<{ id: string }>(
        `insert into public.fantasy_teams (fantasy_season_id, user_id, name, budget_cap) values ($1,$2,$3,100) returning id`,
        [seasonId, userId, "__test__ manager tim"]
      );
      await query(
        `insert into public.fantasy_team_picks (fantasy_team_id, player_id, fantasy_gameweek_id, slot, is_captain, points)
         values ($1,$2,$3,'ATT1',false,9)`,
        [teamRow.rows[0].id, scorer, gameweekId]
      );
      await query(`update public.fantasy_teams set total_points = 9 where id = $1`, [teamRow.rows[0].id]);

      const priceBefore = await query<{ current_price: string }>(
        `select current_price from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = $2`,
        [seasonId, scorer]
      );

      await deleteMatchDb(matchId, testActor);
      const result = await recomputeGameweekPoints(gameweekId, testActor);
      assert.equal(result.updatedPicks, 1);

      const pick = await query<{ points: number }>(`select points from public.fantasy_team_picks where fantasy_team_id = $1`, [
        teamRow.rows[0].id
      ]);
      assert.equal(pick.rows[0].points, 0);

      const team = await query<{ total_points: number }>(`select total_points from public.fantasy_teams where id = $1`, [
        teamRow.rows[0].id
      ]);
      assert.equal(team.rows[0].total_points, 0);

      const priceAfter = await query<{ current_price: string }>(
        `select current_price from public.fantasy_player_pool where fantasy_season_id = $1 and player_id = $2`,
        [seasonId, scorer]
      );
      assert.equal(priceAfter.rows[0]?.current_price, priceBefore.rows[0]?.current_price);
    } finally {
      await cleanupTestData(tracker);
    }
  });

  test("rejects a gameweek id that does not exist", async () => {
    await assert.rejects(
      () => recomputeGameweekPoints(randomUUID(), testActor),
      (error: any) => {
        assert.equal(error.statusCode, 404);
        return true;
      }
    );
  });
});

describe("createFantasySeason", () => {
  test("rejects an empty competitionIds list", async () => {
    await assert.rejects(() => createFantasySeason({ name: "__test__ no leagues", competitionIds: [] }, testActor));
  });
});

describe("setFantasySeasonPicks", () => {
  // A manager who joined (or simply never got around to it) after round 1 already
  // locked has no previous-round picks to compare against - withSeasonTeamDetails used
  // to compute isUnlimited from the round number alone (only true for rounds 1/6/11),
  // so their very first team, built in any other round, looked exactly like an existing
  // squad making 10 transfers and got rejected outright. Building a first team can never
  // be limited the same way as editing one, in any round.
  test("a first-ever team built outside rounds 1/6/11 is not treated as a transfer-limited edit", async () => {
    const tracker = newFixtureTracker();
    try {
      const competitionId = await createTestCompetition(tracker);
      const home = await createTestTeam(tracker, competitionId, "__test__ home");
      const gk = await createTestPlayer(tracker, home, "__test__ gk", "golman");
      const def1 = await createTestPlayer(tracker, home, "__test__ def1", "odbrana");
      const def2 = await createTestPlayer(tracker, home, "__test__ def2", "odbrana");
      const att1 = await createTestPlayer(tracker, home, "__test__ att1", "napad");
      const att2 = await createTestPlayer(tracker, home, "__test__ att2", "napad");
      const bench = await Promise.all(
        [1, 2, 3, 4, 5].map((n) => createTestPlayer(tracker, home, `__test__ bench${n}`, "napad"))
      );

      const seasonId = await createTestFantasySeason(tracker, [competitionId]);
      await syncFantasySeasonPool(seasonId, testActor);
      // Cheap squad well within the 100 CR default budget cap.
      for (const playerId of [gk, def1, def2, att1, att2, ...bench]) {
        await setFantasyPoolPlayerPrice(seasonId, playerId, { price: 4, isPriceLocked: true }, testActor);
      }

      // Round 1 already locked in the past - this user never touched it - and round 2
      // is the currently-open round they're building their first-ever team in.
      await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-14),
        locksAt: daysFromNow(-13),
        endsAt: daysFromNow(-7),
        status: "finished"
      });
      const round2Id = await createTestGameweek(tracker, seasonId, {
        startsAt: daysFromNow(-6),
        locksAt: hoursFromNow(6),
        endsAt: daysFromNow(1),
        status: "open"
      });

      const userId = await createTestUser(tracker, "__test__ latecomer");
      const actor: Actor = { id: userId, role: "fan" };

      const result = await setFantasySeasonPicks(actor, {
        fantasySeasonId: seasonId,
        fantasyGameweekId: round2Id,
        picks: [
          { playerId: gk, slot: "GK", isCaptain: true },
          { playerId: def1, slot: "DEF1" },
          { playerId: def2, slot: "DEF2" },
          { playerId: att1, slot: "ATT1" },
          { playerId: att2, slot: "ATT2" },
          { playerId: bench[0], slot: "B1" },
          { playerId: bench[1], slot: "B2" },
          { playerId: bench[2], slot: "B3" },
          { playerId: bench[3], slot: "B4" },
          { playerId: bench[4], slot: "B5" }
        ]
      });

      assert.equal(result.transferWindow?.isUnlimited, true);
      assert.equal(result.picks.length, 10);
    } finally {
      await cleanupTestData(tracker);
    }
  });
});

after(async () => {
  await closePool();
});
