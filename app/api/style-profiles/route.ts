import { desc, eq } from "drizzle-orm";
import { getDb } from "../../../db";
import { styleProfiles } from "../../../db/schema";

type StoredProfile = typeof styleProfiles.$inferSelect;

const parseJsonColumn = (value: string) => {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return {};
  }
};

const toResponseProfile = (row: StoredProfile) => ({
  id: row.id,
  name: row.name,
  config: parseJsonColumn(row.config),
  semantics: parseJsonColumn(row.semantics),
  evidence: parseJsonColumn(row.evidence),
  referenceCount: row.referenceCount,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export async function GET() {
  try {
    const rows = await getDb()
      .select()
      .from(styleProfiles)
      .orderBy(desc(styleProfiles.updatedAt))
      .limit(50);
    return Response.json({ profiles: rows.map(toResponseProfile) });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Unable to load style profiles" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json() as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
    const config = body.config;
    const semantics = body.semantics ?? {};
    const evidence = body.evidence ?? {};
    const referenceCount = Number.isInteger(body.referenceCount) && Number(body.referenceCount) > 0
      ? Number(body.referenceCount)
      : 1;

    if (!name || typeof config !== "object" || config === null || Array.isArray(config)) {
      return Response.json({ error: "A profile name and a config object are required" }, { status: 400 });
    }
    const numericConfig = Object.entries(config as Record<string, unknown>)
      .every(([, value]) => Number.isFinite(value));
    if (!numericConfig) {
      return Response.json({ error: "Every config value must be a finite number" }, { status: 400 });
    }

    const db = getDb();
    const existing = await db
      .select({ id: styleProfiles.id })
      .from(styleProfiles)
      .where(eq(styleProfiles.name, name))
      .limit(1);

    const serialized = {
      name,
      config: JSON.stringify(config),
      semantics: JSON.stringify(semantics),
      evidence: JSON.stringify(evidence),
      referenceCount,
    };

    if (existing.length > 0) {
      await db
        .update(styleProfiles)
        .set({ ...serialized, updatedAt: new Date().toISOString() })
        .where(eq(styleProfiles.id, existing[0].id));
      const [row] = await db.select().from(styleProfiles).where(eq(styleProfiles.id, existing[0].id));
      return Response.json({ profile: toResponseProfile(row) });
    }

    const id = crypto.randomUUID();
    await db.insert(styleProfiles).values({ id, ...serialized });
    const [row] = await db.select().from(styleProfiles).where(eq(styleProfiles.id, id));
    return Response.json({ profile: toResponseProfile(row) }, { status: 201 });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Unable to save style profile" }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const id = new URL(request.url).searchParams.get("id")?.trim() ?? "";
    if (!id) return Response.json({ error: "A profile id is required" }, { status: 400 });
    await getDb().delete(styleProfiles).where(eq(styleProfiles.id, id));
    return Response.json({ deleted: id });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Unable to delete style profile" }, { status: 500 });
  }
}
