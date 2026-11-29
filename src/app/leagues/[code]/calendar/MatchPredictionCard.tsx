"use client";

import { useActionState, useOptimistic, useState, type CSSProperties } from "react";
import Image from "next/image";
import { saveMatchPrediction, type SaveMatchPredictionState } from "./[matchId]/actions";
import { GoalBell } from "./GoalBell";
import { buttonPrimary, input } from "@/lib/ui";
import { applyResultOdds, predictedWinnerTeamId, type OddsTier, type ResultTierMultiplier } from "@/lib/scoring/points";
import type { FormResult } from "@/lib/scoring/team-form";
import { formatParisDateTime } from "@/lib/format-date";
import { LEAGUE_BACKGROUND } from "@/lib/league-background";
import {
  getLeagueCardStyle,
  leagueCardTeamTextClass,
  leagueCardTeamPlaceholderClass,
  LeagueCardBackground,
} from "@/lib/league-card-theme";
import { groupPlayersByPosition } from "@/lib/group-players-by-position";
import type { Position } from "@/types/database";

interface PlayerOption {
  id: number;
  name: string;
  position: Position;
}

interface Props {
  leagueCode: string;
  matchId: number;
  kickoffAt: string;
  homeTeamName: string;
  awayTeamName: string;
  homeLogoUrl: string | null;
  awayLogoUrl: string | null;
  /** 3 derniers matchs terminés de chaque équipe (championnat + coupes confondus), du plus
   * ancien au plus récent — tableau plus court si l'équipe n'a pas encore 3 matchs joués cette
   * saison (début de saison). Recalculé à chaque affichage à partir des matchs déjà en base,
   * donc à jour dès qu'un match se termine (pas de valeur mise en cache à rafraîchir). */
  homeForm: FormResult[];
  awayForm: FormResult[];
  homePlayers: PlayerOption[];
  awayPlayers: PlayerOption[];
  /** Ids des joueurs expulsés lors du dernier match joué par leur équipe (voir
   * recent-red-cards.ts) — signalés dans le sélecteur buteur/passeur, pas exclus. */
  redCardedPlayerIds?: number[];
  scoring: {
    matchExactScoreBonus: number;
    matchCorrectResultNoScore: number;
    scorerTierPoints: Record<number, number>;
    playerTier: Record<number, number>;
    assistTierPoints: Record<number, number>;
    playerAssistTier: Record<number, number>;
  };
  resultOdds: {
    homeTeamId: number;
    awayTeamId: number;
    favoriteTeamId: number | null;
    tier: OddsTier | null;
    multiplierByTier: Record<number, ResultTierMultiplier>;
  };
  locked: boolean;
  /** Cloche "but" de ce match : muette par défaut, indépendante par joueur — voir live-tick, qui
   * ne notifie plus que les abonnés d'un match donné plutôt que tout le monde. */
  initialGoalSubscribed: boolean;
  /** x2 : un seul actif par (championnat, journée) — voir saveMatchPrediction pour la validation. */
  initialIsDoubled: boolean;
  /** true si le x2 de cette journée est déjà posé sur un AUTRE match — désactive le bouton ici
   * plutôt que de permettre d'en avoir deux actifs à la fois. */
  doubledElsewhere: boolean;
  initial: {
    predictedHomeScore: number | null;
    predictedAwayScore: number | null;
    predictedScorerPlayerId: number | null;
    predictedAssistPlayerId: number | null;
  };
  /** Affiché uniquement sur une vue qui mélange plusieurs championnats (ex: "prochaine journée"). */
  leagueLabel?: string;
  /** Idem : bordure de gauche colorée pour repérer le championnat d'un coup d'œil dans la grille. */
  leagueColor?: string;
  /** Présent uniquement si le match est actuellement en cours : score réel + minute, affichés à
   * la place du pronostic une fois le match verrouillé — voir /api/cron/live-tick. */
  live?: {
    homeScore: number | null;
    awayScore: number | null;
    liveClock: string | null;
  };
}

const initialState: SaveMatchPredictionState = { error: null, success: false };

export function MatchPredictionCard({
  leagueCode,
  matchId,
  kickoffAt,
  homeTeamName,
  awayTeamName,
  homeLogoUrl,
  awayLogoUrl,
  homeForm,
  awayForm,
  homePlayers,
  awayPlayers,
  redCardedPlayerIds,
  scoring,
  resultOdds,
  locked,
  initialGoalSubscribed,
  initialIsDoubled,
  doubledElsewhere,
  initial,
  leagueLabel,
  leagueColor,
  live,
}: Props) {
  const [state, formAction, isPending] = useActionState(saveMatchPrediction, initialState);
  // Affiché dès le tap plutôt qu'à la réponse du serveur (upsert + 3 revalidatePath, quelques
  // centaines de ms) : ça se sent instantané, et repasse tout seul à l'échec puisque optimisticSaved
  // suit state.success, qui lui ne bougera jamais si le serveur a refusé le pronostic.
  const [optimisticSaved, setOptimisticSaved] = useOptimistic(
    state.success,
    (_current: boolean, next: boolean) => next
  );
  // Lequel des deux boutons "Enregistrer" a été cliqué (voir plus bas) détermine is_doubled — lu
  // directement dans le FormData soumis, pas de case à cocher séparée à synchroniser.
  const [isDoubled, setIsDoubled] = useOptimistic(initialIsDoubled, (_current: boolean, next: boolean) => next);
  async function optimisticFormAction(formData: FormData) {
    setOptimisticSaved(true);
    setIsDoubled(formData.get("is_doubled") === "1");
    formAction(formData);
  }
  const [homeScore, setHomeScore] = useState(initial.predictedHomeScore != null ? String(initial.predictedHomeScore) : "");
  const [awayScore, setAwayScore] = useState(initial.predictedAwayScore != null ? String(initial.predictedAwayScore) : "");
  const [scorerId, setScorerId] = useState(
    initial.predictedScorerPlayerId != null ? String(initial.predictedScorerPlayerId) : ""
  );
  const [assistId, setAssistId] = useState(
    initial.predictedAssistPlayerId != null ? String(initial.predictedAssistPlayerId) : ""
  );
  // Les deux <select> buteur/passeur contiennent tout l'effectif des deux équipes (jusqu'à ~50
  // joueurs pour un match de sélections nationales) : sur une page qui affiche des dizaines de
  // matchs à la fois (ex: "Prochaine journée" pendant une trêve internationale, Ligue des Nations),
  // générer ces <option> pour CHAQUE carte dès le premier rendu alourdit l'hydratation de toute la
  // page pour un bénéfice quasi nul (l'utilisateur n'ouvre qu'une poignée de ces menus à la fois).
  // Chargées à la demande (au premier focus), sauf si un choix est déjà enregistré : la valeur
  // sélectionnée doit alors être présente dans les <option> dès l'affichage, pas seulement après
  // un focus que l'utilisateur ne déclenchera peut-être jamais.
  const [playerOptionsLoaded, setPlayerOptionsLoaded] = useState(
    initial.predictedScorerPlayerId != null || initial.predictedAssistPlayerId != null
  );
  // 0-0 : aucun but marqué, donc aucun buteur/passeur possible (revalidé aussi côté serveur, voir
  // saveMatchPrediction) — sélecteurs désactivés plutôt que de laisser un choix qui sera refusé.
  const isZeroZero = homeScore === "0" && awayScore === "0";
  function handleHomeScoreChange(value: string) {
    setHomeScore(value);
    if (value === "0" && awayScore === "0") {
      setScorerId("");
      setAssistId("");
    }
  }
  function handleAwayScoreChange(value: string) {
    setAwayScore(value);
    if (value === "0" && homeScore === "0") {
      setScorerId("");
      setAssistId("");
    }
  }

  // Carte verrouillée : les points en jeu se calculent sur le prono ENREGISTRÉ (props `initial`),
  // jamais sur l'état du formulaire — useState ne relit pas `initial` quand un router.refresh
  // apporte un prono apparu après le premier rendu (vu en prod : prono posé pendant que la page
  // était ouverte → noms à jour via `initial`, mais "+0" buteur/passeur et "Bon résultat" calculé
  // sur un 0-0 depuis l'état resté vide).
  const viewHomeScore = locked ? (initial.predictedHomeScore != null ? String(initial.predictedHomeScore) : "") : homeScore;
  const viewAwayScore = locked ? (initial.predictedAwayScore != null ? String(initial.predictedAwayScore) : "") : awayScore;
  const viewScorerId = locked ? (initial.predictedScorerPlayerId != null ? String(initial.predictedScorerPlayerId) : "") : scorerId;
  const viewAssistId = locked ? (initial.predictedAssistPlayerId != null ? String(initial.predictedAssistPlayerId) : "") : assistId;

  const scorer = viewScorerId ? [...homePlayers, ...awayPlayers].find((p) => p.id === Number(viewScorerId)) : undefined;
  const scorerPoints = scorer ? (scoring.scorerTierPoints[scoring.playerTier[scorer.id]] ?? 0) : 0;
  const assister = viewAssistId ? [...homePlayers, ...awayPlayers].find((p) => p.id === Number(viewAssistId)) : undefined;
  const assistPoints = assister ? (scoring.assistTierPoints[scoring.playerAssistTier[assister.id]] ?? 0) : 0;
  const playerGroups = groupPlayersByPosition(
    homePlayers,
    homeTeamName,
    awayPlayers,
    awayTeamName,
    new Set(redCardedPlayerIds)
  );
  const multiplierByTier = new Map(
    Object.entries(resultOdds.multiplierByTier).map(([tier, mult]) => [Number(tier) as OddsTier, mult])
  );
  // Number("") vaut 0 en JS, exactement comme côté serveur (saveMatchPrediction fait
  // Number(formData.get(...)) sans filet) : un champ encore vide compte donc déjà comme "0" ici,
  // pour que l'aperçu affiché corresponde à ce qui serait RÉELLEMENT enregistré en l'état — sans
  // ça, un champ non touché (juste le placeholder "0", visuellement identique à un vrai 0 tapé)
  // faisait passer le calcul en "résultat inconnu" côté aperçu (nul, don la cote applique le
  // multiplicateur du nul, souvent bien plus généreux) alors que la sauvegarde validait un vrai
  // résultat décisif (ex. "3-0") avec un tout autre multiplicateur — l'aperçu affichait alors des
  // points bien plus élevés que ceux réellement en jeu (vu en prod : Barcelone favori écrasant
  // contre Santander, +122/+142 affichés au lieu de +3/+23 pour une victoire du favori).
  const winnerTeamId = predictedWinnerTeamId(Number(viewHomeScore), Number(viewAwayScore), resultOdds.homeTeamId, resultOdds.awayTeamId);
  const correctResultPoints = applyResultOdds(
    scoring.matchCorrectResultNoScore,
    winnerTeamId,
    resultOdds.favoriteTeamId,
    resultOdds.tier,
    multiplierByTier
  );
  // Score exact = bon résultat (scalé par la cote ci-dessus) + bonus de précision fixe, jamais
  // scalé — voir computeExactScoreBonus côté scoring engine, même logique reproduite ici. Les deux
  // lignes s'affichent toujours ensemble, y compris pour un pronostic de nul : l'écart entre les
  // deux (bon résultat vs score exact précis) reste une information à part entière.
  const exactScorePoints = correctResultPoints + scoring.matchExactScoreBonus;
  const pointsMultiplier = isDoubled ? 2 : 1;

  // Habillage à part par championnat (image de fond fournie par l'utilisateur) plutôt qu'une
  // carte identique pour tous : demandé explicitement pour que chaque championnat se distingue
  // d'un coup d'œil, sur toutes les cartes de match de l'appli (voir league-card-theme.tsx).
  const background = LEAGUE_BACKGROUND[leagueCode];
  const { theme, cardClassName, cardStyle, textFaint, textStrong } = getLeagueCardStyle(leagueCode, leagueColor);

  // Bouton assorti à l'image plutôt que le violet par défaut de l'appli, quand la compétition en
  // définit un — via des custom properties CSS (pas une couleur inline directe) pour que
  // hover:bg-[var(--btn-bg-hover)] reste réellement actif au survol (une inline style sur
  // background-color ne peut pas être re-surchargée par une règle :hover du stylesheet).
  const buttonClassName = background?.button
    ? buttonPrimary.replace("bg-accent", "bg-[var(--btn-bg)]").replace("hover:bg-accent-hover", "hover:bg-[var(--btn-bg-hover)]")
    : buttonPrimary;
  const buttonStyle = background?.button
    ? ({ "--btn-bg": background.button, "--btn-bg-hover": background.buttonHover ?? background.button } as CSSProperties)
    : undefined;

  if (locked) {
    const lockedScorer = [...homePlayers, ...awayPlayers].find((p) => p.id === initial.predictedScorerPlayerId);
    const lockedAssist = [...homePlayers, ...awayPlayers].find((p) => p.id === initial.predictedAssistPlayerId);
    return (
      <div
        className={`${cardClassName}${initialIsDoubled ? " ring-4 ring-reward" : ""}`}
        style={cardStyle}
      >
        {background && <LeagueCardBackground image={background.image} light={theme === "light"} />}
        <p className={`relative mb-2 flex items-center justify-between text-xs font-bold ${textFaint}`}>
          <span>{formatParisDateTime(kickoffAt)}</span>
          <span className="flex items-center gap-2">
            {live ? (
              <span className="flex items-center gap-1 text-bad">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-bad opacity-75" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-bad" />
                </span>
                {live.liveClock ?? "En direct"}
              </span>
            ) : (
              leagueLabel && <span>{leagueLabel}</span>
            )}
            <GoalBell matchId={matchId} initialSubscribed={initialGoalSubscribed} />
          </span>
        </p>
        <div className="relative flex items-center justify-center gap-3">
          <TeamBadge name={homeTeamName} logoUrl={homeLogoUrl} theme={theme} form={homeForm} />
          <span className={`text-lg font-bold ${textStrong}`}>
            {live ? (live.homeScore ?? 0) : (initial.predictedHomeScore ?? "–")}
            {" – "}
            {live ? (live.awayScore ?? 0) : (initial.predictedAwayScore ?? "–")}
          </span>
          <TeamBadge name={awayTeamName} logoUrl={awayLogoUrl} theme={theme} form={awayForm} />
        </div>
        <p className={`relative mt-2 text-center text-xs ${textFaint}`}>
          {live && <span>Ton prono : {initial.predictedHomeScore ?? "–"}-{initial.predictedAwayScore ?? "–"} · </span>}
          {lockedScorer ? `Buteur : ${lockedScorer.name}` : initial.predictedHomeScore == null ? "Non pronostiqué" : "Sans buteur"}
          {lockedAssist && ` · Passeur : ${lockedAssist.name}`}
          {!live && " · Verrouillé"}
        </p>
        {/* Même enjeu de points qu'une carte pas encore verrouillée (voir plus bas) : un
            pronostic verrouillé n'a plus de formulaire, mais les points en jeu restent tout aussi
            pertinents jusqu'à ce que le match soit noté — masqué seulement s'il n'y a aucun
            pronostic du tout (rien à mettre en jeu). */}
        {initial.predictedHomeScore != null && (
          <div className={`relative mt-2 space-y-0.5 text-center text-xs ${textFaint}`}>
            <p>
              Bon résultat <strong className={textStrong}>+{correctResultPoints * pointsMultiplier}</strong>
              {" · "}
              Score exact <strong className={textStrong}>+{exactScorePoints * pointsMultiplier}</strong>
            </p>
            {(lockedScorer || lockedAssist) && (
              <p>
                {lockedScorer && (
                  <>
                    ⚽ {lockedScorer.name} <strong className={textStrong}>+{scorerPoints * pointsMultiplier}</strong>
                  </>
                )}
                {lockedScorer && lockedAssist && "   "}
                {lockedAssist && (
                  <>
                    🎯 {lockedAssist.name} <strong className={textStrong}>+{assistPoints * pointsMultiplier}</strong>
                  </>
                )}
              </p>
            )}
            {initialIsDoubled && <p className="font-bold text-reward">x2 🔥 — tout est doublé</p>}
          </div>
        )}
      </div>
    );
  }

  return (
    <form
      action={optimisticFormAction}
      className={`${cardClassName}${isDoubled ? " ring-4 ring-reward" : ""}`}
      style={cardStyle}
    >
      {background && <LeagueCardBackground image={background.image} light={theme === "light"} />}
      <input type="hidden" name="match_id" value={matchId} />
      <input type="hidden" name="league_code" value={leagueCode} />
      <p className={`relative mb-2 flex items-center justify-between text-xs font-bold ${textFaint}`}>
        <span>{formatParisDateTime(kickoffAt)}</span>
        <span className="flex items-center gap-2">
          {leagueLabel && <span>{leagueLabel}</span>}
          <GoalBell matchId={matchId} initialSubscribed={initialGoalSubscribed} />
        </span>
      </p>

      <div className="relative flex items-center justify-center gap-2">
        <TeamBadge name={homeTeamName} logoUrl={homeLogoUrl} theme={theme} form={homeForm} />
        <input
          type="number"
          name="predicted_home_score"
          min={0}
          placeholder="0"
          value={homeScore}
          onChange={(e) => handleHomeScoreChange(e.target.value)}
          className={`w-12 text-center font-bold ${input}`}
        />
        <span className={textFaint}>–</span>
        <input
          type="number"
          name="predicted_away_score"
          min={0}
          placeholder="0"
          value={awayScore}
          onChange={(e) => handleAwayScoreChange(e.target.value)}
          className={`w-12 text-center font-bold ${input}`}
        />
        <TeamBadge name={awayTeamName} logoUrl={awayLogoUrl} theme={theme} form={awayForm} />
      </div>

      <select
        name="predicted_scorer_player_id"
        value={scorerId}
        onChange={(e) => setScorerId(e.target.value)}
        onFocus={() => setPlayerOptionsLoaded(true)}
        disabled={isZeroZero}
        className={`relative mt-3 text-sm ${input} ${isZeroZero ? "opacity-50" : ""}`}
      >
        <option value="">Buteur (optionnel)</option>
        {playerOptionsLoaded &&
          playerGroups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </optgroup>
          ))}
      </select>

      <select
        name="predicted_assist_player_id"
        value={assistId}
        onChange={(e) => setAssistId(e.target.value)}
        onFocus={() => setPlayerOptionsLoaded(true)}
        disabled={isZeroZero}
        className={`relative mt-2 text-sm ${input} ${isZeroZero ? "opacity-50" : ""}`}
      >
        <option value="">Passeur décisif (optionnel)</option>
        {playerOptionsLoaded &&
          playerGroups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </optgroup>
          ))}
      </select>
      {isZeroZero && (
        <p className={`relative mt-1 text-center text-xs ${textFaint}`}>0-0 : pas de buteur ni de passeur possible.</p>
      )}

      {/* Une ligne par nature de points plutôt qu'une seule phrase à rallonge : buteur/passeur
          distingués par emoji (jamais juste deux noms à la suite, ambigu si même joueur choisi
          pour les deux) — se lit d'un coup d'œil même avec tout rempli. */}
      <div className={`relative mt-2 space-y-0.5 text-center text-xs ${textFaint}`}>
        <p>
          Bon résultat <strong className={textStrong}>+{correctResultPoints * pointsMultiplier}</strong>
          {" · "}
          Score exact <strong className={textStrong}>+{exactScorePoints * pointsMultiplier}</strong>
        </p>
        {(scorer || assister) && (
          <p>
            {scorer && (
              <>
                ⚽ {scorer.name} <strong className={textStrong}>+{scorerPoints * pointsMultiplier}</strong>
              </>
            )}
            {scorer && assister && "   "}
            {assister && (
              <>
                🎯 {assister.name} <strong className={textStrong}>+{assistPoints * pointsMultiplier}</strong>
              </>
            )}
          </p>
        )}
        {isDoubled && <p className="font-bold text-reward">x2 🔥 — tout est doublé</p>}
      </div>

      {!doubledElsewhere && !isDoubled ? (
        <div className="relative mt-2 flex gap-2">
          <button
            type="submit"
            name="is_doubled"
            value="0"
            disabled={isPending}
            style={buttonStyle}
            className={`flex-1 text-sm ${buttonClassName}`}
          >
            {optimisticSaved ? "Enregistré ✓" : "Enregistrer"}
          </button>
          <button
            type="submit"
            name="is_doubled"
            value="1"
            disabled={isPending}
            title="Doubler les points de ce match (une fois par journée et par championnat)"
            className={`flex-1 text-sm ${buttonPrimary.replace("bg-accent", "bg-reward").replace("hover:bg-accent-hover", "hover:brightness-110")}`}
          >
            Enregistrer x2
          </button>
        </div>
      ) : (
        <button
          type="submit"
          name="is_doubled"
          value={isDoubled ? "1" : "0"}
          disabled={isPending}
          style={buttonStyle}
          className={`relative mt-2 w-full text-sm ${buttonClassName}`}
        >
          {optimisticSaved ? "Enregistré ✓" : "Enregistrer"}
        </button>
      )}
      {state.error && <p className="relative mt-1 text-center text-xs text-bad">{state.error}</p>}
      {state.notice && <p className="relative mt-1 text-center text-xs font-bold text-reward">{state.notice}</p>}
    </form>
  );
}

function TeamBadge({
  name,
  logoUrl,
  theme,
  form,
}: {
  name: string;
  logoUrl: string | null;
  theme: "none" | "dark" | "light";
  form: FormResult[];
}) {
  return (
    <span className="flex w-20 flex-col items-center gap-1 text-center">
      {logoUrl ? (
        <Image src={logoUrl} alt="" width={40} height={40} className="h-10 w-10 shrink-0 object-contain" />
      ) : (
        <span className={`block h-10 w-10 shrink-0 rounded-full ${leagueCardTeamPlaceholderClass(theme)}`} />
      )}
      <span className={`text-[11px] font-bold leading-tight ${leagueCardTeamTextClass(theme)}`}>{name}</span>
      <FormDots form={form} />
    </span>
  );
}

const FORM_LABEL: Record<FormResult, string> = { W: "V", D: "N", L: "D" };
const FORM_BG: Record<FormResult, string> = { W: "bg-good", D: "bg-mute", L: "bg-bad" };
const FORM_TITLE: Record<FormResult, string> = { W: "Victoire", D: "Match nul", L: "Défaite" };

/** 3 derniers résultats d'une équipe (V/N/D), du plus ancien au plus récent — pastilles pleines
 * plutôt que du texte coloré seul : reste lisible quel que soit le fond de carte (image de
 * championnat sombre ou claire, voir getLeagueCardStyle), et la lettre porte l'info en plus de la
 * couleur (accessibilité — jamais la couleur seule). Rien à afficher tant qu'aucun match n'a
 * encore été joué cette saison (tableau vide, ex: tout début de saison). */
function FormDots({ form }: { form: FormResult[] }) {
  if (form.length === 0) return null;
  return (
    <span className="flex items-center gap-0.5">
      {form.map((result, i) => (
        <span
          key={i}
          title={FORM_TITLE[result]}
          className={`flex h-3.5 w-3.5 items-center justify-center rounded-full text-[8px] font-bold text-white ${FORM_BG[result]}`}
        >
          {FORM_LABEL[result]}
        </span>
      ))}
    </span>
  );
}
