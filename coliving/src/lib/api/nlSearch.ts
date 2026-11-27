// ── 자연어 숙소 검색 ────────────────────────────────────────────────
// POST /rooms/nl-search 가 문장을 "서버가 검증한 검색 조건"으로 바꿔 준다.
// 실제 검색은 기존 필터 경로(SearchParams → URL → GET /rooms)를 그대로 쓴다.

import { USE_REAL_API } from "./config";
import { api } from "./client";
import { DEFAULT_FILTERS } from "@/features/search/schema";
import type {
  AmenityKey,
  BuildingType,
  GenderPolicy,
  RentalUnit,
  SearchParams,
  SharedFacility,
  SortKey,
} from "@/lib/types";

/** 서버가 돌려주는 검증된 조건 (백엔드 검색 파라미터 이름 그대로). */
export interface NlCriteria {
  district?: string;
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
  moveInDate?: string;
  stayMonths?: number;
  sort?: string;
  q?: string;
}

export interface NlSearchResponse {
  criteria: NlCriteria;
  dropped: { field: string; value: unknown; reason: string }[];
  fallback: { reason: string } | null;
  latencyMs: number;
  total: number;
}

/** 자연어 해석 호출. 실패/데모 모드면 키워드 검색 조건으로 돌아간다. */
export async function parseNaturalLanguage(query: string): Promise<NlSearchResponse> {
  const keywordOnly = (reason: string): NlSearchResponse => ({
    criteria: { q: query },
    dropped: [],
    fallback: { reason },
    latencyMs: 0,
    total: 0,
  });
  if (!USE_REAL_API) return keywordOnly("demo_mode");
  try {
    // 서버 LLM 타임아웃(8s)보다 약간 길게. 그 이후엔 키워드 검색.
    return await api.post<NlSearchResponse>("/rooms/nl-search", { query }, { timeoutMs: 12000 });
  } catch {
    return keywordOnly("request_failed");
  }
}

export function addMonthsIso(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

/** 검증된 조건 → 기존 검색 화면의 필터 상태. 이전 필터는 새 검색으로 간주해 초기화한다. */
export function criteriaToFilters(c: NlCriteria): SearchParams {
  const f: SearchParams = { ...DEFAULT_FILTERS };
  if (c.q) f.q = c.q;
  if (c.district) f.district = c.district;
  if (c.neighborhood) f.region = c.neighborhood;
  if (c.minRent != null) f.minRent = c.minRent;
  if (c.maxRent != null) f.maxRent = c.maxRent;
  if (c.rentalUnits?.length) f.rentalUnits = c.rentalUnits.map((v) => v.toLowerCase()) as RentalUnit[];
  if (c.buildingTypes?.length) f.buildingTypes = c.buildingTypes.map((v) => v.toLowerCase()) as BuildingType[];
  if (c.sharedFacilities?.length) f.sharedFacilities = c.sharedFacilities.map((v) => v.toLowerCase()) as SharedFacility[];
  if (c.amenities?.length) f.amenities = c.amenities as AmenityKey[];
  if (c.petsAllowed) f.pets = true;
  if (c.smokingAllowed) f.smoking = true;
  if (c.parking) f.parking = true;
  if (c.gender) f.gender = c.gender.toLowerCase() as GenderPolicy;
  if (c.minCapacity) f.minCapacity = c.minCapacity;
  if (c.minBedrooms) f.minBedrooms = c.minBedrooms;
  if (c.moveInDate && c.stayMonths) {
    f.checkIn = c.moveInDate;
    f.checkOut = addMonthsIso(c.moveInDate, c.stayMonths);
  } else if (c.moveInDate) {
    f.availableFrom = c.moveInDate;
  }
  if (c.sort) f.sort = c.sort as SortKey;
  return f;
}
