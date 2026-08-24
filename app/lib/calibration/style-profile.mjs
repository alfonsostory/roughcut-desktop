import { DEFAULT_CONFIG } from "../editing/engine.mjs";
import {
  alignTranscriptWords,
  deriveConfigFromPauseSamples,
  extractPauseSamples,
} from "./reference.mjs";

export const STYLE_PROFILE_VERSION = 1;

const round = (value, places = 3) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));

const token = (word) => word.toLowerCase().replace(/[^a-z0-9']/g, "");

const quantile = (values, percentile) => {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor((sorted.length - 1) * percentile)];
};

const HARD_FILLERS = new Set(["um", "uh", "uhm", "umm", "er", "erm", "ah", "hmm", "mhm", "mm", "huh", "eh"]);

const RETAKE_MATCH_TOKENS = 3;
const RETAKE_SEARCH_WINDOW = 60;

function microsecondsToSeconds(value) {
  return round(Number(value) / 1e6);
}

/**
 * Extract the kept source ranges from a CapCut draft_info.json. Segments come
 * from the primary video track (the video track whose segments reuse one video
 * material the most), ordered by their position on the edited timeline.
 */
export function keptRangesFromCapcutDraft(draft, { materialName } = {}) {
  const materials = new Map((draft?.materials?.videos ?? []).map((item) => [item.id, item]));
  const matchesSource = (material) => {
    if (!material || material.type !== "video") return false;
    if (!materialName) return true;
    const name = material.material_name || material.path || "";
    return name.toLowerCase().includes(materialName.toLowerCase());
  };

  let best;
  for (const track of draft?.tracks ?? []) {
    if (track.type !== "video") continue;
    const segments = (track.segments ?? []).filter((segment) =>
      matchesSource(materials.get(segment.material_id)));
    if (segments.length > (best?.length ?? 0)) best = segments;
  }
  if (!best || best.length === 0) {
    throw new Error("The CapCut draft has no video track segments that use the source recording.");
  }

  return best
    .map((segment) => {
      const speed = Number(segment.speed) > 0 ? Number(segment.speed) : 1;
      const sourceStart = microsecondsToSeconds(segment.source_timerange?.start ?? 0);
      const sourceDuration = microsecondsToSeconds(segment.source_timerange?.duration ?? 0);
      const targetStart = microsecondsToSeconds(segment.target_timerange?.start ?? 0);
      return {
        sourceStart,
        sourceEnd: round(sourceStart + sourceDuration),
        targetStart,
        targetEnd: round(targetStart + sourceDuration / speed),
        speed,
      };
    })
    .filter((range) => range.sourceEnd > range.sourceStart)
    .sort((left, right) => left.targetStart - right.targetStart);
}

/**
 * Synthesize the edited transcript implied by kept source ranges: every source
 * word whose midpoint falls inside a kept range appears on the edited timeline
 * at the range's target position.
 */
export function editedTranscriptFromKeptRanges(sourceTranscript, keptRanges) {
  const words = [];
  let duration = 0;
  for (const range of keptRanges) {
    duration = Math.max(duration, range.targetEnd);
    for (const word of sourceTranscript.words ?? []) {
      const midpoint = (word.start + word.end) / 2;
      if (midpoint < range.sourceStart || midpoint >= range.sourceEnd) continue;
      const speed = range.speed ?? 1;
      words.push({
        ...word,
        start: round(range.targetStart + Math.max(0, word.start - range.sourceStart) / speed),
        end: round(range.targetStart + Math.min(range.sourceEnd - range.sourceStart, word.end - range.sourceStart) / speed),
      });
    }
  }
  words.sort((left, right) => left.start - right.start);
  return { duration: round(duration), words };
}

function collectRemovedRuns(sourceWords, pairs) {
  const matched = new Set(pairs.map(([sourceIndex]) => sourceIndex));
  const runs = [];
  let start;
  for (let index = 0; index <= sourceWords.length; index += 1) {
    if (index < sourceWords.length && !matched.has(index)) {
      start ??= index;
    } else if (start !== undefined) {
      const end = index - 1;
      runs.push({
        sourceWordRange: [start, end],
        start: sourceWords[start].start,
        end: sourceWords[end].end,
        wordCount: end - start + 1,
        text: sourceWords.slice(start, end + 1).map((item) => item.word).join(" "),
      });
      start = undefined;
    }
  }
  return { runs, matched };
}

function keptTokensAfter(sourceWords, matched, fromIndex, limit) {
  const tokens = [];
  for (let index = fromIndex; index < sourceWords.length && tokens.length < limit; index += 1) {
    if (matched.has(index)) tokens.push({ index, token: token(sourceWords[index].word) });
  }
  return tokens;
}

/**
 * Classify one removed run against the material the editor kept around it.
 * filler       — hesitation sounds only
 * false_start  — the kept words right after the run restart the run's opening
 * retake       — the run's opening reappears at the head of kept speech nearby
 * tangent      — a long removed passage with no restart nearby
 * touchup      — small wording removals that fit none of the above
 */
export function classifyRemovedRun(run, sourceWords, matched) {
  const runTokens = sourceWords
    .slice(run.sourceWordRange[0], run.sourceWordRange[1] + 1)
    .map((word) => token(word.word))
    .filter(Boolean);
  if (runTokens.length === 0) return "touchup";
  if (runTokens.every((item) => HARD_FILLERS.has(item))) return "filler";

  const following = keptTokensAfter(sourceWords, matched, run.sourceWordRange[1] + 1, RETAKE_SEARCH_WINDOW);

  // Retaken speech usually diverges near its end — that is why it was redone —
  // so a restart is recognized from the first two tokens alone.
  const restartTokens = runTokens.slice(0, 2);
  if (restartTokens.length === 2 && following.length >= 2
    && restartTokens.every((item, offset) => following[offset].token === item)) {
    return run.wordCount <= 8 ? "false_start" : "retake";
  }

  const opening = runTokens.slice(0, RETAKE_MATCH_TOKENS);
  if (runTokens.length >= RETAKE_MATCH_TOKENS && following.length >= opening.length) {
    for (let index = 1; index + opening.length <= following.length; index += 1) {
      if (opening.every((item, offset) => following[index + offset].token === item)) return "retake";
    }
  }

  if (run.wordCount >= 8) return "tangent";
  return "touchup";
}

function retakeMatchDistance(run, sourceWords, matched) {
  const runTokens = sourceWords
    .slice(run.sourceWordRange[0], run.sourceWordRange[1] + 1)
    .map((word) => token(word.word))
    .filter(Boolean);
  const opening = runTokens.slice(0, RETAKE_MATCH_TOKENS);
  if (opening.length < 2) return undefined;
  const following = keptTokensAfter(sourceWords, matched, run.sourceWordRange[1] + 1, RETAKE_SEARCH_WINDOW);
  for (let index = 0; index + opening.length <= following.length; index += 1) {
    if (opening.every((item, offset) => following[index + offset].token === item)) {
      return following[index].index - run.sourceWordRange[0];
    }
  }
  return undefined;
}

/**
 * Distill one reference pair (source transcript + edited transcript) into the
 * compact evidence a style profile stores: pause samples, classified removed
 * runs, filler statistics, and pacing measurements. Profiles keep these
 * summaries — never full transcripts — so references can be re-merged later.
 */
export function summarizeReferenceEdit(sourceTranscript, editedTranscript, label = "") {
  const sourceWords = sourceTranscript.words ?? [];
  const editedWords = editedTranscript.words ?? [];
  const pairs = alignTranscriptWords(sourceWords, editedWords);
  const pauseSamples = extractPauseSamples(sourceWords, editedWords, pairs);
  const { runs, matched } = collectRemovedRuns(sourceWords, pairs);

  const removedRuns = runs.map((run) => ({
    ...run,
    kind: classifyRemovedRun(run, sourceWords, matched),
  }));
  const retakeDistances = removedRuns
    .filter((run) => run.kind === "retake")
    .map((run) => retakeMatchDistance(run, sourceWords, matched) ?? run.wordCount + RETAKE_MATCH_TOKENS);

  const sourceFillerCount = sourceWords.filter((word) => HARD_FILLERS.has(token(word.word))).length;
  const removedFillerCount = sourceWords.filter((word, index) =>
    !matched.has(index) && HARD_FILLERS.has(token(word.word))).length;

  const firstKeptIndex = sourceWords.findIndex((word, index) => matched.has(index));
  const editedDuration = editedTranscript.duration
    ?? (editedWords.length > 0 ? editedWords[editedWords.length - 1].end : 0);

  return {
    label,
    sourceDuration: sourceTranscript.duration,
    editedDuration,
    durationRemoved: round((sourceTranscript.duration ?? 0) - (editedDuration ?? 0)),
    sourceWordCount: sourceWords.length,
    editedWordCount: editedWords.length,
    matchedWords: pairs.length,
    matchedWordRate: round(pairs.length / Math.max(sourceWords.length, editedWords.length, 1)),
    pauseSamples,
    removedRuns,
    retakeDistances,
    fillerStats: { sourceCount: sourceFillerCount, removedCount: removedFillerCount },
    openingTrimSeconds: firstKeptIndex > -1 ? round(sourceWords[firstKeptIndex].start) : 0,
  };
}

function aggregateSemantics(summaries) {
  const totals = { filler: 0, false_start: 0, retake: 0, tangent: 0, touchup: 0 };
  let removedWords = 0;
  let sourceWords = 0;
  let sourceSeconds = 0;
  let editedSeconds = 0;
  let sourceFillers = 0;
  let removedFillers = 0;
  const retakeDistances = [];
  const openingTrims = [];

  for (const summary of summaries) {
    for (const run of summary.removedRuns) {
      totals[run.kind] = (totals[run.kind] ?? 0) + 1;
      removedWords += run.wordCount;
    }
    sourceWords += summary.sourceWordCount;
    sourceSeconds += summary.sourceDuration ?? 0;
    editedSeconds += summary.editedDuration ?? 0;
    sourceFillers += summary.fillerStats.sourceCount;
    removedFillers += summary.fillerStats.removedCount;
    retakeDistances.push(...summary.retakeDistances);
    openingTrims.push(summary.openingTrimSeconds);
  }

  const cutRuns = Object.values(totals).reduce((sum, count) => sum + count, 0);
  return {
    removalRatio: sourceSeconds > 0 ? round(1 - editedSeconds / sourceSeconds) : 0,
    removedWordRatio: sourceWords > 0 ? round(removedWords / sourceWords) : 0,
    fillerCutRate: sourceFillers > 0 ? round(removedFillers / sourceFillers) : undefined,
    runCounts: totals,
    cutsPerEditedMinute: editedSeconds > 0 ? round(cutRuns / (editedSeconds / 60), 1) : 0,
    medianOpeningTrimSeconds: round(quantile(openingTrims, 0.5) ?? 0),
    retakeDistanceP90: retakeDistances.length > 0 ? quantile(retakeDistances, 0.9) : undefined,
  };
}

/**
 * Recompute a style profile from stored reference summaries. Pause samples are
 * merged across every reference before quantiles are taken, so each added
 * reference sharpens the estimate instead of replacing it.
 */
export function profileFromReferenceSummaries(name, summaries, baseConfig = DEFAULT_CONFIG) {
  if (!Array.isArray(summaries) || summaries.length === 0) {
    throw new Error("A style profile needs at least one reference edit.");
  }
  const mergedPauseSamples = summaries.flatMap((summary) => summary.pauseSamples);
  const derived = deriveConfigFromPauseSamples(mergedPauseSamples, baseConfig);
  const semantics = aggregateSemantics(summaries);

  const config = { ...derived.config };
  if (semantics.retakeDistanceP90 !== undefined) {
    config.retakeWindow = Math.round(clamp(semantics.retakeDistanceP90 + RETAKE_MATCH_TOKENS, 15, 60));
  }

  return {
    version: STYLE_PROFILE_VERSION,
    name,
    config,
    semantics,
    evidence: {
      referenceCount: summaries.length,
      pauseSampleCount: mergedPauseSamples.length,
      observedTargetPause: derived.observedTargetPause,
      safetyConstrainedTarget: derived.safetyConstrainedTarget,
      references: summaries,
    },
  };
}

export function buildStyleProfile({ name, references, baseConfig = DEFAULT_CONFIG }) {
  const summaries = (references ?? []).map((reference) =>
    summarizeReferenceEdit(reference.source, reference.edited, reference.label ?? ""));
  return profileFromReferenceSummaries(name, summaries, baseConfig);
}

export function addReferenceToProfile(profile, reference, baseConfig = DEFAULT_CONFIG) {
  const summary = summarizeReferenceEdit(reference.source, reference.edited, reference.label ?? "");
  return profileFromReferenceSummaries(
    profile.name,
    [...(profile.evidence?.references ?? []), summary],
    baseConfig,
  );
}
