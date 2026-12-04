import { NextRequest } from "next/server";
import { createHash, timingSafeEqual } from "crypto";
import { query, withTx } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 메일 상황판 원본 DB (2026-12-04~). claude.ai 상황판 DB를 대신하는 문서 저장소.
// - 읽기(GET): 공개 (웹 상황판 자체가 공개 — 사용자 선택).
//     ?colls=issues,asks  묶음 목록 (없으면 전부)
//     ?since=ISO          그 뒤에 바뀐 문서만 (지운 문서도 deleted:true로 온다)
//     ?path=issues/abc    문서 하나
//   응답 {next, docs:[{coll,id,data,version,updatedAt,deleted}]} — 다음엔 since=next 로 읽는다.
// - 쓰기(POST {writes:[{op:"set"|"update"|"delete", path, data?, ifVersion?}]}):
//     메일 정리(사내 PC 예약 작업)는 업로드 토큰(Authorization: Bearer …),
//     화면(PC·폰 브라우저)은 쓰기 키(x-write-key)로. 묶음은 한 트랜잭션 — 하나라도 실패하면 아무것도 안 바뀐다.
//     update는 있는 문서에 필드를 덮어쓴다("a.b" 같은 점 경로 지원). ifVersion이 다르면 409.
// - 쓰기 키 정하기: POST {setWriteKey:"…"} + 업로드 토큰. 키 자체는 저장하지 않고 sha256만 둔다.

const COLL = /^[a-z]{2,20}$/;
const ID = /^[A-Za-z0-9_][A-Za-z0-9_.~-]{0,159}$/;
const MAX_WRITES = 300;
const MAX_DOC_BYTES = 1_000_000;

type Doc = { coll: string; id: string; data: Record<string, unknown>; version: number; deleted: boolean; updated_at: string };
type Write = { op: "set" | "update" | "delete"; path: string; data?: Record<string, unknown>; ifVersion?: number };

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
function same(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function splitPath(p: unknown): [string, string] | null {
  if (typeof p !== "string") return null;
  const i = p.indexOf("/");
  if (i < 0) return null;
  const c = p.slice(0, i), id = p.slice(i + 1);
  return COLL.test(c) && ID.test(id) ? [c, id] : null;
}
const out = (d: Doc) => ({
  coll: d.coll, id: d.id, data: d.deleted ? {} : d.data, version: d.version,
  updatedAt: new Date(d.updated_at).toISOString(), deleted: d.deleted,
});

async function authorized(request: NextRequest): Promise<boolean> {
  const token = process.env.QUALITY_DASHBOARD_UPLOAD_TOKEN;
  const auth = request.headers.get("authorization") || "";
  if (token && same(auth, `Bearer ${token}`)) return true;
  const key = request.headers.get("x-write-key") || "";
  if (!key) return false;
  const rows = await query<{ value: string }>("SELECT value FROM mail_settings WHERE key = 'write_key_sha256'");
  return !!rows[0] && same(sha(key), rows[0].value);
}

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const nowRow = await query<{ now: string }>("SELECT now() - interval '15 seconds' AS now");
  const next = new Date(nowRow[0].now).toISOString();
  const path = sp.get("path");
  if (path) {
    const pp = splitPath(path);
    if (!pp) return Response.json({ error: "경로 형식이 올바르지 않습니다." }, { status: 400 });
    const rows = await query<Doc>("SELECT * FROM mail_docs WHERE coll = $1 AND id = $2", pp);
    return Response.json({ next, docs: rows.map(out) }, { headers: { "Cache-Control": "no-store" } });
  }
  const colls = (sp.get("colls") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (colls.some((c) => !COLL.test(c))) return Response.json({ error: "묶음 이름이 올바르지 않습니다." }, { status: 400 });
  const since = sp.get("since");
  if (since && isNaN(Date.parse(since))) return Response.json({ error: "since 형식이 올바르지 않습니다." }, { status: 400 });
  const where: string[] = [];
  const params: unknown[] = [];
  if (colls.length) { params.push(colls); where.push(`coll = ANY($${params.length}::text[])`); }
  if (since) { params.push(since); where.push(`updated_at > $${params.length}::timestamptz`); }
  else where.push("NOT deleted");
  const rows = await query<Doc>(
    `SELECT * FROM mail_docs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY coll, id`,
    params,
  );
  return Response.json({ next, docs: rows.map(out) }, { headers: { "Cache-Control": "no-store" } });
}

function setPath(obj: Record<string, unknown>, key: string, val: unknown) {
  const parts = key.split(".");
  let o = obj;
  for (const k of parts.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== "object" || Array.isArray(o[k])) o[k] = {};
    o = o[k] as Record<string, unknown>;
  }
  o[parts[parts.length - 1]] = val;
}

class Fail extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}

export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "JSON 형식이 아닙니다." }, { status: 400 });
  }
  if (!(await authorized(request))) {
    return Response.json({ error: "쓰기 키가 필요합니다.", code: "unauthorized" }, { status: 401 });
  }
  const b = (body ?? {}) as { writes?: unknown; setWriteKey?: unknown };

  if (b.setWriteKey !== undefined) {
    const token = process.env.QUALITY_DASHBOARD_UPLOAD_TOKEN;
    if (!token || !same(request.headers.get("authorization") || "", `Bearer ${token}`)) {
      return Response.json({ error: "쓰기 키는 업로드 토큰으로만 바꿀 수 있습니다." }, { status: 403 });
    }
    if (typeof b.setWriteKey !== "string" || b.setWriteKey.length < 12) {
      return Response.json({ error: "쓰기 키는 12자 이상이어야 합니다." }, { status: 400 });
    }
    await query(
      "INSERT INTO mail_settings (key, value) VALUES ('write_key_sha256', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [sha(b.setWriteKey)],
    );
    return Response.json({ ok: true });
  }

  const writes = b.writes;
  if (!Array.isArray(writes) || !writes.length || writes.length > MAX_WRITES) {
    return Response.json({ error: `writes는 1~${MAX_WRITES}개 배열이어야 합니다.` }, { status: 400 });
  }
  for (const w of writes as Write[]) {
    if (!w || !["set", "update", "delete"].includes(w.op) || !splitPath(w.path)) {
      return Response.json({ error: "쓰기 형식이 올바르지 않습니다: " + JSON.stringify(w).slice(0, 120) }, { status: 400 });
    }
    if (w.op !== "delete" && (!w.data || typeof w.data !== "object" || Array.isArray(w.data))) {
      return Response.json({ error: "data가 필요합니다: " + w.path }, { status: 400 });
    }
    if (w.ifVersion !== undefined && !Number.isInteger(w.ifVersion)) {
      return Response.json({ error: "ifVersion은 정수여야 합니다: " + w.path }, { status: 400 });
    }
  }

  try {
    const results = await withTx(async (q) => {
      const res: ReturnType<typeof out>[] = [];
      for (const w of writes as Write[]) {
        const [coll, id] = splitPath(w.path)!;
        const cur = (await q<Doc>("SELECT * FROM mail_docs WHERE coll = $1 AND id = $2 FOR UPDATE", [coll, id]))[0];
        const alive = cur && !cur.deleted;
        if (w.ifVersion !== undefined && (alive ? cur.version : 0) !== w.ifVersion) {
          throw new Fail(409, "다른 곳에서 먼저 바뀌었습니다: " + w.path, { code: "conflict", path: w.path, version: alive ? cur.version : 0 });
        }
        let data: Record<string, unknown>;
        let deleted = false;
        if (w.op === "delete") {
          if (!cur) continue;
          data = cur.data;
          deleted = true;
        } else if (w.op === "update") {
          if (!alive) throw new Fail(404, "없는 문서는 update할 수 없습니다: " + w.path, { code: "not-found", path: w.path });
          data = structuredClone(cur.data);
          for (const [k, v] of Object.entries(w.data!)) {
            if (k.includes(".")) setPath(data, k, v);
            else data[k] = v;
          }
        } else {
          data = { ...w.data! };
        }
        delete (data as Record<string, unknown>).id;
        const json = JSON.stringify(data);
        if (Buffer.byteLength(json, "utf8") > MAX_DOC_BYTES) throw new Fail(413, "문서가 너무 큽니다: " + w.path);
        const row = (await q<Doc>(
          `INSERT INTO mail_docs (coll, id, data, version, deleted, updated_at) VALUES ($1, $2, $3::jsonb, 1, $4, clock_timestamp())
           ON CONFLICT (coll, id) DO UPDATE SET data = EXCLUDED.data, deleted = EXCLUDED.deleted,
             version = mail_docs.version + 1, updated_at = clock_timestamp()
           RETURNING *`,
          [coll, id, json, deleted],
        ))[0];
        res.push(out(row));
      }
      return res;
    });
    return Response.json({ ok: true, docs: results.map(({ coll, id, version, updatedAt, deleted }) => ({ coll, id, version, updatedAt, deleted })) });
  } catch (err) {
    if (err instanceof Fail) return Response.json({ error: err.message, ...err.extra }, { status: err.status });
    throw err;
  }
}
