import { NextRequest, NextResponse } from "next/server";
import { requireCronSecret } from "@/lib/cron/auth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { footballData, normalizePosition, type FdSquadPlayer } from "@/lib/football-data/client";
import { normalizeName } from "@/lib/sync/name-match";
import { supplementSquadsFromEspn } from "@/lib/sync/espn-squad";
import { ESPN_LEAGUE_SLUG } from "@/lib/espn/client";

// Sans ce plafond explicite, une invocation s'est fait couper (constaté en préparant l'arrivée de
// la Ligue des Champions) avant la fin des ~13 appels espacés de FOOTBALL_DATA_RATE_LIMIT_DELAY_MS
// nécessaires pour 6 compétitions — la limite par défaut de la plateforme était donc plus basse que
// prévu pour cette route. 300s laisse de la marge même si d'autres compétitions s'ajoutent.
export const maxDuration = 300;

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Plan gratuit football-data.org : 10 requêtes/minute. Ce cron fait jusqu'à 3 appels par
// championnat (compétition, équipes+effectifs, classement saison précédente) — avec 700ms entre
// deux appels, 6 championnats (5 domestiques + Ligue des Champions) tenaient sous ~13s, largement
// au-dessus de 10 req/min et provoquant des 429 en fin de boucle (constaté à l'ajout de la 6e
// compétition, jamais atteint avant avec seulement 5). ~6.5s entre deux appels reste sous la
// limite avec marge, quel que soit le nombre de compétitions suivies.
const FOOTBALL_DATA_RATE_LIMIT_DELAY_MS = 6_500;

/**
 * Force historique (points/match de la saison précédente) de chaque équipe, utilisée pour
 * désigner un favori dès le premier match de la saison en cours (voir lib/scoring/match-odds).
 * Ne réinterroge l'API que si au moins une équipe n'a pas encore de prior enregistré : le
 * classement d'une saison terminée ne change plus, inutile de le refetch à chaque sync hebdo.
 */
async function updatePriorSeasonStrength(
  supabase: ServiceClient,
  code: string,
  currentYear: number,
  teamIdByFdId: Map<number, number>
) {
  const teamIds = [...teamIdByFdId.values()];
  const { data: existing } = await supabase.from("teams").select("id, prior_ppg").in("id", teamIds);
  const alreadyHasPrior = new Set((existing ?? []).filter((t) => t.prior_ppg !== null).map((t) => t.id));
  if (teamIds.every((id) => alreadyHasPrior.has(id))) return;

  let table: Array<{ team: { id: number }; playedGames: number; points: number }>;
  try {
    const standings = await footballData.getStandings(code, currentYear - 1);
    table = standings.standings.find((s) => s.type === "TOTAL")?.table ?? [];
  } catch {
    // Saison précédente indisponible (compétition tout juste suivie, etc.) : pas de prior pour l'instant.
    return;
  }
  if (table.length === 0) return;

  const priorPpgByFdTeamId = new Map(table.map((row) => [row.team.id, row.points / row.playedGames]));
  const knownPpgValues = [...priorPpgByFdTeamId.values()];
  // Équipe promue sans historique dans cette division : on la suppose aussi faible que la
  // lanterne rouge de la saison passée, faute de mieux.
  const promotedDefaultPpg = knownPpgValues.length > 0 ? Math.min(...knownPpgValues) : null;

  const updates = [...teamIdByFdId.entries()]
    .map(([fdTeamId, teamId]) => ({ id: teamId, prior_ppg: priorPpgByFdTeamId.get(fdTeamId) ?? promotedDefaultPpg }))
    .filter((u) => u.prior_ppg !== null);

  for (const u of updates) {
    await supabase.from("teams").update({ prior_ppg: u.prior_ppg }).eq("id", u.id);
  }
}

function computeSeasonStatus(startDate: string, endDate: string): "upcoming" | "in_progress" | "finished" {
  const now = Date.now();
  const start = new Date(startDate).getTime();
  const end = new Date(endDate).getTime();
  if (now < start) return "upcoming";
  if (now > end) return "finished";
  return "in_progress";
}

// Un lot de 2 tient large sous le plafond de durée de la plateforme même dans le pire cas (3
// appels/compétition à FOOTBALL_DATA_RATE_LIMIT_DELAY_MS d'écart). Avec le cron quotidien
// (vercel.json), 6 compétitions tournent complètement tous les 3 jours — largement suffisant pour
// des effectifs qui ne bougent qu'au mercato.
const BATCH_SIZE = 2;

/**
 * Sync : équipes + effectifs + saison en cours. Ne traite qu'un petit lot de compétitions par
 * invocation (les moins récemment resynchronisées d'abord), jamais toutes à la fois — voir
 * BATCH_SIZE. Source unique : football-data.org (pas de restriction de saison, 2-3 appels/compétition).
 */
export async function GET(request: NextRequest) {
  const unauthorized = requireCronSecret(request);
  if (unauthorized) return unauthorized;

  const supabase = createServiceRoleClient();
  // .eq("active", true) : un championnat désactivé (Bundesliga, Primeira Liga — pas suivi cette
  // saison) gardait ses effectifs synchronisés à chaque passage comme n'importe quel autre,
  // consommant pour rien le quota football-data.org (déjà serré, voir FOOTBALL_DATA_RATE_LIMIT_DELAY_MS)
  // sur des données que personne n'utilise. live-tick excluait déjà ces championnats de son suivi
  // minute par minute ; celui-ci (et sync-fixtures, même correctif) ne le faisait pas.
  const { data: leagues, error: leaguesError } = await supabase
    .from("leagues")
    .select("id, football_data_code")
    .eq("active", true)
    .order("roster_synced_at", { ascending: true, nullsFirst: true })
    .limit(BATCH_SIZE);

  if (leaguesError || !leagues) {
    return NextResponse.json({ error: leaguesError?.message ?? "leagues introuvables" }, { status: 500 });
  }

  const summary: Array<{
    league: string;
    teams: number;
    players: number;
    espnSupplement?: { added: number; reactivated: number; skippedLookalikes: number };
    error?: string;
  }> = [];

  for (const league of leagues) {
    try {
      const competition = await footballData.getCompetition(league.football_data_code);
      const { startDate, endDate } = competition.currentSeason;
      const year = new Date(startDate).getUTCFullYear();

      // Logo du championnat (affiché à côté de son nom un peu partout) : jamais fourni par les
      // autres endpoints football-data.org utilisés ici (équipes, matchs), seulement celui-ci.
      if (competition.emblem) {
        await supabase.from("leagues").update({ logo_url: competition.emblem }).eq("id", league.id);
      }

      const { data: existingSeason } = await supabase
        .from("seasons")
        .select("id, predictions_lock_at")
        .eq("league_id", league.id)
        .eq("year", year)
        .maybeSingle();

      if (existingSeason) {
        await supabase
          .from("seasons")
          .update({ start_date: startDate, end_date: endDate, status: computeSeasonStatus(startDate, endDate) })
          .eq("id", existingSeason.id);
      } else {
        await supabase.from("seasons").insert({
          league_id: league.id,
          year,
          start_date: startDate,
          end_date: endDate,
          predictions_lock_at: startDate,
          status: computeSeasonStatus(startDate, endDate),
        });
      }

      await sleep(FOOTBALL_DATA_RATE_LIMIT_DELAY_MS);

      const { teams } = await footballData.getCompetitionTeams(league.football_data_code);

      // onConflict sur (league_id, football_data_id) et non football_data_id seul : football-data.org
      // attribue le même id à un club dans toutes les compétitions où il joue (ex: le Real Madrid a
      // le même id en Liga et en Ligue des Champions) — un conflit sur football_data_id seul ferait
      // basculer le league_id d'un club déjà suivi ailleurs vers cette compétition-ci.
      const { data: upsertedTeams, error: teamsError } = await supabase
        .from("teams")
        .upsert(
          teams.map((t) => ({ league_id: league.id, name: t.name, football_data_id: t.id, logo_url: t.crest })),
          { onConflict: "league_id,football_data_id" }
        )
        .select("id, football_data_id");

      if (teamsError || !upsertedTeams) {
        throw new Error(teamsError?.message ?? "échec upsert teams");
      }

      const teamIdByFdId = new Map(upsertedTeams.map((t) => [t.football_data_id, t.id]));

      // Repli par club (voir footballData.getTeamSquad) pour toute équipe dont l'effectif est
      // revenu VIDE via l'appel groupé ci-dessus — constaté sur la Ligue des Champions le
      // 14/09/2026, effectif vide pour la totalité des 36 clubs (y compris Barcelone, Real Madrid,
      // vérifié en direct), apparemment une restriction propre à cette compétition sur notre offre.
      // Seules les équipes qui n'ont AUCUNE autre compétition suivie en commun sont concernées ici
      // (les autres — Barcelone, Real Madrid... — reçoivent déjà un effectif à jour via leur sync
      // domestique) : sans ce filtre, une seule invocation dépasserait largement le budget de temps
      // pour un gain nul sur ces clubs-là.
      const emptySquadTeams = teams.filter((t) => t.squad.length === 0 && teamIdByFdId.has(t.id));
      const coveredElsewhere = new Set<number>();
      if (emptySquadTeams.length > 0) {
        const { data: sameTeamOtherLeagues } = await supabase
          .from("teams")
          .select("football_data_id")
          .in("football_data_id", emptySquadTeams.map((t) => t.id))
          .neq("league_id", league.id);
        for (const row of sameTeamOtherLeagues ?? []) coveredElsewhere.add(row.football_data_id);
      }

      const squadByFdTeamId = new Map(teams.map((t) => [t.id, t.squad]));
      for (const t of emptySquadTeams) {
        if (coveredElsewhere.has(t.id)) continue;
        try {
          const detail = await footballData.getTeamSquad(t.id);
          squadByFdTeamId.set(t.id, detail.squad);
        } catch {
          // Repli lui-même en échec (club pas trouvé sous cet id, panne ponctuelle...) : l'effectif
          // déjà en base pour ce club reste tel quel plutôt que d'échouer toute la synchro.
        }
        await sleep(FOOTBALL_DATA_RATE_LIMIT_DELAY_MS);
      }

      // Clé scopée par équipe (pas seulement l'id joueur) : un joueur sans id football-data.org
      // (constaté sur les clubs ci-dessus avant le repli) ne doit jamais pouvoir écraser, via une
      // même clé "undefined", le joueur d'une TOUTE AUTRE équipe traitée dans la même boucle.
      const playerRowsById = new Map<string, FdSquadPlayer & { team_id: number }>();
      for (const t of teams) {
        const teamId = teamIdByFdId.get(t.id);
        if (!teamId) continue;
        const squad = squadByFdTeamId.get(t.id) ?? t.squad;
        // football-data.org liste parfois un joueur dans 2 effectifs lors d'un transfert en
        // cours de synchro : on ne garde que la dernière occurrence rencontrée.
        for (const p of squad) {
          playerRowsById.set(`${teamId}:${p.id ?? `name:${p.name}`}`, { ...p, team_id: teamId });
        }
      }

      const playerRows = [...playerRowsById.values()].map((p) => ({
        team_id: p.team_id,
        name: p.name,
        position: normalizePosition(p.position),
        football_data_id: p.id ?? null,
        // Repasse actif un joueur qui reviendrait dans l'effectif (retour de prêt...) après avoir
        // été marqué "parti" par un sync précédent.
        left_at: null,
        updated_at: new Date().toISOString(),
      }));

      // Deux upserts, deux cibles de conflit : un joueur SANS football_data_id (voir le repli
      // ci-dessus — arrive encore que le repli lui-même échoue) ne peut pas passer par
      // (team_id, football_data_id) — NULL n'est jamais égal à NULL pour une contrainte unique,
      // donc CHAQUE sync le réinsérerait en double au lieu de mettre à jour la ligne existante.
      // Repose sur l'index partiel (team_id, name) where football_data_id is null — voir migration
      // 0055 — posé après coup, une fois ce trou constaté en prod (503 joueurs concernés sur 17
      // clubs de Ligue des Champions, jamais dédupliqués ni marqués "partis").
      const rowsWithFdId = playerRows.filter((p) => p.football_data_id != null);
      const rowsWithoutFdId = playerRows.filter((p) => p.football_data_id == null);

      await adoptNameOnlyDuplicates(supabase, rowsWithFdId);

      const { error: playersError } = await supabase
        .from("players")
        .upsert(rowsWithFdId, { onConflict: "team_id,football_data_id" });
      if (playersError) throw new Error(playersError.message);

      if (rowsWithoutFdId.length > 0) {
        const { error: noFdIdError } = await supabase
          .from("players")
          .upsert(rowsWithoutFdId, { onConflict: "team_id,name" });
        if (noFdIdError) throw new Error(noFdIdError.message);
      }

      // Marque "parti" (sans supprimer : des buts/pronostics passés référencent peut-être ce
      // joueur) toute personne qui était dans cet effectif et ne s'y trouve plus dans la réponse
      // actuelle — le mercato ne se reflétait jamais côté départs avant ce correctif.
      //
      // Deux requêtes séparées, pas une seule "not in" sur football_data_id : côté fd_id connu,
      // classique ; côté fd_id null, NOT IN une liste ne matche JAMAIS une ligne dont
      // football_data_id est lui-même null (NULL se propage, la condition ne vaut jamais TRUE) —
      // ces lignes ne partaient donc jamais, quel que soit le mercato. Repli sur le NOM, borné par
      // équipe (jamais une liste globale : un nom valide dans un club ne doit rien protéger dans un
      // autre).
      const teamIds = [...new Set(playerRows.map((p) => p.team_id))];
      const syncedFdIds = rowsWithFdId.map((p) => p.football_data_id);

      // Garde-fou avant tout marquage "parti" : football-data.org peut renvoyer un effectif
      // TRONQUÉ (pas vide — le repli par club plus haut ne se déclenche alors pas — juste
      // incomplet) pour un club précis sans que rien ne le signale. Constaté en prod le 14/09/2026
      // sur Sabah FK (29 → 1 joueur) et SK Slavia Praha (28 → 6) : sans ce filet, une réponse
      // incomplète ponctuelle "partait" en masse des joueurs bien réels. Un effectif qui rétrécirait
      // de plus de moitié en un seul sync est plus probablement une réponse tronquée qu'un vrai
      // exode — dans ce cas on garde l'effectif existant tel quel pour ce club plutôt que de
      // marquer qui que ce soit parti, et on retente au prochain passage du cron.
      const countByTeamThisRun = new Map<number, number>();
      for (const p of playerRows) countByTeamThisRun.set(p.team_id, (countByTeamThisRun.get(p.team_id) ?? 0) + 1);
      const { data: currentActiveCounts } = await supabase
        .from("players")
        .select("team_id")
        .in("team_id", teamIds)
        .is("left_at", null);
      const currentCountByTeam = new Map<number, number>();
      for (const row of currentActiveCounts ?? []) {
        currentCountByTeam.set(row.team_id, (currentCountByTeam.get(row.team_id) ?? 0) + 1);
      }
      const safeTeamIds = teamIds.filter((teamId) => {
        const before = currentCountByTeam.get(teamId) ?? 0;
        const now = countByTeamThisRun.get(teamId) ?? 0;
        return before === 0 || now >= before / 2;
      });

      if (safeTeamIds.length > 0) {
        await supabase
          .from("players")
          .update({ left_at: new Date().toISOString() })
          .in("team_id", safeTeamIds)
          .is("left_at", null)
          .not("football_data_id", "is", null)
          .not("football_data_id", "in", `(${syncedFdIds.join(",") || "-1"})`);
      }

      const namesByTeamId = new Map<number, string[]>();
      for (const p of rowsWithoutFdId) {
        if (!namesByTeamId.has(p.team_id)) namesByTeamId.set(p.team_id, []);
        namesByTeamId.get(p.team_id)!.push(p.name);
      }
      for (const teamId of safeTeamIds) {
        const names = namesByTeamId.get(teamId) ?? [];
        const escapedNames = names.map((n) => `"${n.replace(/"/g, '""')}"`).join(",");
        await supabase
          .from("players")
          .update({ left_at: new Date().toISOString() })
          .eq("team_id", teamId)
          .is("left_at", null)
          .is("football_data_id", null)
          .not("name", "in", `(${escapedNames || '"-"'})`);
      }

      // Après le marquage "parti" ci-dessus (qui touche aussi les joueurs ajoutés depuis ESPN au
      // passage précédent) : voir supplementSquadsFromEspn. Un échec ESPN ne fait jamais échouer
      // la synchro football-data de la compétition.
      let espnSupplement: { added: number; reactivated: number; skippedLookalikes: number; movedAway: string[] } | undefined;
      const espnSlug = ESPN_LEAGUE_SLUG[league.football_data_code];
      if (espnSlug) {
        try {
          const r = await supplementSquadsFromEspn(supabase, league.id, espnSlug);
          espnSupplement = { added: r.added.length, reactivated: r.reactivated.length, skippedLookalikes: r.skippedLookalikes.length, movedAway: r.movedAway };
        } catch {
          // ESPN indisponible : effectifs football-data seuls jusqu'au prochain passage.
        }
      }

      await sleep(FOOTBALL_DATA_RATE_LIMIT_DELAY_MS);
      await updatePriorSeasonStrength(supabase, league.football_data_code, year, teamIdByFdId);

      summary.push({ league: league.football_data_code, teams: upsertedTeams.length, players: playerRows.length, espnSupplement });
      await sleep(FOOTBALL_DATA_RATE_LIMIT_DELAY_MS);
    } catch (err) {
      summary.push({
        league: league.football_data_code,
        teams: 0,
        players: 0,
        error: err instanceof Error ? err.message : String(err),
      });
      // Sans cette pause, un 429 sur une compétition enchaînait en rafale (sans délai) sur toutes
      // les suivantes de la boucle — chacune retombant en 429 à son tour avant que la fenêtre ait
      // eu la moindre chance de se libérer. La pause s'appliquait déjà sur le chemin de succès,
      // pas ici.
      await sleep(FOOTBALL_DATA_RATE_LIMIT_DELAY_MS);
    }

    // Y compris après un échec : sans ça, une compétition qui échoue systématiquement (clé
    // manquante côté source, etc.) resterait pour toujours en tête de la file "moins récemment
    // resynchronisée" et monopoliserait le lot à chaque run, empêchant les autres de tourner.
    await supabase.from("leagues").update({ roster_synced_at: new Date().toISOString() }).eq("id", league.id);
  }

  return NextResponse.json({ summary });
}

/**
 * Un club dont l'effectif a d'abord été importé sans id football-data.org (Wikipédia, quand
 * football-data renvoyait un effectif vide/tronqué) puis enfin fourni par football-data voyait
 * chaque joueur INSÉRÉ une deuxième fois (contrainte (team_id, football_data_id), la ligne
 * existante ayant un id null) — vu en prod le 17/10/2026 : 47 doublons actifs sur Sabah FK et SK
 * Slavia Praha, rendant buteurs/passeurs ambigus (jamais reliés à un joueur, donc jamais payés) et
 * pronostics éparpillés entre les deux lignes. Pire, le garde-fou anti-effectif-tronqué plus bas
 * compare au nombre de joueurs actifs, gonflé ×2 par les doublons, et bloquait donc lui-même leur
 * nettoyage. On adopte plutôt la ligne existante (même équipe, même nom normalisé, sans ambiguïté)
 * en lui posant l'id football-data : l'upsert qui suit la met alors à jour au lieu d'en créer une
 * autre, et tout ce qui la référence déjà (pronostics, buts, paliers) reste valide.
 */
async function adoptNameOnlyDuplicates(
  supabase: ReturnType<typeof createServiceRoleClient>,
  rowsWithFdId: Array<{ team_id: number; name: string; football_data_id: number | null }>
): Promise<void> {
  const teamIds = [...new Set(rowsWithFdId.map((p) => p.team_id))];
  if (teamIds.length === 0) return;
  const { data: existing } = await supabase
    .from("players")
    .select("id, team_id, name, football_data_id, left_at")
    .in("team_id", teamIds);
  const knownFdKeys = new Set((existing ?? []).filter((p) => p.football_data_id != null).map((p) => `${p.team_id}:${p.football_data_id}`));
  const nameOnlyByKey = new Map<string, number[]>();
  for (const p of existing ?? []) {
    // Lignes parties incluses dans knownFdKeys (contrainte unique), exclues de l'adoption.
    if (p.football_data_id != null || p.left_at != null) continue;
    const key = `${p.team_id}:${normalizeName(p.name)}`;
    nameOnlyByKey.set(key, [...(nameOnlyByKey.get(key) ?? []), p.id]);
  }
  for (const row of rowsWithFdId) {
    if (knownFdKeys.has(`${row.team_id}:${row.football_data_id}`)) continue;
    const ids = nameOnlyByKey.get(`${row.team_id}:${normalizeName(row.name)}`);
    if (!ids || ids.length !== 1) continue;
    await supabase.from("players").update({ football_data_id: row.football_data_id }).eq("id", ids[0]);
    nameOnlyByKey.delete(`${row.team_id}:${normalizeName(row.name)}`);
  }
}
