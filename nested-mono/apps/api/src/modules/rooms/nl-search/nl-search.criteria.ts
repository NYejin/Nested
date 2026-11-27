import { z } from "zod/v4";
import type { RoomSearchQuery } from "../rooms.service";

/**
 * 자연어 숙소 검색 — 검색 조건 스키마, 서버 검증, 기존 검색 쿼리로의 변환.
 *
 * 원칙
 *  - LLM은 SQL/쿼리를 만들지 않는다. 아래 `LlmOutputSchema` 모양의 JSON만 낸다.
 *  - LLM 출력은 신뢰하지 않는다. `sanitizeCriteria`가 항목 단위로 검증하고,
 *    실패한 항목만 버리고(dropped에 사유 기록) 나머지로 검색한다.
 *  - 값의 형태/범위는 현재 GET /rooms 가 실제로 받는 항목과 맞춘다
 *    (rooms.controller.ts `search`, rooms.service.ts `RoomSearchQuery`).
 */

// ── 허용 값 (rooms.controller.ts 와 동일하게 유지) ───────────────────────
export const RENTAL_UNITS = ["WHOLE", "PRIVATE_ROOM", "BED"] as const;
export const BUILDING_TYPES = ["STUDIO", "APARTMENT", "OFFICETEL", "HOUSE"] as const;
export const SHARED_FACILITIES = [
  "BATHROOM",
  "KITCHEN",
  "LIVING_ROOM",
  "LAUNDRY_ROOM",
  "ENTRANCE",
] as const;
export const AMENITY_KEYS = [
  "wifi",
  "laundry",
  "aircon",
  "desk",
  "weekly_cleaning",
  "gym",
  "rooftop",
  "garden",
  "parcel_locker",
  "elevator",
  "step_free_access",
  "kitchen",
  "parking",
] as const;
export const GENDERS = ["ANY", "MALE_ONLY", "FEMALE_ONLY"] as const;
export const SORTS = ["price_asc", "price_desc", "rating", "newest"] as const;

/** 서비스 지역. 프런트 lib/seoul.ts 의 DISTRICT_OPTIONS.value 와 같은 값. */
export const SERVICE_DISTRICTS = [
  // 서울
  "강남구", "서초구", "송파구", "마포구", "성동구", "용산구",
  "영등포구", "종로구", "관악구", "구로구", "강서구",
  // 경기
  "분당구", "영통구", "수지구", "일산동구", "광명시", "동안구", "하남시", "부천시",
  // 인천
  "연수구", "부평구", "남동구", "계양구", "미추홀구", "서구",
] as const;

/**
 * 지역 표현 → 구 매핑 참고표 (프롬프트에 주입).
 * LLM이 지명/역/상권을 "서비스 지역 구" 하나로 정하도록 돕는 용도이며,
 * 최종 값은 항상 SERVICE_DISTRICTS 로 서버가 다시 검증한다.
 * 동(洞) 단위는 사용자가 동 이름을 직접 말했을 때만 쓴다 — 역/상권은 구 경계를
 * 넘나들기 때문에 동으로 좁히면 근처 매물을 놓친다.
 */
export const REGION_GAZETTEER: Record<string, string[]> = {
  강남구: ["강남역", "역삼", "선릉", "삼성동", "코엑스", "압구정", "청담", "논현", "대치", "학동", "신논현", "도곡", "양재(일부)"],
  서초구: ["서초", "교대", "방배", "반포", "잠원", "고속터미널", "양재", "사당(일부)"],
  송파구: ["잠실", "석촌", "송파", "가락", "문정", "방이", "천호(일부)"],
  마포구: ["홍대", "홍대입구", "합정", "망원", "연남", "상수", "공덕", "상암", "마포"],
  성동구: ["성수", "뚝섬", "왕십리", "서울숲", "행당", "금호"],
  용산구: ["이태원", "한남", "용산역", "삼각지", "해방촌", "숙대입구"],
  영등포구: ["여의도", "영등포", "당산", "문래"],
  종로구: ["종로", "혜화", "대학로", "광화문", "경복궁", "안국"],
  관악구: ["신림", "서울대입구", "낙성대", "봉천"],
  구로구: ["구로디지털단지", "구디", "가산(금천구와 인접, 서비스상 구로구)", "신도림"],
  강서구: ["마곡", "발산", "화곡", "김포공항"],
  분당구: ["판교", "분당", "정자", "서현", "미금"],
  영통구: ["광교", "수원 영통"],
  수지구: ["수지", "용인 수지"],
  일산동구: ["일산", "고양"],
  광명시: ["광명"],
  동안구: ["평촌", "안양"],
  하남시: ["미사", "하남"],
  부천시: ["부천", "중동", "상동"],
  연수구: ["송도", "연수"],
  부평구: ["부평"],
  남동구: ["구월동", "인천시청"],
  계양구: ["계양"],
  미추홀구: ["주안", "학익", "미추홀"],
  서구: ["청라", "검단", "인천 서구"],
};

// ── LLM 출력 스키마 ─────────────────────────────────────────────────────
// 제약(min/max)은 두지 않는다. 범위 검증은 서버(sanitizeCriteria)의 몫이다.
export const LlmOutputSchema = z.object({
  district: z.string().nullable(),
  neighborhood: z.string().nullable(),
  minRent: z.number().nullable(),
  maxRent: z.number().nullable(),
  rentalUnits: z.array(z.enum(RENTAL_UNITS)),
  buildingTypes: z.array(z.enum(BUILDING_TYPES)),
  sharedFacilities: z.array(z.enum(SHARED_FACILITIES)),
  amenities: z.array(z.enum(AMENITY_KEYS)),
  petsAllowed: z.boolean().nullable(),
  smokingAllowed: z.boolean().nullable(),
  parking: z.boolean().nullable(),
  gender: z.enum(GENDERS).nullable(),
  minCapacity: z.number().nullable(),
  minBedrooms: z.number().nullable(),
  moveInDate: z.string().nullable(),
  stayMonths: z.number().nullable(),
  sort: z.enum(SORTS).nullable(),
});
export type LlmOutput = z.infer<typeof LlmOutputSchema>;

// ── 검증된 검색 조건 ────────────────────────────────────────────────────
export interface NlCriteria {
  district?: string;
  /** 동 이름. GET /rooms 의 region 파라미터로 전달된다. */
  neighborhood?: string;
  minRent?: number;
  maxRent?: number;
  rentalUnits?: string[];
  buildingTypes?: string[];
  sharedFacilities?: string[];
  amenities?: string[];
  petsAllowed?: true;
  smokingAllowed?: true;
  parking?: true;
  gender?: "MALE_ONLY" | "FEMALE_ONLY";
  minCapacity?: number;
  minBedrooms?: number;
  /** YYYY-MM-DD. 이 날짜까지 입주 가능한 숙소(availableFrom <= 값). */
  moveInDate?: string;
  /** 거주 개월 수. moveInDate가 있을 때만 유효 (체크인/체크아웃 창으로 변환). */
  stayMonths?: number;
  sort?: (typeof SORTS)[number];
  /** 키워드 검색 폴백일 때만 사용. */
  q?: string;
}

export interface DroppedField {
  field: string;
  value: unknown;
  reason: string;
}

export interface SanitizeContext {
  /** 기준 날짜 (YYYY-MM-DD, KST). 입주일 범위 검증에 사용. */
  today: string;
  /** 허용되는 동 이름. 비어 있으면 동 조건은 항상 버린다. */
  knownNeighborhoods: ReadonlySet<string>;
}

const RENT_MIN = 50_000;
const RENT_MAX = 10_000_000;

function isoOk(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function dayDiff(a: string, b: string): number {
  return Math.round(
    (new Date(`${a}T00:00:00Z`).getTime() - new Date(`${b}T00:00:00Z`).getTime()) / 86_400_000,
  );
}

function uniqueAllowed(values: unknown, allowed: readonly string[]): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((v): v is string => typeof v === "string" && allowed.includes(v)))];
}

/**
 * LLM이 낸 값을 항목별로 검증한다. 어떤 입력이 와도 throw 하지 않는다.
 * 통과한 항목만 criteria 에 담고, 버린 항목은 dropped 에 사유와 함께 남긴다.
 */
export function sanitizeCriteria(
  raw: unknown,
  ctx: SanitizeContext,
): { criteria: NlCriteria; dropped: DroppedField[] } {
  const criteria: NlCriteria = {};
  const dropped: DroppedField[] = [];
  const drop = (field: string, value: unknown, reason: string) =>
    dropped.push({ field, value, reason });

  const r: Record<string, unknown> =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  // 지역 — 서비스 지역 목록에 있는 구만 통과. 목록 밖이면 버린다(다른 구로 바꿔치기하지 않음).
  if (r.district != null && r.district !== "") {
    if (typeof r.district === "string" && (SERVICE_DISTRICTS as readonly string[]).includes(r.district.trim())) {
      criteria.district = r.district.trim();
    } else {
      drop("district", r.district, "서비스 지역이 아닙니다");
    }
  }
  if (r.neighborhood != null && r.neighborhood !== "") {
    if (typeof r.neighborhood === "string" && ctx.knownNeighborhoods.has(r.neighborhood.trim())) {
      criteria.neighborhood = r.neighborhood.trim();
    } else {
      drop("neighborhood", r.neighborhood, "등록된 동이 아닙니다");
    }
  }

  // 월세 (원 단위 정수)
  const rentField = (name: "minRent" | "maxRent"): number | undefined => {
    const v = r[name];
    if (v == null) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v)) {
      drop(name, v, "숫자가 아닙니다");
      return undefined;
    }
    const n = Math.round(v);
    if (n < RENT_MIN || n > RENT_MAX) {
      drop(name, v, `허용 범위(${RENT_MIN}~${RENT_MAX}원) 밖입니다`);
      return undefined;
    }
    return n;
  };
  const minRent = rentField("minRent");
  const maxRent = rentField("maxRent");
  if (minRent != null && maxRent != null && minRent > maxRent) {
    drop("minRent", minRent, "최소 월세가 최대 월세보다 큽니다");
    drop("maxRent", maxRent, "최소 월세가 최대 월세보다 큽니다");
  } else {
    if (minRent != null) criteria.minRent = minRent;
    if (maxRent != null) criteria.maxRent = maxRent;
  }

  // enum 배열 — 허용 값만 남기고, 걸러진 값은 기록
  const enumArray = (name: keyof NlCriteria, allowed: readonly string[]) => {
    const v = r[name as string];
    if (v == null) return;
    if (!Array.isArray(v)) return drop(name, v, "배열이 아닙니다");
    const ok = uniqueAllowed(v, allowed);
    const bad = v.filter((x) => !ok.includes(x as string));
    if (bad.length) drop(name, bad, "허용되지 않는 값입니다");
    if (ok.length) (criteria as any)[name] = ok;
  };
  enumArray("rentalUnits", RENTAL_UNITS);
  enumArray("buildingTypes", BUILDING_TYPES);
  enumArray("sharedFacilities", SHARED_FACILITIES);
  enumArray("amenities", AMENITY_KEYS);

  // 불리언 — 검색 API는 true 만 필터로 지원한다 (false/null 은 "조건 없음").
  for (const name of ["petsAllowed", "smokingAllowed", "parking"] as const) {
    const v = r[name];
    if (v === true) criteria[name] = true;
    else if (v === false) drop(name, v, "검색 API는 '가능' 조건만 지원합니다 (불가/없음 필터 없음)");
    else if (v != null) drop(name, v, "불리언이 아닙니다");
  }

  if (r.gender != null) {
    if (r.gender === "MALE_ONLY" || r.gender === "FEMALE_ONLY") criteria.gender = r.gender;
    else if (r.gender !== "ANY") drop("gender", r.gender, "허용되지 않는 값입니다");
  }

  const intField = (name: "minCapacity" | "minBedrooms", max: number) => {
    const v = r[name];
    if (v == null) return;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) {
      return drop(name, v, `1~${max} 사이 정수여야 합니다`);
    }
    criteria[name] = v;
  };
  intField("minCapacity", 20);
  intField("minBedrooms", 10);

  // 입주일 — 형식, 과거 여부, 2년 이내
  if (r.moveInDate != null && r.moveInDate !== "") {
    const v = r.moveInDate;
    if (typeof v !== "string" || !isoOk(v)) drop("moveInDate", v, "YYYY-MM-DD 형식이 아닙니다");
    else if (v < ctx.today) drop("moveInDate", v, "과거 날짜입니다");
    else if (dayDiff(v, ctx.today) > 730) drop("moveInDate", v, "2년 이후 날짜입니다");
    else criteria.moveInDate = v;
  }

  if (r.stayMonths != null) {
    const v = r.stayMonths;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 24) {
      drop("stayMonths", v, "1~24 사이 정수여야 합니다");
    } else if (!criteria.moveInDate) {
      drop("stayMonths", v, "거주 기간은 입주일과 함께일 때만 적용할 수 있습니다");
    } else {
      criteria.stayMonths = v;
    }
  }

  if (r.sort != null) {
    if (typeof r.sort === "string" && (SORTS as readonly string[]).includes(r.sort)) {
      criteria.sort = r.sort as NlCriteria["sort"];
    } else if (r.sort !== "recommended") {
      drop("sort", r.sort, "허용되지 않는 값입니다");
    }
  }

  return { criteria, dropped };
}

/** UTC 기준 N개월 뒤 날짜 (말일 보정). */
export function addMonthsIso(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

/** 검증된 조건 → 기존 RoomsService.search 가 받는 쿼리. */
export function toSearchQuery(c: NlCriteria): RoomSearchQuery {
  const q: RoomSearchQuery = {};
  if (c.q) q.q = c.q;
  if (c.district) q.district = c.district;
  if (c.neighborhood) q.region = c.neighborhood;
  if (c.minRent != null) q.minRent = c.minRent;
  if (c.maxRent != null) q.maxRent = c.maxRent;
  if (c.rentalUnits?.length) q.rentalUnits = c.rentalUnits;
  if (c.buildingTypes?.length) q.buildingTypes = c.buildingTypes;
  if (c.sharedFacilities?.length) q.sharedFacilities = c.sharedFacilities;
  if (c.amenities?.length) q.amenities = c.amenities;
  if (c.petsAllowed) q.petsAllowed = true;
  if (c.smokingAllowed) q.smokingAllowed = true;
  if (c.parking) q.parking = true;
  if (c.gender) q.gender = c.gender;
  if (c.minCapacity) q.minCapacity = c.minCapacity;
  if (c.minBedrooms) q.minBedrooms = c.minBedrooms;
  if (c.moveInDate && c.stayMonths) {
    // 거주 기간까지 말한 경우 기존 검색의 체크인/체크아웃 창을 쓴다
    // (숙소별 최소 거주 기간·기존 예약 겹침까지 함께 걸러진다).
    q.checkIn = c.moveInDate;
    q.checkOut = addMonthsIso(c.moveInDate, c.stayMonths);
  } else if (c.moveInDate) {
    q.availableFrom = c.moveInDate;
  }
  if (c.sort) q.sort = c.sort;
  return q;
}
