import { and, eq, gt, inArray, max } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db";
import { exercises, profiles, programs, workoutExercises, workouts } from "../db/schema";
import type { Env } from "./env";
import { log } from "./log";

const LOCATIONS = ["home", "park", "gym"] as const;

const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;

/**
 * The weekdays to train on, as sorted unique dayIndex values (1=Monday … 7=Sunday).
 * The generate screen owns this choice and always sends it; the fallback only
 * covers older clients, so generation never hard-fails on a missing field.
 */
function resolveTrainingDays(requested: number[] | undefined): number[] {
  const source = requested?.length ? requested : [1, 3, 5];
  return [...new Set(source)].filter((day) => day >= 1 && day <= 7).sort((a, b) => a - b);
}

export const VOLUME_BANDS = {
  low: { label: "Low", range: "6–10", min: 6, max: 10 },
  medium: { label: "Medium", range: "11–15", min: 11, max: 15 },
  high: { label: "High", range: "16–20", min: 16, max: 20 },
  extra_high: { label: "Extra high", range: "21–25", min: 21, max: 25 },
} as const;

export type VolumeBand = keyof typeof VOLUME_BANDS;

export const generateRequestSchema = z.object({
  weeks: z.number().int().min(1).max(4).optional(),
  /** Weekdays to train on, as dayIndex values: 1=Monday … 7=Sunday. */
  days: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
  volume: z.enum(["low", "medium", "high", "extra_high"]).optional(),
  /** Whether every training day trains the whole body, or the body is divided across the week. */
  structure: z.enum(["full_body", "split"]).optional(),
  focus: z.string().max(500).optional(),
});

export type GenerateRequest = z.infer<typeof generateRequestSchema>;

export class GenerateError extends Error {
  status: 400 | 502 | 503;

  constructor(message: string, status: 400 | 502 | 503) {
    super(message);
    this.name = "GenerateError";
    this.status = status;
  }
}

function weekdayLabel(day: number) {
  return `${WEEKDAYS[day - 1]} (dayIndex ${day})`;
}

function expectedWorkoutCount(weeks: number, days: number[]) {
  return weeks * days.length * LOCATIONS.length;
}

function profileSnapshot(row: typeof profiles.$inferSelect | undefined) {
  return {
    sex: row?.sex ?? null,
    age: row?.age ?? null,
    heightCm: row?.heightCm ?? null,
    weightKg: row?.weightKg ?? null,
    experience: row?.experience ?? null,
    goals: row?.goals ?? [],
    limitations: row?.limitations ?? "",
  };
}

function field(value: string | number | null | undefined, fallback = "unknown") {
  if (value == null || value === "") return fallback;
  return String(value);
}

const DATABASE_BLOCK = `DATABASE WRITE
Write the program straight into the Flexorcist SQLite database. Do not create backups, migrations, or schema changes. Use one transaction.
- programs: insert one row. title, weeks, notes, status = 'draft'.
- workouts: one row per (week, day_index, location). program_id = the new program id. label = the session label. location is 'home', 'park', or 'gym'.
- workout_exercises: one row per exercise in a workout. sort_order starts at 0 in session order. sets (integer), reps (text, e.g. '8-12'), rest_seconds (integer), notes (text, '' if none).
- exercises: before inserting, look for an existing row whose name matches case-insensitively and reuse its id. Only when nothing matches, insert a new row with name in Title Case, muscles and equipment as JSON text arrays (e.g. '["chest","triceps"]'), a description (the execution cue), and source = 'ai'. Exercises used at home have equipment '[]'.
- Do not update or delete any existing rows.`;

function buildPrompt(profile: ReturnType<typeof profileSnapshot>, options: GenerateRequest) {
  const weeks = options.weeks ?? 4;
  const days = resolveTrainingDays(options.days);
  const volumeKey = options.volume ?? "medium";
  const volume = VOLUME_BANDS[volumeKey];
  const goals =
    profile.goals.length > 0 ? profile.goals.join(", ").replaceAll("_", " ") : "general fitness";
  const focus = options.focus?.trim();
  const structure = options.structure ?? "full_body";
  const weekdaySpan = days.map(weekdayLabel).join(", ");
  const restDays = [1, 2, 3, 4, 5, 6, 7].filter((day) => !days.includes(day));
  const restSpan = restDays.length ? restDays.map(weekdayLabel).join(", ") : "none";
  const workoutCount = expectedWorkoutCount(weeks, days);
  const slotLines = Array.from({ length: weeks }, (_, index) => {
    const week = index + 1;
    const dayBits = days.map((day) => `${day} (${WEEKDAYS[day - 1]})`).join(", ");
    return `- week ${week}: day_index ${dayBits} × home, park, gym`;
  }).join("\n");

  const structureBlock =
    structure === "split"
      ? `WORKOUT STRUCTURE: SPLIT
The athlete wants a split — the body is divided across the ${days.length} training days.
- Choose the division that fits ${days.length} days and their spacing (${weekdaySpan}). Every major muscle group is trained at least once per week; with 4+ days, the big ones twice.
- Each training day has a clear focus and a label that names it (e.g. "Upper", "Lower", "Push", "Pull", "Legs").
- The split must use exactly ${days.length} days. If a familiar template has fewer or more days than that, adapt it — never drop or add a training day to fit the template.
- Back-to-back days train different muscle groups.`
      : `WORKOUT STRUCTURE: FULL BODY
The athlete wants full-body sessions — every training day trains the whole body.
- Each workout includes a squat or hinge, a push, a pull, and core. Compounds first, then accessories.
- Vary the movements between training days so the same primary muscles are not loaded heavy two days in a row.
- Labels describe the session's emphasis (e.g. "Full Body A", "Full Body — Squat Focus"), not a body part.`;

  return `You are Flexorcist's coach. Write a ${weeks}-week program this athlete can run as-is, and save it to the database.

ATHLETE
- Sex: ${field(profile.sex)}
- Age: ${field(profile.age)}
- Height: ${profile.heightCm != null ? `${profile.heightCm} cm` : "unknown"}
- Weight: ${profile.weightKg != null ? `${profile.weightKg} kg` : "unknown"}
- Experience: ${field(profile.experience)}
- Goals: ${goals}
- Limitations: ${field(profile.limitations, "none listed")}
Use every known field. Do not invent injuries or history. Never prescribe a movement that would aggravate the limitations.
${focus ? `Athlete request (honor this unless it conflicts with limitations): ${focus}` : ""}

CALENDAR (FIXED — DO NOT CHANGE)
The athlete already chose the training week. You do not pick training days. You do not drop, merge, or replace days to fit a template.
- Training days, every week: ${weekdaySpan}. Each of these days must have a complete workout.
- Rest days (zero workouts): ${restSpan}. Leave them empty. Do not move a workout onto a rest day.
- day_index is the weekday, not a session counter. 1=Monday … 7=Sunday. Session 4 is not day_index 4 unless Thursday was requested.
- Each training day has exactly three workouts: location "home", "park", and "gym".
- The program has exactly ${workoutCount} workouts (${weeks} × ${days.length} × 3). Required slots:
${slotLines}

${structureBlock}

EACH TRAINING DAY
Write one complete standalone workout for every listed training day — the athlete shows up that day and has a full session ready.
- Cover squat, hinge, push, pull, and core across the week. A long gap before a day is a chance for the hardest session.
- The same weekday keeps the same session across all ${weeks} week(s) so the athlete can track progress.
- label: a short name (1–3 words) for that day's session. Same label for home, park, and gym on that day, and the same label on that weekday in later weeks. Never put a weekday or week number in the label.

VOLUME
The athlete chose ${volume.label}: ${volume.min}–${volume.max} working sets per workout.
- Every workout, every location, every week: the sum of sets is ${volume.min}–${volume.max}.
- 4–8 exercises per workout, 2–5 sets each. Count working sets only — no warm-up sets in the numbers.
- rest_seconds: about 60–90 for accessories, 120–180 for hard compounds, longer if the goal is heavy strength.

ONE SESSION, THREE VENUES
Home, park, and gym on the same day train the same patterns and muscles, scaled to the venue — not three unrelated workouts.
- home: bodyweight only. No bands, bags, chairs-as-weights, or machines.
- park: pull-up bars, dip bars, rings, benches, hanging and standing work. No floor work (no sit-ups, floor presses, or anything that requires lying down).
- gym: full gym. Prefer barbell, dumbbell, or cable versions of the same patterns used at home and park.

PROGRAMMING
- Scale difficulty to experience. Prefer compounds first, then accessories. Do not repeat the same movement twice in one workout.
- If goals include strength or hypertrophy, progress across weeks (reps, tempo, or a harder variation) while staying inside the volume band.
- title: specific to this athlete, not a generic "Workout Plan".
- program notes: 1–2 short sentences on how to progress and how to pick home/park/gym.
- exercise description: one short execution cue (about 12–20 words).
- workout_exercises notes: a few words, or "".
- reps: a number or a tight range ("5", "8-12").

${DATABASE_BLOCK}

REPLY
When the rows are committed, end your reply with a line of the form PROGRAM_ID=<id of the new program>.`;
}

function buildRepairPrompt(programId: number, problems: string[], weeks: number, days: number[]) {
  return `Flexorcist program ${programId} in the SQLite database is incomplete. Fix it in place — do not create a new program.

It must have exactly one workout for every week 1–${weeks}, every day_index in ${days.join(", ")} (${days
    .map((day) => WEEKDAYS[day - 1])
    .join(", ")}), and every location home, park, gym — ${expectedWorkoutCount(weeks, days)} workouts in total, each with 4–8 workout_exercises. No workouts on any other day_index.

Problems found:
${problems.map((problem) => `- ${problem}`).join("\n")}

Add the missing workouts so each matches the session already written for that weekday (same label, same patterns, scaled to the venue), and delete workouts on days that were not requested.

${DATABASE_BLOCK.replace("- Do not update or delete any existing rows.", `- Only touch rows that belong to program ${programId}, plus new exercises rows.`)}

When done, end your reply with PROGRAM_ID=${programId}.`;
}

const generatorResponseSchema = z.object({
  ok: z.boolean(),
  exit_code: z.number().nullable().optional(),
  result: z.string().nullable().optional(),
  cost_usd: z.number().nullable().optional(),
  session_id: z.string().nullable().optional(),
  duration_s: z.number().nullable().optional(),
  changed: z.boolean().nullable().optional(),
  backup: z.unknown().optional(),
  stderr: z.string().nullable().optional(),
});

/** Sends a prompt to the db-generator service, which edits the database itself. Returns its reply text. */
async function callGenerator(env: Env, prompt: string, debugLabel: string): Promise<string> {
  const started = performance.now();
  log.dump(`generator.prompt.${debugLabel}`, prompt);
  log.info("generator.request.started", { url: env.DB_GENERATOR_URL, promptChars: prompt.length, debugLabel });

  let res: Response;
  try {
    res = await fetch(env.DB_GENERATOR_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: prompt,
      signal: AbortSignal.timeout(env.DB_GENERATOR_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    log.error("generator.request.unreachable", {
      url: env.DB_GENERATOR_URL,
      debugLabel,
      ms: Math.round(performance.now() - started),
      error: err instanceof Error ? err.message : String(err),
    });
    throw new GenerateError(
      timedOut ? "Program generator timed out" : "Program generator is unreachable",
      timedOut ? 502 : 503,
    );
  }

  const raw = await res.text();
  if (!res.ok) {
    log.error("generator.request.http_error", { status: res.status, debugLabel, body: raw.slice(0, 2000) });
    throw new GenerateError(`Program generator returned HTTP ${res.status}`, 502);
  }

  let reply: z.infer<typeof generatorResponseSchema>;
  try {
    reply = generatorResponseSchema.parse(JSON.parse(raw));
  } catch {
    log.error("generator.request.bad_envelope", { debugLabel, body: raw.slice(0, 2000) });
    throw new GenerateError("Program generator returned an unexpected response", 502);
  }

  log.dump(`generator.response.${debugLabel}`, reply.result ?? "");
  log.info("generator.request.finished", {
    debugLabel,
    ok: reply.ok,
    exitCode: reply.exit_code,
    changed: reply.changed,
    costUsd: reply.cost_usd,
    durationS: reply.duration_s,
    sessionId: reply.session_id,
    ms: Math.round(performance.now() - started),
  });

  if (!reply.ok) {
    log.error("generator.request.failed", { debugLabel, exitCode: reply.exit_code, stderr: reply.stderr });
    throw new GenerateError("Program generator failed", 502);
  }
  return reply.result ?? "";
}

function maxId(db: Db, table: typeof programs | typeof exercises) {
  return db.select({ id: max(table.id) }).from(table).get()?.id ?? 0;
}

/**
 * Prefer the PROGRAM_ID the generator reports, but only if it is a program
 * created during this call; otherwise fall back to the single new row.
 */
function findCreatedProgram(db: Db, reply: string, programsBefore: number): number | null {
  const created = db
    .select({ id: programs.id })
    .from(programs)
    .where(gt(programs.id, programsBefore))
    .all()
    .map((row) => row.id);

  const reported = [...reply.matchAll(/PROGRAM_ID\s*=\s*(\d+)/g)].at(-1)?.[1];
  if (reported && created.includes(Number(reported))) return Number(reported);
  if (created.length === 1) return created[0] ?? null;

  log.error("program.generate.program_not_found", { reported: reported ?? null, created });
  return null;
}

/** Lists what is wrong with the program the generator wrote; empty means complete. */
function auditProgram(db: Db, programId: number, weeks: number, days: number[]): string[] {
  const rows = db
    .select({ id: workouts.id, week: workouts.week, dayIndex: workouts.dayIndex, location: workouts.location })
    .from(workouts)
    .where(eq(workouts.programId, programId))
    .all();

  const counts = new Map<number, number>();
  if (rows.length) {
    for (const item of db
      .select({ workoutId: workoutExercises.workoutId })
      .from(workoutExercises)
      .where(inArray(workoutExercises.workoutId, rows.map((row) => row.id)))
      .all()) {
      counts.set(item.workoutId, (counts.get(item.workoutId) ?? 0) + 1);
    }
  }

  const problems: string[] = [];
  const bySlot = new Map(rows.map((row) => [`${row.week}-${row.dayIndex}-${row.location}`, row]));
  for (let week = 1; week <= weeks; week++) {
    for (const day of days) {
      for (const location of LOCATIONS) {
        const row = bySlot.get(`${week}-${day}-${location}`);
        if (!row) problems.push(`missing ${location} workout for week ${week} ${weekdayLabel(day)}`);
        else if ((counts.get(row.id) ?? 0) < 3)
          problems.push(`${location} workout for week ${week} ${weekdayLabel(day)} has fewer than 3 exercises`);
      }
    }
  }
  for (const row of rows) {
    if (row.week > weeks || !days.includes(row.dayIndex)) {
      problems.push(`unexpected workout id ${row.id} on week ${row.week} day_index ${row.dayIndex}`);
    }
  }
  return problems;
}

/** The generator shares one database; never let two generations race on "which program is new". */
let queue: Promise<unknown> = Promise.resolve();

export function generateAndPersistProgram(db: Db, env: Env, userId: number, options: GenerateRequest) {
  const run = queue.then(() => generate(db, env, userId, options));
  queue = run.catch(() => undefined);
  return run;
}

async function generate(db: Db, env: Env, userId: number, options: GenerateRequest) {
  const profile = profileSnapshot(db.select().from(profiles).where(eq(profiles.userId, userId)).get());
  const weeks = options.weeks ?? 4;
  const days = resolveTrainingDays(options.days);
  const volume = options.volume ?? "medium";
  const structure = options.structure ?? "full_body";
  const prompt = buildPrompt(profile, { ...options, weeks, days, volume, structure });

  log.info("program.generate.prompt_built", {
    userId,
    weeks,
    days,
    volume,
    structure,
    expectedWorkoutCount: expectedWorkoutCount(weeks, days),
  });

  const programsBefore = maxId(db, programs);
  const exercisesBefore = maxId(db, exercises);

  const reply = await callGenerator(env, prompt, "draft");
  const programId = findCreatedProgram(db, reply, programsBefore);
  if (programId == null) {
    throw new GenerateError("Program generator did not create a program", 502);
  }

  let problems = auditProgram(db, programId, weeks, days);
  if (problems.length) {
    log.warn("program.generate.incomplete", { userId, programId, problems: problems.slice(0, 12) });
    await callGenerator(env, buildRepairPrompt(programId, problems, weeks, days), "repair");
    problems = auditProgram(db, programId, weeks, days);
  }
  if (problems.length) {
    log.error("program.generate.still_incomplete", { userId, programId, problems: problems.slice(0, 12) });
    db.delete(programs).where(eq(programs.id, programId)).run();
    throw new GenerateError(`Generated program is incomplete: ${problems[0]}`, 502);
  }

  const focus = options.focus?.trim();
  const program = db.select().from(programs).where(eq(programs.id, programId)).get();
  db.update(programs)
    .set({
      weeks,
      status: "draft",
      ...(focus && program ? { notes: [program.notes, `Focus: ${focus}`].filter(Boolean).join("\n\n") } : {}),
    })
    .where(eq(programs.id, programId))
    .run();

  const createdExerciseCount = db
    .select({ id: exercises.id })
    .from(exercises)
    .where(and(gt(exercises.id, exercisesBefore), eq(exercises.source, "ai")))
    .all().length;

  log.info("program.generate.persisted", { userId, programId, createdExerciseCount, days });
  return { programId, createdExerciseCount };
}
