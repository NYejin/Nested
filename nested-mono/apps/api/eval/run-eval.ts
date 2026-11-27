/**
 * 자연어 숙소 검색 평가 러너.
 *
 *   npx ts-node eval/run-eval.ts                 # 실제 LLM 호출 (ANTHROPIC_API_KEY 필요)
 *   npx ts-node eval/run-eval.ts --oracle        # LLM 없이 정답을 서버 검증에 통과시켜 정답/러너 점검
 *   npx ts-node eval/run-eval.ts --api http://localhost:4000   # 결과 집합 일치율도 측정 (서버 실행 필요)
 *   옵션: --model <id>  --runs <n>  --out <name>
 *
 * 키가 없으면 수치를 만들지 않고 종료한다.
 */
import * as fs from "fs";
import * as path from "path";
import { NlSearchService } from "../src/modules/rooms/nl-search/nl-search.service";
import {
  sanitizeCriteria,
  toSearchQuery,
  type NlCriteria,
} from "../src/modules/rooms/nl-search/nl-search.criteria";

type Tier = "easy" | "complex" | "vague";
interface EvalQuery { id: number; tier: Tier; query: string; gold: NlCriteria }

// 비교 항목. 항목 하나가 여러 키를 묶을 수 있다(월세 = min+max).
const FIELDS: { name: string; keys: (keyof NlCriteria)[]; kind: "region" | "number" | "other" }[] = [
  { name: "지역(구)", keys: ["district"], kind: "region" },
  { name: "지역(동)", keys: ["neighborhood"], kind: "region" },
  { name: "월세", keys: ["minRent", "maxRent"], kind: "number" },
  { name: "임대 단위", keys: ["rentalUnits"], kind: "other" },
  { name: "건물 유형", keys: ["buildingTypes"], kind: "other" },
  { name: "편의시설", keys: ["amenities"], kind: "other" },
  { name: "공용시설", keys: ["sharedFacilities"], kind: "other" },
  { name: "반려동물", keys: ["petsAllowed"], kind: "other" },
  { name: "흡연", keys: ["smokingAllowed"], kind: "other" },
  { name: "주차", keys: ["parking"], kind: "other" },
  { name: "성별 정책", keys: ["gender"], kind: "other" },
  { name: "인원", keys: ["minCapacity"], kind: "number" },
  { name: "침실 수", keys: ["minBedrooms"], kind: "number" },
  { name: "입주일", keys: ["moveInDate"], kind: "number" },
  { name: "거주 기간", keys: ["stayMonths"], kind: "number" },
  { name: "정렬", keys: ["sort"], kind: "other" },
];

const norm = (v: unknown): string => {
  if (v == null) return "";
  if (Array.isArray(v)) return v.length ? JSON.stringify([...v].sort()) : "";
  return JSON.stringify(v);
};
const fieldValue = (c: NlCriteria, keys: (keyof NlCriteria)[]) =>
  keys.map((k) => norm(c[k])).join("|").replace(/^\|+$/, "");
const present = (s: string) => s !== "" && !/^\|+$/.test(s);

type ErrorType = "지역 해석 오류" | "숫자 범위 오류" | "조건 누락" | "없는 조건을 지어냄" | "값 해석 오류(기타)";

function classify(kind: string, gold: string, pred: string): ErrorType {
  if (present(gold) && !present(pred)) return "조건 누락";
  if (!present(gold) && present(pred)) return "없는 조건을 지어냄";
  if (kind === "region") return "지역 해석 오류";
  if (kind === "number") return "숫자 범위 오류";
  return "값 해석 오류(기타)";
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

function toHttpParams(c: NlCriteria): string {
  const q = toSearchQuery(c) as Record<string, unknown>;
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v == null) continue;
    p.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  p.set("take", "50");
  return p.toString();
}
async function searchIds(api: string, c: NlCriteria): Promise<string> {
  const res = await fetch(`${api}/rooms?${toHttpParams(c)}`);
  const j: any = await res.json();
  return JSON.stringify((j.items ?? []).map((r: any) => r.id).sort());
}

async function main() {
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, "queries.json"), "utf8"));
  const queries: EvalQuery[] = data.queries;
  const today: string = data.referenceDate;
  const oracle = flag("oracle");
  const runs = Number(arg("runs") ?? 1);
  const api = arg("api");
  if (arg("model")) process.env.NL_SEARCH_MODEL = arg("model");

  if (!oracle && !process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY가 없어 평가를 실행하지 않습니다. (수치를 임의로 만들지 않음)\n  - 키를 설정하거나 --oracle 로 정답/러너만 점검하세요.");
    process.exit(2);
  }

  const knownNeighborhoods = new Set(["성수동", "연남동", "합정동", "역삼동", "서교동", "망원동", "잠실동", "한남동"]);
  const service = new NlSearchService({ room: { findMany: async () => [] } } as any);

  const rows: any[] = [];
  for (let run = 0; run < runs; run++) {
    for (const q of queries) {
      let criteria: NlCriteria;
      let dropped: any[] = [];
      let fallback: string | null = null;
      let latencyMs = 0;
      let usage: any = null;
      if (oracle) {
        const s = sanitizeCriteria(
          // 정답을 LLM 출력 모양(null/[] 채움)으로 되돌려 서버 검증을 통과시킨다.
          { district: null, neighborhood: null, minRent: null, maxRent: null, rentalUnits: [], buildingTypes: [], sharedFacilities: [], amenities: [], petsAllowed: null, smokingAllowed: null, parking: null, gender: null, minCapacity: null, minBedrooms: null, moveInDate: null, stayMonths: null, sort: null, ...q.gold },
          { today, knownNeighborhoods },
        );
        criteria = s.criteria;
        dropped = s.dropped;
      } else {
        const r = await service.parse(q.query, { today, neighborhoods: knownNeighborhoods });
        criteria = r.criteria;
        dropped = r.dropped;
        fallback = r.fallback?.reason ?? null;
        latencyMs = r.latencyMs;
        usage = r.usage;
      }

      const diffs = FIELDS.map((f) => {
        const g = fieldValue(q.gold, f.keys);
        const p = fieldValue(criteria, f.keys);
        return { field: f.name, gold: g, pred: p, ok: g === p, type: g === p ? null : classify(f.kind, g, p) };
      });
      const row: any = { run, id: q.id, tier: q.tier, query: q.query, gold: q.gold, pred: criteria, dropped, fallback, latencyMs, usage, diffs, exact: diffs.every((d) => d.ok) && !fallback };
      if (api) {
        try {
          row.resultSetMatch = (await searchIds(api, q.gold)) === (await searchIds(api, criteria));
        } catch (e) {
          row.resultSetMatch = null;
        }
      }
      rows.push(row);
      process.stdout.write(row.exact ? "." : "x");
    }
  }
  process.stdout.write("\n");

  // ── 집계 ──
  const n = rows.length;
  const pct = (a: number, b: number) => (b ? (100 * a) / b : 0);
  const exactCount = rows.filter((r) => r.exact).length;
  const perField = FIELDS.map((f) => {
    const ds = rows.map((r) => r.diffs.find((d: any) => d.field === f.name));
    const goldPresent = ds.filter((d) => present(d.gold));
    const predPresent = ds.filter((d) => present(d.pred));
    return {
      field: f.name,
      accuracy: pct(ds.filter((d) => d.ok).length, n),
      goldCount: goldPresent.length / runs,
      recall: goldPresent.length ? pct(goldPresent.filter((d) => d.ok).length, goldPresent.length) : null,
      precision: predPresent.length ? pct(predPresent.filter((d) => d.ok).length, predPresent.length) : null,
    };
  });
  const byTier = (["easy", "complex", "vague"] as Tier[]).map((t) => {
    const rs = rows.filter((r) => r.tier === t);
    return { tier: t, n: rs.length / runs, exact: pct(rs.filter((r) => r.exact).length, rs.length) };
  });
  const errCount: Record<string, number> = {};
  for (const r of rows) for (const d of r.diffs) if (d.type) errCount[d.type] = (errCount[d.type] ?? 0) + 1;
  const lat = rows.map((r) => r.latencyMs).sort((a, b) => a - b);
  const cost = rows.map((r) => r.usage?.costUsd ?? 0);
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const summary = {
    model: oracle ? "oracle" : process.env.NL_SEARCH_MODEL || "claude-haiku-5-5",
    referenceDate: today,
    queries: queries.length,
    runs,
    exactMatchRate: pct(exactCount, n),
    byTier,
    perField,
    errorTypes: errCount,
    fallbackCount: rows.filter((r) => r.fallback).length,
    droppedItems: sum(rows.map((r) => r.dropped.length)),
    latencyMs: { avg: sum(lat) / n, p50: lat[Math.floor(n * 0.5)], p95: lat[Math.min(n - 1, Math.floor(n * 0.95))], max: lat[n - 1] },
    costUsdPerQuery: sum(cost) / n,
    tokensPerQuery: { input: sum(rows.map((r) => r.usage?.inputTokens ?? 0)) / n, output: sum(rows.map((r) => r.usage?.outputTokens ?? 0)) / n },
    resultSetMatchRate: api ? pct(rows.filter((r) => r.resultSetMatch).length, rows.filter((r) => r.resultSetMatch != null).length) : null,
  };

  const outDir = path.join(__dirname, "results");
  fs.mkdirSync(outDir, { recursive: true });
  const name = arg("out") ?? `${summary.model}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify({ summary, rows }, null, 2));

  console.log(`\n모델: ${summary.model}  질의 ${queries.length}개 × ${runs}회`);
  console.log(`질의 전체 일치율: ${summary.exactMatchRate.toFixed(1)}% (${exactCount}/${n})`);
  console.table(byTier.map((t) => ({ 구분: t.tier, 질의수: t.n, 전체일치율: t.exact.toFixed(1) + "%" })));
  console.table(perField.map((f) => ({ 항목: f.field, "정확도(전체)": f.accuracy.toFixed(1) + "%", 정답있는질의: f.goldCount, "재현율": f.recall == null ? "-" : f.recall.toFixed(1) + "%", "정밀도": f.precision == null ? "-" : f.precision.toFixed(1) + "%" })));
  console.log("오류 유형:", errCount);
  console.log(`폴백 ${summary.fallbackCount}건, 서버가 버린 항목 ${summary.droppedItems}개`);
  console.log(`지연(ms): avg ${summary.latencyMs.avg.toFixed(0)} / p50 ${summary.latencyMs.p50} / p95 ${summary.latencyMs.p95}  비용/질의: $${summary.costUsdPerQuery.toFixed(6)}`);
  if (api) console.log(`결과 집합 일치율: ${summary.resultSetMatchRate?.toFixed(1)}%`);
  console.log(`\n틀린 질의:`);
  for (const r of rows.filter((x) => !x.exact)) {
    console.log(`  #${r.id} ${r.query}${r.fallback ? `  [폴백:${r.fallback}]` : ""}`);
    for (const d of r.diffs.filter((x: any) => !x.ok)) console.log(`      ${d.field}: 정답=${d.gold || "(없음)"}  예측=${d.pred || "(없음)"}  → ${d.type}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
