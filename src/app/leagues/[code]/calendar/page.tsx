import Image from "next/image";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { formatParisDateTime } from "@/lib/format-date";
import { listCard } from "@/lib/ui";
import { FALLBACK_SCORER_TIER, FALLBACK_ASSIST_TIER, type OddsTier } from "@/lib/scoring/points";
import { computeTeamForm } from "@/lib/scoring/team-form";
import { getMostRecentFinishedMatchIdByTeam, resolveRecentRedCardedPlayerIds } from "@/lib/recent-red-cards";
import { KNOCKOUT_STAGE_LABEL } from "@/lib/knockout-stage-label";
import { BackLink } from "@/app/BackLink";
import { MatchPredictionCard } from "./MatchPredictionCard";
import type { Position } from "@/types/database";
import { GoalBell } from "./GoalBell";

export default async function CalendarPage({ params }: PageProps<"/leagues/[code]/calendar">) {
  const { code } = await params;
  const supabase = await createClient();
  // getSession() : le proxy a déjà validé la session pour cette requête (voir layout.tsx), pas
  // besoin de repayer un aller-retour réseau à Supabase Auth ici.
  const [
    {
      data: { session },
    },
    { data: league },
  ] = await Promise.all([
    supabase.auth.getSession(),
    supabase.from("leagues").select("id, name, football_data_code, active").eq("football_data_code", code).maybeSingle(),
  ]);
  const user = session?.user ?? null;

  if (!league || !league.active) notFound();

  const [{ data: seasons }, { data: teamsData }] = await Promise.all([
    supabase.from("seasons").select("id").eq("league_id", league.id).order("year", { ascending: false }).limit(1),
    supabase.from("teams").select("id, name, logo_url").eq("league_id", league.id),
  ]);
  const season = seasons?.[0];
  const teamById = new Map((teamsData ?? []).map((t) => [t.id, t]));
  const teamIds = (teamsData ?? []).map((t) => t.id);

  if (!season) {
    return (
      <main className="mx-auto w-full max-w-2xl flex-1 p-6">
        <h1 className="text-3xl font-bold">{league.name}</h1>
        <p className="mt-4 text-mute">Saison pas encore synchronisée.</p>
      </main>
    );
  }

  const { data: matches } = await supabase
    .from("matches")
    .select(
      "id, home_team_id, away_team_id, kickoff_at, status, home_score, away_score, favorite_team_id, odds_tier, matchday, stage, penalty_winner_team_id"
    )
    .eq("season_id", season.id)
    .order("kickoff_at", { ascending: true });

  const allMatches = matches ?? [];
  // "live" à part : mélangé à "à venir", un match déjà en cours (avec un score) donnait
  // l'impression d'être encore une simple prédiction à faire plutôt qu'un match en train de se jouer.
  const live = allMatches.filter((m) => m.status === "live");
  const upcoming = allMatches.filter((m) => m.status === "scheduled");
  const recentFinished = allMatches
    .filter((m) => m.status === "finished")
    .sort((a, b) => b.kickoff_at.localeCompare(a.kickoff_at))
    .slice(0, 10);

  // Forme récente (3 derniers résultats) affichée sous le logo de chaque équipe sur les cartes de
  // pronostic — recalculée depuis les matchs déjà en base à chaque affichage, donc toujours à jour
  // dès qu'un match se termine, sans rien à rafraîchir séparément.
  const finishedForForm = allMatches
    .filter((m) => m.status === "finished" && m.home_score != null && m.away_score != null)
    .map((m) => ({
      homeTeamId: m.home_team_id,
      awayTeamId: m.away_team_id,
      homeScore: m.home_score as number,
      awayScore: m.away_score as number,
      kickoffAt: m.kickoff_at,
      penaltyWinnerTeamId: m.penalty_winner_team_id,
    }));
  const teamFormById = new Map(teamIds.map((id) => [id, computeTeamForm(finishedForForm, id)]));

  // Carton rouge récent : le dernier match terminé de chaque équipe, puis les joueurs expulsés
  // (rouge) lors de ce match précis — voir recent-red-cards.ts pour le raisonnement complet.
  const lastMatchIdByTeam = getMostRecentFinishedMatchIdByTeam(
    allMatches
      .filter((m) => m.status === "finished")
      .map((m) => ({ id: m.id, homeTeamId: m.home_team_id, awayTeamId: m.away_team_id, kickoffAt: m.kickoff_at })),
    teamIds
  );
  const upcomingMatchIds = [...live, ...upcoming].map((m) => m.id);

  const [
    { data: fullPredictions },
    { data: doubledPredictions },
    { data: players },
    { data: setting },
    { data: pointConfigRows },
    { data: scorerTierPointsRows },
    { data: playerTierRows },
    { data: assistTierPointsRows },
    { data: playerAssistTierRows },
    { data: resultMultiplierRows },
    { data: goalSubscriptions },
  ] = await Promise.all([
    supabase
      .from("match_predictions")
      .select(
        "match_id, predicted_home_score, predicted_away_score, predicted_scorer_player_id, predicted_assist_player_id, is_doubled"
      )
      .eq("user_id", user!.id)
      .in("match_id", upcomingMatchIds.length > 0 ? upcomingMatchIds : [-1]),
    // x2 actif éventuel, sur N'IMPORTE QUEL match de la saison (pas seulement scheduled/live
    // comme fullPredictions ci-dessus) : un x2 posé sur un match qui vient de terminer doit
    // continuer à bloquer le bouton sur les autres matchs de la même journée, sinon l'UI l'offre
    // à tort alors que le serveur le refusera (le match qui le porte est verrouillé, indéplaçable).
    supabase
      .from("match_predictions")
      .select("match_id")
      .eq("user_id", user!.id)
      .eq("is_doubled", true)
      .in("match_id", allMatches.length > 0 ? allMatches.map((m) => m.id) : [-1]),
    supabase
      .from("players")
      .select("id, name, team_id, position")
      .in("team_id", teamIds.length > 0 ? teamIds : [-1])
      .is("left_at", null)
      .order("name"),
    supabase.from("app_settings").select("value").eq("key", "match_prediction_lock_hours_before_kickoff").single(),
    supabase.from("point_config").select("key, points").in("key", ["match_exact_score", "match_correct_result_no_score"]),
    supabase.from("match_scorer_tier_points").select("tier, points"),
    supabase.from("player_scoring_tier").select("player_id, tier").eq("season_id", season.id),
    supabase.from("match_assist_tier_points").select("tier, points"),
    supabase.from("player_assist_tier").select("player_id, tier").eq("season_id", season.id),
    supabase.from("match_result_tier_multipliers").select("tier, favorite_multiplier_pct, underdog_multiplier_pct, draw_multiplier_pct"),
    supabase
      .from("match_goal_subscriptions")
      .select("match_id")
      .eq("user_id", user!.id)
      .in("match_id", upcomingMatchIds.length > 0 ? upcomingMatchIds : [-1]),
  ]);

  const recentlyRedCardedPlayerIds = await resolveRecentRedCardedPlayerIds(
    supabase,
    [...new Set(lastMatchIdByTeam.values())],
    players ?? []
  );

  const predictionByMatchId = new Map((fullPredictions ?? []).map((p) => [p.match_id, p]));
  const goalSubscribedMatchIds = new Set((goalSubscriptions ?? []).map((s) => s.match_id));
  // x2 : un seul actif par journée (un seul championnat ici, cette page ne traite que celui-ci) —
  // retrouve, pour chaque journée, quel match porte le x2 actuellement, pour désactiver le bouton
  // sur tous les autres matchs de cette même journée plutôt que de laisser deux actifs en même temps.
  const doubledMatchIds = new Set((doubledPredictions ?? []).map((p) => p.match_id));
  const doubledMatchIdByMatchday = new Map<number, number>();
  for (const m of allMatches) {
    if (doubledMatchIds.has(m.id) && m.matchday != null) doubledMatchIdByMatchday.set(m.matchday, m.id);
  }
  const playersByTeamId = new Map<number, Array<{ id: number; name: string; position: Position }>>();
  for (const p of players ?? []) {
    if (!playersByTeamId.has(p.team_id)) playersByTeamId.set(p.team_id, []);
    playersByTeamId.get(p.team_id)!.push({ id: p.id, name: p.name, position: p.position });
  }
  const lockHours = Number(setting?.value ?? 1);

  const pointConfigMap = new Map((pointConfigRows ?? []).map((r) => [r.key, r.points]));
  const scorerTierPoints = new Map((scorerTierPointsRows ?? []).map((r) => [r.tier, r.points]));
  const playerTierById = new Map((playerTierRows ?? []).map((r) => [r.player_id, r.tier]));
  const assistTierPoints = new Map((assistTierPointsRows ?? []).map((r) => [r.tier, r.points]));
  const playerAssistTierById = new Map((playerAssistTierRows ?? []).map((r) => [r.player_id, r.tier]));
  const matchExactScoreBonus = pointConfigMap.get("match_exact_score") ?? 20;
  const matchCorrectResultNoScore = pointConfigMap.get("match_correct_result_no_score") ?? 50;
  const scorerTierPointsObj = Object.fromEntries(scorerTierPoints);
  const assistTierPointsObj = Object.fromEntries(assistTierPoints);
  const multiplierByTierObj = Object.fromEntries(
    (resultMultiplierRows ?? []).map((r) => [
      r.tier,
      {
        favoriteMultiplierPct: r.favorite_multiplier_pct,
        underdogMultiplierPct: r.underdog_multiplier_pct,
        drawMultiplierPct: r.draw_multiplier_pct,
      },
    ])
  );

  // Groupe d'abord par journée (numéro officiel du championnat), puis par date à l'intérieur —
  // une journée s'étale souvent sur plusieurs jours (vendredi à lundi).
  const matchdayGroups = new Map<
    string,
    { matchday: number | null; stage: string | null; dates: Map<string, typeof upcoming> }
  >();
  // Match avancé : joué plus de 7 jours avant la date médiane de sa journée (cas réel : 2 matchs
  // de la J23 de Liga joués début décembre). Rangé sous sa journée, il se retrouvait tout en bas
  // derrière des dizaines de matchs, introuvable — sorti dans un groupe à part, affiché en tête.
  const ADVANCED_MATCH_GAP_MS = 7 * 24 * 3600_000;
  const medianKickoffByMatchday = new Map<number, number>();
  {
    const kickoffsByMatchday = new Map<number, number[]>();
    for (const m of allMatches) {
      if (m.matchday == null) continue;
      if (!kickoffsByMatchday.has(m.matchday)) kickoffsByMatchday.set(m.matchday, []);
      kickoffsByMatchday.get(m.matchday)!.push(new Date(m.kickoff_at).getTime());
    }
    for (const [matchday, kickoffs] of kickoffsByMatchday) {
      kickoffs.sort((a, b) => a - b);
      medianKickoffByMatchday.set(matchday, kickoffs[Math.floor(kickoffs.length / 2)]);
    }
  }
  const isAdvanced = (m: (typeof upcoming)[number]) =>
    m.matchday != null &&
    new Date(m.kickoff_at).getTime() < (medianKickoffByMatchday.get(m.matchday) ?? 0) - ADVANCED_MATCH_GAP_MS;

  for (const m of upcoming) {
    const advanced = isAdvanced(m);
    const matchdayKey = advanced ? "advanced" : m.matchday != null ? String(m.matchday) : "—";
    if (!matchdayGroups.has(matchdayKey))
      matchdayGroups.set(matchdayKey, { matchday: advanced ? -1 : m.matchday, stage: m.stage, dates: new Map() });
    const group = matchdayGroups.get(matchdayKey)!;
    const dateKey = formatParisDateTime(m.kickoff_at).split(" à")[0];
    if (!group.dates.has(dateKey)) group.dates.set(dateKey, []);
    group.dates.get(dateKey)!.push(m);
  }

  const teamLabel = (id: number) => {
    const t = teamById.get(id);
    return t ? { name: t.name, logoUrl: t.logo_url } : { name: "?", logoUrl: null };
  };

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-3xl font-bold">{league.name} — Calendrier</h1>
        <BackLink href="/calendar" />
      </div>

      {recentFinished.length > 0 && (
        <section className="mb-8">
          <h2 className="mb-3 text-lg font-bold">Derniers résultats</h2>
          <ul className={listCard}>
            {recentFinished.map((m) => (
              <ScoreRow key={m.id} home={teamLabel(m.home_team_id)} away={teamLabel(m.away_team_id)} homeScore={m.home_score} awayScore={m.away_score} />
            ))}
          </ul>
        </section>
      )}

      {live.length > 0 && (
        <section className="mb-8">
          <h2 className="mb-3 flex items-center gap-2 text-lg font-bold">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-bad opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-bad" />
            </span>
            En direct
          </h2>
          <ul className={listCard}>
            {live.map((m) => (
              <ScoreRow
                key={m.id}
                home={teamLabel(m.home_team_id)}
                away={teamLabel(m.away_team_id)}
                homeScore={m.home_score}
                awayScore={m.away_score}
                goalBell={{ matchId: m.id, initialSubscribed: goalSubscribedMatchIds.has(m.id) }}
              />
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2 className="mb-3 text-lg font-bold">À venir</h2>
        {[...matchdayGroups.entries()]
          // Trié par numéro de journée, pas par ordre de rencontre : un match reporté à une date
          // plus tardive que la journée suivante ferait sinon apparaître les journées dans le
          // désordre (ex: J6 avant J4/J5 si un match de J4 a été reprogrammé après ceux de J6).
          .sort(([, a], [, b]) => (a.matchday ?? Infinity) - (b.matchday ?? Infinity))
          .map(([matchdayKey, { matchday, stage, dates }]) => (
          <div key={matchdayKey} className="mb-6">
            {matchday != null && (
              <div className="mb-3 flex items-center gap-3">
                <h3 className="text-lg font-bold">
                  {matchdayKey === "advanced"
                    ? "Matchs avancés"
                    : (stage && KNOCKOUT_STAGE_LABEL[stage]) || `Journée ${matchday}`}
                </h3>
                <span className="h-px flex-1 bg-line" />
              </div>
            )}
            {[...dates.entries()].map(([date, dayMatches]) => (
              <div key={date} className="mb-4">
                <h4 className="mb-2 text-sm font-bold text-mute">{date}</h4>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {dayMatches.map((m) => {
                    const home = teamLabel(m.home_team_id);
                    const away = teamLabel(m.away_team_id);
                    const homePlayers = playersByTeamId.get(m.home_team_id) ?? [];
                    const awayPlayers = playersByTeamId.get(m.away_team_id) ?? [];
                    const existing = predictionByMatchId.get(m.id);
                    const lockAt = new Date(new Date(m.kickoff_at).getTime() - lockHours * 3600_000);
                    const locked = lockAt <= new Date();

                    return (
                      <MatchPredictionCard
                        key={m.id}
                        leagueCode={code}
                        matchId={m.id}
                        kickoffAt={m.kickoff_at}
                        homeTeamName={home.name}
                        awayTeamName={away.name}
                        homeLogoUrl={home.logoUrl}
                        awayLogoUrl={away.logoUrl}
                        homeForm={teamFormById.get(m.home_team_id) ?? []}
                        awayForm={teamFormById.get(m.away_team_id) ?? []}
                        homePlayers={homePlayers}
                        awayPlayers={awayPlayers}
                        redCardedPlayerIds={recentlyRedCardedPlayerIds}
                        locked={locked}
                        initialGoalSubscribed={goalSubscribedMatchIds.has(m.id)}
                        initialIsDoubled={existing?.is_doubled ?? false}
                        doubledElsewhere={
                          m.matchday != null &&
                          doubledMatchIdByMatchday.has(m.matchday) &&
                          doubledMatchIdByMatchday.get(m.matchday) !== m.id
                        }
                        scoring={{
                          matchExactScoreBonus,
                          matchCorrectResultNoScore,
                          scorerTierPoints: scorerTierPointsObj,
                          playerTier: Object.fromEntries(
                            [...homePlayers, ...awayPlayers].map((p) => [p.id, playerTierById.get(p.id) ?? FALLBACK_SCORER_TIER])
                          ),
                          assistTierPoints: assistTierPointsObj,
                          playerAssistTier: Object.fromEntries(
                            [...homePlayers, ...awayPlayers].map((p) => [p.id, playerAssistTierById.get(p.id) ?? FALLBACK_ASSIST_TIER])
                          ),
                        }}
                        resultOdds={{
                          homeTeamId: m.home_team_id,
                          awayTeamId: m.away_team_id,
                          favoriteTeamId: m.favorite_team_id,
                          tier: m.odds_tier as OddsTier | null,
                          multiplierByTier: multiplierByTierObj,
                        }}
                        initial={{
                          predictedHomeScore: existing?.predicted_home_score ?? null,
                          predictedAwayScore: existing?.predicted_away_score ?? null,
                          predictedScorerPlayerId: existing?.predicted_scorer_player_id ?? null,
                          predictedAssistPlayerId: existing?.predicted_assist_player_id ?? null,
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ))}
        {matchdayGroups.size === 0 && <p className="text-mute">Aucun match à venir.</p>}
      </section>
    </main>
  );
}

function ScoreRow({
  home,
  away,
  homeScore,
  awayScore,
  goalBell,
}: {
  home: { name: string; logoUrl: string | null };
  away: { name: string; logoUrl: string | null };
  homeScore: number | null;
  awayScore: number | null;
  /** Uniquement pour un match en direct (voir la section "En direct" ci-dessus) : aucun sens de
   * proposer de s'abonner aux buts d'un match déjà terminé ("Derniers résultats"). */
  goalBell?: { matchId: number; initialSubscribed: boolean };
}) {
  return (
    <li className="flex items-center gap-3 p-3.5">
      <div className="flex min-w-0 flex-1 items-center justify-end gap-2.5 text-right">
        <span className="truncate text-sm font-semibold">{home.name}</span>
        {home.logoUrl && <Image src={home.logoUrl} alt="" width={28} height={28} className="h-7 w-7 shrink-0 object-contain" />}
      </div>
      <span className="shrink-0 rounded-full bg-surface-raised px-3 py-1.5 text-sm font-extrabold tabular-nums">
        {homeScore ?? "–"} : {awayScore ?? "–"}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {away.logoUrl && <Image src={away.logoUrl} alt="" width={28} height={28} className="h-7 w-7 shrink-0 object-contain" />}
        <span className="truncate text-sm font-semibold">{away.name}</span>
      </div>
      {goalBell && <GoalBell matchId={goalBell.matchId} initialSubscribed={goalBell.initialSubscribed} />}
    </li>
  );
}
