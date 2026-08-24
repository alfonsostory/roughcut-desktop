import assert from "node:assert/strict";
import test from "node:test";
import {
  addReferenceToProfile,
  buildStyleProfile,
  classifyRemovedRun,
  editedTranscriptFromKeptRanges,
  keptRangesFromCapcutDraft,
  summarizeReferenceEdit,
} from "../app/lib/calibration/style-profile.mjs";

const word = (text, start, end) => ({ word: text, start, end });

const sourceFromTokens = (tokens, wordDuration = 0.2, gap = 0.1) => {
  const words = tokens.map((text, index) => {
    const start = index * (wordDuration + gap);
    return word(text, Number(start.toFixed(3)), Number((start + wordDuration).toFixed(3)));
  });
  return { duration: Number((tokens.length * (wordDuration + gap)).toFixed(3)), words };
};

const editedKeeping = (source, keptIndexes) => {
  let cursor = 0;
  const words = keptIndexes.map((index) => {
    const kept = source.words[index];
    const mapped = word(kept.word, Number(cursor.toFixed(3)), Number((cursor + (kept.end - kept.start)).toFixed(3)));
    cursor += kept.end - kept.start + 0.1;
    return mapped;
  });
  return { duration: Number(cursor.toFixed(3)), words };
};

test("kept ranges come from the CapCut main video track in timeline order", () => {
  const draft = {
    materials: {
      videos: [
        { id: "src", type: "video", material_name: "A Roll.MOV", path: "/x/A Roll.MOV" },
        { id: "broll", type: "photo", material_name: "cutaway.jpg", path: "/x/cutaway.jpg" },
      ],
    },
    tracks: [
      {
        type: "video",
        segments: [
          { material_id: "src", speed: 1, source_timerange: { start: 2000000, duration: 1000000 }, target_timerange: { start: 1000000, duration: 1000000 } },
          { material_id: "src", speed: 1, source_timerange: { start: 0, duration: 1000000 }, target_timerange: { start: 0, duration: 1000000 } },
        ],
      },
      {
        type: "video",
        segments: [
          { material_id: "broll", speed: 1, source_timerange: { start: 0, duration: 500000 }, target_timerange: { start: 0, duration: 500000 } },
        ],
      },
    ],
  };
  const ranges = keptRangesFromCapcutDraft(draft, { materialName: "A Roll.MOV" });
  assert.deepEqual(ranges.map((range) => [range.sourceStart, range.sourceEnd, range.targetStart]), [
    [0, 1, 0],
    [2, 3, 1],
  ]);
});

test("kept ranges reject drafts without matching source segments", () => {
  assert.throws(() => keptRangesFromCapcutDraft({ materials: { videos: [] }, tracks: [] }), /no video track segments/);
});

test("edited transcript synthesis keeps only words inside kept ranges and remaps times", () => {
  const source = {
    duration: 4,
    words: [word("keep", 0.1, 0.4), word("cut", 1.2, 1.5), word("also", 2.2, 2.5)],
  };
  const edited = editedTranscriptFromKeptRanges(source, [
    { sourceStart: 0, sourceEnd: 1, targetStart: 0, targetEnd: 1, speed: 1 },
    { sourceStart: 2, sourceEnd: 3, targetStart: 1, targetEnd: 2, speed: 1 },
  ]);
  assert.deepEqual(edited.words.map((item) => item.word), ["keep", "also"]);
  assert.equal(edited.words[1].start, 1.2);
  assert.equal(edited.duration, 2);
});

test("removed hesitation sounds classify as fillers", () => {
  const source = sourceFromTokens(["so", "um", "uh", "today", "we", "ship"]);
  const matched = new Set([0, 3, 4, 5]);
  const run = { sourceWordRange: [1, 2], wordCount: 2 };
  assert.equal(classifyRemovedRun(run, source.words, matched), "filler");
});

test("a removed run restarted by the kept words classifies as a false start", () => {
  const source = sourceFromTokens(["today", "we", "today", "we", "ship", "it"]);
  const matched = new Set([2, 3, 4, 5]);
  const run = { sourceWordRange: [0, 1], wordCount: 2 };
  assert.equal(classifyRemovedRun(run, source.words, matched), "false_start");
});

test("a long removed passage with no restart classifies as a tangent", () => {
  const tokens = ["one", "two", "three", "four", "five", "six", "seven", "eight", "done", "now"];
  const source = sourceFromTokens(tokens);
  const matched = new Set([8, 9]);
  const run = { sourceWordRange: [0, 7], wordCount: 8 };
  assert.equal(classifyRemovedRun(run, source.words, matched), "tangent");
});

test("reference summaries capture filler statistics and the opening trim", () => {
  const source = sourceFromTokens(["um", "hello", "um", "friends", "welcome", "back"]);
  const edited = editedKeeping(source, [1, 3, 4, 5]);
  const summary = summarizeReferenceEdit(source, edited, "take one");
  assert.equal(summary.label, "take one");
  assert.equal(summary.fillerStats.sourceCount, 2);
  assert.equal(summary.fillerStats.removedCount, 2);
  assert.equal(summary.openingTrimSeconds, source.words[1].start);
  assert.equal(summary.removedRuns.every((run) => run.kind === "filler"), true);
});

test("profiles merge pause evidence across added references", () => {
  const tokens = ["alpha", "beta", "gamma", "delta"];
  const spaced = {
    duration: 5,
    words: [word("alpha", 0, 0.3), word("beta", 1.3, 1.6), word("gamma", 2.9, 3.2), word("delta", 4.4, 4.7)],
  };
  const tightened = {
    duration: 1.5,
    words: [word("alpha", 0, 0.3), word("beta", 0.45, 0.75), word("gamma", 0.9, 1.2), word("delta", 1.35, 1.65)],
  };
  const profile = buildStyleProfile({
    name: "Test style",
    references: [{ label: "first", source: spaced, edited: tightened }],
  });
  assert.equal(profile.evidence.referenceCount, 1);
  assert.equal(profile.evidence.pauseSampleCount, 3);
  assert.equal(profile.name, "Test style");

  const second = sourceFromTokens(tokens, 0.2, 0.6);
  const merged = addReferenceToProfile(profile, {
    label: "second",
    source: second,
    edited: editedKeeping(second, [0, 1, 2, 3]),
  });
  assert.equal(merged.evidence.referenceCount, 2);
  assert.ok(merged.evidence.pauseSampleCount >= profile.evidence.pauseSampleCount);
  assert.ok(merged.config.targetPause >= 0.18);
  assert.ok(merged.config.longPauseThreshold >= 0.2);
});

test("a long removed take restarted by the kept words classifies as a retake", () => {
  const tokens = [
    "we", "ship", "maybe", "thursday", "or", "friday", "not", "sure", "yet",
    "we", "ship", "friday",
  ];
  const source = sourceFromTokens(tokens);
  const matched = new Set([9, 10, 11]);
  const run = { sourceWordRange: [0, 8], wordCount: 9 };
  assert.equal(classifyRemovedRun(run, source.words, matched), "retake");
});

test("retake evidence tightens the retake window within safe bounds", () => {
  const tokens = [
    "we", "ship", "maybe", "thursday", "or", "friday", "not", "sure", "yet",
    "we", "ship", "friday",
  ];
  const source = sourceFromTokens(tokens);
  const edited = editedKeeping(source, [9, 10, 11]);
  const profile = buildStyleProfile({
    name: "Retake style",
    references: [{ source, edited }],
  });
  const runKinds = profile.evidence.references[0].removedRuns.map((run) => run.kind);
  assert.ok(runKinds.includes("retake"));
  assert.ok(profile.config.retakeWindow >= 15 && profile.config.retakeWindow <= 60);
});
