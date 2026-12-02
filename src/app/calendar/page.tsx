import { createClient } from "@/lib/supabase/server";
import { formatParisDateTime } from "@/lib/format-date";
import { LEAGUE_FLAG, LEAGUE_COLOR } from "@/lib/country-flags";
import { KNOCKOUT_STAGE_LABEL } from "@/lib/knockout-stage-label";
import { FALLBACK_SCORER_TIER, FALLBACK_ASSIST_TIER, type OddsTier } from "@/lib/scoring/points";
import { computeTeamForm } from "@/lib/scoring/team-form";
import { getMostRecentFinishedMatchIdByTeam, resolveRecentRedCardedPlayerIds } from "@/lib/recent-red-cards";
import { MatchPredictionCard } from "@/app/leagues/[code]/calendar/MatchPredictionCard";
import { BackLink } from "@/app/BackLink";
import { CalendarTabs } from "./CalendarTabs";
import type { Position } from "@/types/database";

export default async function CalendarPage() {
  const supabase = await createClient();
  // getSession() : le proxy a déjà validé la session pour cette requête (voir layout.tsx), pas
  // besoin de repayer un aller-retour réseau à Supabase Auth ici.
  //
  // seasons/teams ne filtrent plus par leagueIds côté requête (ce qui forçait à attendre le
  // résultat de la requête leagues avant de les lancer) : ce sont de petites tables (une poignée de
  // lignes par championnat, rien à voir avec les milliers de lignes de matches plus bas), donc les
  // charger en entier puis filtrer ici en mémoire coûte moins qu'un étage de requêtes séquentiel de
  // plus — chaque aller-retour réseau supplémentaire coûte cher ici (Supabase hors de la région du
  // serveur Vercel, chaque requête paye un aller-retour d'environ 300ms).
  const [
    {
      data: { session },
    },
    { data: leagues },
    { data: allSeasons },
    { data: allTeams },
  ] = await Promise.all([
    supabase.auth.getSession(),
    supabase.from("leagues").select("id, name, country, football_data_code, logo_url").eq("active", true).order("name"),
    supabase.from("seasons").select("id, league_id, year").order("year", { ascending: false }),
    supabase.from("teams").select("id, league_id, name, logo_url"),
  ]);
  const user = session?.user ?? null;

  const leagueIds = new Set((leagues ?? []).map((l) => l.id));
  const leagueById = new Map((leagues ?? []).map((l) => [l.id, l]));
  const seasonsData = (allSeasons ?? []).filter((s) => leagueIds.has(s.league_id));
  const teamsData = (allTeams ?? []).filter((t) => leagueIds.has(t.league_id));

  // Dernière saison par championnat.
  const currentSeasonByLeague = new Map<number, { id: number; year: number }>();
  for (const s of seasonsData) {
    if (!currentSeasonByLeague.has(s.league_id)) currentSeasonByLeague.set(s.league_id, { id: s.id, year: s.year });
  }
  const seasonIds = [...currentSeasonByLeague.values()].map((s) => s.id);
  const leagueIdBySeasonId = new Map([...currentSeasonByLeague.entries()].map(([leagueId, s]) => [s.id, leagueId]));

  const teamById = new Map(teamsData.map((t) => [t.id, t]));
  const teamIds = teamsData.map((t) => t.id);

  // Une seule "prochaine journée" par championnat, pas toute la saison restante : la page
  // s'appelle "Prochaine journée", et charger ~1600 matchs d'un coup la rendait lente pour
  // ne finalement afficher que les tout premiers (silencieusement tronqués par Supabase en plus).
  //
  // Un seul aller-retour par saison (au lieu de deux enchaînés : d'abord découvrir le numéro de
  // la prochaine journée, puis aller chercher ses matchs) — chaque étage supplémentaire de requêtes
  // dépendantes coûte une latence réseau entière à la page entière. Une trentaine de lignes triées
  // par (journée, coup d'envoi) suffit largement à couvrir une journée complète de n'importe quel
  // championnat, donc le filtrage "seulement la plus proche" peut se faire ici, en mémoire.
  const matchesPerSeason = await Promise.all(
    seasonIds.map(async (seasonId) => {
      // Ligue des Nations : trêves internationales espacées de plusieurs semaines (contrairement
      // aux championnats de club, une journée par semaine) — n'ouvrir que la toute prochaine
      // journée laisserait l'onglet sans aucun match de cette compétition pendant des semaines
      // entre deux trêves. Les 4 premières journées à venir (les 2 trêves les plus proches, vu
      // qu'une trêve en comporte 2) restent donc ouvertes au pronostic en même temps.
      const leagueId = leagueIdBySeasonId.get(seasonId);
      const isNationsLeague = leagueId != null && leagueById.get(leagueId)?.football_data_code === "NL";
      const matchdayWindow = isNationsLeague ? 4 : 1;

      const matchColumns =
        "id, season_id, home_team_id, away_team_id, kickoff_at, status, favorite_team_id, odds_tier, matchday, stage, home_score, away_score, live_clock";
      // Deuxième requête, en parallèle (pas d'étage réseau en plus) : les matchs qui se jouent
      // bientôt quelle que soit leur journée. Un match AVANCÉ d'une journée lointaine (cas réel :
      // 2 matchs de la J23 de Liga joués début décembre, pendant la J15) n'est jamais dans les 30
      // premières lignes triées par journée ci-dessus — il disparaissait de l'onglet et personne
      // ne pouvait le pronostiquer.
      const soonHorizon = new Date(new Date().getTime() + 14 * 24 * 3600_000).toISOString();
      const [{ data }, { data: soonData }] = await Promise.all([
        supabase
          .from("matches")
          .select(matchColumns)
          .eq("season_id", seasonId)
          .in("status", ["scheduled", "live"])
          .order("matchday", { ascending: true, nullsFirst: false })
          .order("kickoff_at", { ascending: true })
          .limit(isNationsLeague ? 80 : 30),
        supabase
          .from("matches")
          .select(matchColumns)
          .eq("season_id", seasonId)
          .in("status", ["scheduled", "live"])
          .lte("kickoff_at", soonHorizon)
          .order("kickoff_at", { ascending: true })
          .limit(isNationsLeague ? 80 : 30),
      ]);
      const rows = data ?? [];
      // La plus PETITE journée qui n'est pas un reliquat, pas juste la plus petite tout court : un
      // match reporté (souvent un seul, déplacé à une autre date) laisse la journée en cours
      // "ouverte" avec un unique match encore scheduled/live pendant que tout le reste est déjà
      // finished — sans ça, cette journée quasi terminée "gagnait" contre la vraie prochaine
      // journée juste derrière (bug vu en prod : La Liga/Premier League semblaient absentes de
      // l'onglet "Prochaine journée", en fait réduites à ce seul match égaré).
      //
      // STRAGGLER_MAX_MATCHES et non "la journée la plus peuplée" (première version de ce fix,
      // corrigée avant déploiement) : prendre le maximum global aurait sauté une journée
      // légitimement presque complète (9 matchs sur 10, elle aussi amputée d'un seul report) au
      // profit d'une journée plus tardive mais complète (10/10) — préférer toujours la PREMIÈRE
      // journée non-reliquat (pas la plus peuplée) garde le tri chronologique intact. Un seuil fixe
      // plutôt qu'une proportion du max local : une journée de Coupe (ex. une finale à 1 match, des
      // demies à 2 matchs aller-retour) est un reliquat légitime, pas un report — le seuil doit
      // rester bas pour ne jamais l'exclure à tort.
      const STRAGGLER_MAX_MATCHES = 2;
      const countByMatchday = new Map<number, number>();
      for (const m of rows) if (m.matchday != null) countByMatchday.set(m.matchday, (countByMatchday.get(m.matchday) ?? 0) + 1);
      const sortedMatchdays = [...countByMatchday.entries()].sort(([a], [b]) => a - b);
      const nextMatchday =
        sortedMatchdays.find(([, count]) => count > STRAGGLER_MAX_MATCHES)?.[0] ?? sortedMatchdays[0]?.[0];
      // Le(s) reliquat(s) sautés ci-dessus (matchs reportés de la journée en cours, encore à
      // jouer) restent affichés — seulement relégués à leur vraie date au lieu de bloquer la
      // prochaine journée complète. Un match bien réel et à pronostiquer ne doit jamais disparaître
      // purement et simplement de l'onglet (vu en prod : le match du jour même avait disparu après
      // la première version de ce fix).
      const matchdaysToShow = new Set(
        sortedMatchdays
          .filter(([matchday]) => nextMatchday == null || matchday <= nextMatchday + (matchdayWindow - 1))
          .map(([matchday]) => matchday)
      );
      if (nextMatchday == null) return rows.slice(0, 20);
      const shown = rows.filter((m) => m.matchday != null && matchdaysToShow.has(m.matchday));
      // Matchs avancés : tout match qui se joue avant le dernier match de la fenêtre affichée est
      // ajouté, même si sa journée est plus lointaine — il est à pronostiquer maintenant.
      const windowEnd = shown.reduce((max, m) => (m.kickoff_at > max ? m.kickoff_at : max), "");
      const shownIds = new Set(shown.map((m) => m.id));
      const advanced = (soonData ?? []).filter((m) => !shownIds.has(m.id) && m.kickoff_at <= windowEnd);
      return [...shown, ...advanced];
    })
  );

  const upcoming = matchesPerSeason.flat().sort((a, b) => a.kickoff_at.localeCompare(b.kickoff_at));
  const upcomingMatchIds = upcoming.map((m) => m.id);

  // x2 déjà actif sur une journée affichée d'un championnat, y compris posé sur un match de cette
  // même journée qui vient de terminer (donc absent de `upcoming`, filtré scheduled/live plus haut
  // dans matchesPerSeason) : sans ce lot à part, le bouton x2 restait affiché à tort sur les autres
  // matchs de la journée une fois ce match-là verrouillé, jusqu'au refus côté serveur.
  //
  // Plusieurs journées possibles par saison (Set, pas un seul number) depuis que `upcoming` peut
  // contenir à la fois le reliquat de la journée en cours ET la prochaine journée complète (voir
  // plus haut) : un seul x2 par (championnat, journée) doit rester détecté correctement sur
  // CHACUNE des deux, pas seulement la première rencontrée chronologiquement.
  const matchdaysBySeasonId = new Map<number, Set<number>>();
  for (const m of upcoming) {
    if (m.matchday != null) {
      if (!matchdaysBySeasonId.has(m.season_id)) matchdaysBySeasonId.set(m.season_id, new Set());
      matchdaysBySeasonId.get(m.season_id)!.add(m.matchday);
    }
  }
  const matchdaySiblingsPerSeason = await Promise.all(
    [...matchdaysBySeasonId.entries()].flatMap(([seasonId, matchdays]) =>
      [...matchdays].map(async (matchday) => {
        const { data } = await supabase.from("matches").select("id").eq("season_id", seasonId).eq("matchday", matchday);
        return (data ?? []).map((m) => ({ matchId: m.id, seasonId, matchday }));
      })
    )
  );
  const matchdaySiblings = matchdaySiblingsPerSeason.flat();
  const matchdaySiblingBySiblingId = new Map(matchdaySiblings.map((s) => [s.matchId, s]));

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
    { data: finishedMatches },
  ] = await Promise.all([
    supabase
      .from("match_predictions")
      .select(
        "match_id, predicted_home_score, predicted_away_score, predicted_scorer_player_id, predicted_assist_player_id, is_doubled"
      )
      .eq("user_id", user!.id)
      .in("match_id", upcomingMatchIds.length > 0 ? upcomingMatchIds : [-1]),
    supabase
      .from("match_predictions")
      .select("match_id")
      .eq("user_id", user!.id)
      .eq("is_doubled", true)
      .in("match_id", matchdaySiblings.length > 0 ? matchdaySiblings.map((s) => s.matchId) : [-1]),
    supabase
      .from("players")
      .select("id, name, team_id, position")
      .in("team_id", teamIds.length > 0 ? teamIds : [-1])
      .is("left_at", null)
      .order("name"),
    supabase.from("app_settings").select("value").eq("key", "match_prediction_lock_hours_before_kickoff").single(),
    supabase.from("point_config").select("key, points").in("key", ["match_exact_score", "match_correct_result_no_score"]),
    supabase.from("match_scorer_tier_points").select("tier, points"),
    supabase.from("player_scoring_tier").select("player_id, tier").in("season_id", seasonIds.length > 0 ? seasonIds : [-1]),
    supabase.from("match_assist_tier_points").select("tier, points"),
    supabase.from("player_assist_tier").select("player_id, tier").in("season_id", seasonIds.length > 0 ? seasonIds : [-1]),
    supabase.from("match_result_tier_multipliers").select("tier, favorite_multiplier_pct, underdog_multiplier_pct, draw_multiplier_pct"),
    supabase
      .from("match_goal_subscriptions")
      .select("match_id")
      .eq("user_id", user!.id)
      .in("match_id", upcomingMatchIds.length > 0 ? upcomingMatchIds : [-1]),
    // Forme récente (3 derniers résultats) affichée sous le logo de chaque équipe : les matchs déjà
    // terminés de cette même saison suffisent, pas besoin de connaître les équipes à l'avance.
    // id inclus (en plus des scores) : sert aussi à retrouver le DERNIER match de chaque équipe
    // pour le signal "carton rouge récent" (voir recent-red-cards.ts).
    supabase
      .from("matches")
      .select("id, home_team_id, away_team_id, home_score, away_score, kickoff_at, penalty_winner_team_id")
      .in("season_id", seasonIds.length > 0 ? seasonIds : [-1])
      .eq("status", "finished"),
  ]);

  const predictionByMatchId = new Map((fullPredictions ?? []).map((p) => [p.match_id, p]));
  const goalSubscribedMatchIds = new Set((goalSubscriptions ?? []).map((s) => s.match_id));
  const finishedForForm = (finishedMatches ?? [])
    .filter((m) => m.home_score != null && m.away_score != null)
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
    (finishedMatches ?? []).map((m) => ({
      id: m.id,
      homeTeamId: m.home_team_id,
      awayTeamId: m.away_team_id,
      kickoffAt: m.kickoff_at,
    })),
    teamIds
  );
  const recentlyRedCardedPlayerIds = await resolveRecentRedCardedPlayerIds(
    supabase,
    [...new Set(lastMatchIdByTeam.values())],
    players ?? []
  );
  // x2 : un seul actif par (championnat, journée) — plusieurs championnats se mélangent sur cette
  // page, donc la clé doit inclure le championnat, pas seulement le numéro de journée. Construit à
  // partir de matchdaySiblings (toute la journée, tous statuts confondus), pas seulement `upcoming`
  // (scheduled/live) : un x2 posé sur un match de cette journée qui vient de terminer doit
  // continuer à apparaître ici, sinon le bouton reste affiché à tort sur les autres matchs.
  const doubledMatchIdByGroupKey = new Map<string, number>();
  for (const p of doubledPredictions ?? []) {
    const sibling = matchdaySiblingBySiblingId.get(p.match_id);
    const leagueId = sibling ? leagueIdBySeasonId.get(sibling.seasonId) : undefined;
    if (sibling && leagueId != null) {
      doubledMatchIdByGroupKey.set(`${leagueId}:${sibling.matchday}`, p.match_id);
    }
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

  const groups = new Map<string, typeof upcoming>();
  for (const m of upcoming) {
    const dateKey = formatParisDateTime(m.kickoff_at).split(" à")[0];
    if (!groups.has(dateKey)) groups.set(dateKey, []);
    groups.get(dateKey)!.push(m);
  }

  const teamLabel = (id: number) => {
    const t = teamById.get(id);
    return t ? { name: t.name, logoUrl: t.logo_url } : { name: "?", logoUrl: null };
  };

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-3xl font-bold">Pronostics</h1>
        <BackLink href="/" />
      </div>

      <CalendarTabs active="next" />

      <section>
        <p className="mb-4 text-sm text-mute">
          La prochaine journée de chaque championnat actif, triés par date et heure : de quoi pronostiquer toute la
          journée sans changer de page.
        </p>

        {[...groups.entries()].map(([date, dayMatches]) => (
          <div key={date} className="mb-4">
            <h3 className="mb-2 text-sm font-bold text-mute">{date}</h3>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {dayMatches.map((m) => {
                const home = teamLabel(m.home_team_id);
                const away = teamLabel(m.away_team_id);
                const homePlayers = playersByTeamId.get(m.home_team_id) ?? [];
                const awayPlayers = playersByTeamId.get(m.away_team_id) ?? [];
                const existing = predictionByMatchId.get(m.id);
                const lockAt = new Date(new Date(m.kickoff_at).getTime() - lockHours * 3600_000);
                const locked = lockAt <= new Date();
                const leagueId = leagueIdBySeasonId.get(m.season_id);
                const league = leagueId != null ? leagueById.get(leagueId) : undefined;

                return (
                  <MatchPredictionCard
                    key={m.id}
                    leagueCode={league?.football_data_code ?? ""}
                    leagueLabel={
                      league
                        ? `${LEAGUE_FLAG[league.football_data_code] ?? ""} ${league.name}${matchdaySuffix(m.matchday, m.stage)}`
                        : undefined
                    }
                    leagueColor={league ? LEAGUE_COLOR[league.football_data_code] : undefined}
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
                    doubledElsewhere={(() => {
                      if (m.matchday == null || leagueId == null) return false;
                      const key = `${leagueId}:${m.matchday}`;
                      return doubledMatchIdByGroupKey.has(key) && doubledMatchIdByGroupKey.get(key) !== m.id;
                    })()}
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
                    live={
                      m.status === "live"
                        ? { homeScore: m.home_score, awayScore: m.away_score, liveClock: m.live_clock }
                        : undefined
                    }
                  />
                );
              })}
            </div>
          </div>
        ))}
        {groups.size === 0 && <p className="text-mute">Aucun match à venir.</p>}
      </section>
    </main>
  );
}

function matchdaySuffix(matchday: number | null, stage: string | null): string {
  if (matchday == null) return "";
  const stageLabel = stage ? KNOCKOUT_STAGE_LABEL[stage] : undefined;
  return ` · ${stageLabel ?? `J${matchday}`}`;
}
