import { readFile, writeFile } from "node:fs/promises";
import {
  addReferenceToProfile,
  buildStyleProfile,
  editedTranscriptFromKeptRanges,
  keptRangesFromCapcutDraft,
} from "../app/lib/calibration/style-profile.mjs";
import { normalizeTranscriptPayload } from "../app/lib/transcription/normalize.mjs";

const usage = `Usage: node scripts/build-style-profile.mjs --name PROFILE_NAME --source SOURCE_TRANSCRIPT.json
         (--edited EDITED_TRANSCRIPT.json | --capcut DRAFT_INFO.json [--material SOURCE_FILE_NAME])
         [--label REFERENCE_LABEL] [--merge-into EXISTING_PROFILE.json] [--out PROFILE.json] [--save BASE_URL]

Builds a reusable editing style profile from one reference edit. The reference is either
an edited transcript or a CapCut draft_info.json whose main video track cut the source.
--merge-into adds this reference to an existing profile file instead of starting fresh.
--save POSTs the profile to BASE_URL/api/style-profiles (upsert by name).`;

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) continue;
    options[key.slice(2)] = argv[index + 1];
    index += 1;
  }
  return options;
}

const options = parseArguments(process.argv.slice(2));
if (!options.source || (!options.edited && !options.capcut) || (!options.name && !options["merge-into"])) {
  console.error(usage);
  process.exit(1);
}

const source = await readFile(options.source, "utf8").then(JSON.parse).then(normalizeTranscriptPayload);

let edited;
if (options.edited) {
  edited = await readFile(options.edited, "utf8").then(JSON.parse).then(normalizeTranscriptPayload);
} else {
  const draft = await readFile(options.capcut, "utf8").then(JSON.parse);
  const keptRanges = keptRangesFromCapcutDraft(draft, { materialName: options.material });
  edited = editedTranscriptFromKeptRanges(source, keptRanges);
  console.error(`CapCut reference: ${keptRanges.length} kept segments, ${edited.words.length} kept words, edited duration ${edited.duration.toFixed(1)}s`);
}

const reference = { label: options.label ?? options.capcut ?? options.edited, source, edited };

let profile;
if (options["merge-into"]) {
  const existing = await readFile(options["merge-into"], "utf8").then(JSON.parse);
  profile = addReferenceToProfile(existing, reference);
} else {
  profile = buildStyleProfile({ name: options.name, references: [reference] });
}

const serialized = JSON.stringify(profile, null, 2);
if (options.out) {
  await writeFile(options.out, serialized);
  console.error(`Profile written to ${options.out}`);
} else {
  console.log(serialized);
}

if (options.save) {
  const response = await fetch(`${options.save.replace(/\/$/, "")}/api/style-profiles`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: profile.name,
      config: profile.config,
      semantics: profile.semantics,
      evidence: profile.evidence,
      referenceCount: profile.evidence.referenceCount,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`Save failed (${response.status}): ${payload.error ?? "unknown error"}`);
    process.exit(1);
  }
  console.error(`Saved style profile "${profile.name}" (${payload.profile?.id ?? "?"}) to ${options.save}`);
}
