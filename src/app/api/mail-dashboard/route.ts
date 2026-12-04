import { query } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 메일 상황판 전체를 한 번에 읽는 JSON (예전 모양 그대로: meta, issues, asks, …).
// 2026-12-04부터 원본은 웹 DB(mail_docs)이고, 문서 단위 읽기·쓰기는 /api/mail-dashboard/docs 에서 한다.
// 사진 썸네일(thumbs)은 크기 때문에 여기서는 빼고 /docs?colls=thumbs 로 따로 읽는다.

const LISTS = ["issues", "asks", "briefs", "trace", "iqc", "field", "qmeet", "supwait", "todos", "notes"];

export async function GET() {
  const rows = await query<{ coll: string; id: string; data: Record<string, unknown>; updated_at: string }>(
    "SELECT coll, id, data, updated_at FROM mail_docs WHERE NOT deleted AND coll <> 'thumbs'",
  );
  const snap: Record<string, unknown> = { meta: null };
  for (const c of LISTS) snap[c] = [];
  let last = "";
  for (const r of rows) {
    const at = new Date(r.updated_at).toISOString();
    if (at > last) last = at;
    if (r.coll === "meta") {
      if (r.id === "state") snap.meta = r.data;
      continue;
    }
    if (!Array.isArray(snap[r.coll])) snap[r.coll] = [];
    (snap[r.coll] as unknown[]).push({ id: r.id, ...r.data });
  }
  snap.exportedAt = last;
  return Response.json(snap, { headers: { "Cache-Control": "no-store" } });
}

// 예전 방식(사내 PC가 전체를 통째로 올림)은 끝났다. 남은 예약 작업이 잘못 올리면 크게 실패하게 둔다.
export async function POST() {
  return Response.json(
    { error: "메일 상황판은 2026-12-04부터 웹 DB가 원본입니다. /api/mail-dashboard/docs 로 문서 단위로 쓰세요." },
    { status: 410 },
  );
}
