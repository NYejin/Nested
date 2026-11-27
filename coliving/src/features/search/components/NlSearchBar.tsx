"use client";

import { useState } from "react";

import type { SearchParams } from "@/lib/types";
import {
  BUILDING_TYPE_LABELS,
  GENDER_LABELS,
  RENTAL_UNIT_LABELS,
  SHARED_FACILITY_LABELS,
} from "@/lib/types";
import { getAmenityLabel } from "@/lib/amenities";
import { DISTRICT_OPTIONS } from "@/lib/seoul";
import {
  criteriaToFilters,
  parseNaturalLanguage,
  type NlCriteria,
  type NlSearchResponse,
} from "@/lib/api/nlSearch";
import { RENT_MAX, RENT_MIN } from "../schema";

// 자연어 입력창 + AI 해석 칩.
// 기존 검색창/필터는 그대로 두고, 이 컴포넌트는 `onApply(filters)` 로
// 기존 commit() 경로(URL 갱신 → 기존 검색)만 호출한다.

type Editor =
  | { kind: "select"; value: string; options: { value: string; label: string }[] }
  | { kind: "number"; value: number; unit: string; step?: number }
  | { kind: "date"; value: string }
  | { kind: "text"; value: string };

interface Chip {
  id: string;
  label: string;
  hint?: string;
  editor?: Editor;
  /** 편집 결과를 반영한 새 조건. */
  edit?: (c: NlCriteria, value: string) => NlCriteria;
  remove: (c: NlCriteria) => NlCriteria;
}

const opts = (labels: Record<string, string>, upper = true) =>
  Object.entries(labels).map(([value, label]) => ({
    value: upper ? value.toUpperCase() : value,
    label,
  }));

const man = (won: number) => `${Math.round(won / 1000) / 10}`.replace(/\.0$/, "");

function replaceIn(list: string[] | undefined, from: string, to: string): string[] {
  return [...new Set((list ?? []).map((v) => (v === from ? to : v)))];
}
function without(list: string[] | undefined, v: string): string[] | undefined {
  const next = (list ?? []).filter((x) => x !== v);
  return next.length ? next : undefined;
}

export function buildChips(c: NlCriteria): Chip[] {
  const chips: Chip[] = [];

  if (c.q) {
    chips.push({
      id: "q",
      label: `키워드 “${c.q}”`,
      editor: { kind: "text", value: c.q },
      edit: (x, v) => ({ ...x, q: v.trim() || undefined }),
      remove: (x) => ({ ...x, q: undefined }),
    });
  }
  if (c.district) {
    chips.push({
      id: "district",
      label: DISTRICT_OPTIONS.find((d) => d.value === c.district)?.label ?? c.district,
      editor: {
        kind: "select",
        value: c.district,
        options: DISTRICT_OPTIONS.map((d) => ({ value: d.value, label: d.label })),
      },
      edit: (x, v) => ({ ...x, district: v }),
      remove: (x) => ({ ...x, district: undefined }),
    });
  }
  if (c.neighborhood) {
    chips.push({
      id: "neighborhood",
      label: c.neighborhood,
      editor: { kind: "text", value: c.neighborhood },
      edit: (x, v) => ({ ...x, neighborhood: v.trim() || undefined }),
      remove: (x) => ({ ...x, neighborhood: undefined }),
    });
  }
  if (c.minRent != null) {
    chips.push({
      id: "minRent",
      label: `월세 ${man(c.minRent)}만원 이상`,
      hint: c.minRent <= RENT_MIN ? "기존 월세 필터 범위(50만원~) 이하라 별도 제한 없이 검색돼요" : undefined,
      editor: { kind: "number", value: c.minRent / 10000, unit: "만원" },
      edit: (x, v) => ({ ...x, minRent: Math.round(Number(v) * 10000) || undefined }),
      remove: (x) => ({ ...x, minRent: undefined }),
    });
  }
  if (c.maxRent != null) {
    chips.push({
      id: "maxRent",
      label: `월세 ${man(c.maxRent)}만원 이하`,
      hint: c.maxRent >= RENT_MAX ? "기존 월세 필터 범위(~110만원)를 넘어 상한 없이 검색돼요" : undefined,
      editor: { kind: "number", value: c.maxRent / 10000, unit: "만원" },
      edit: (x, v) => ({ ...x, maxRent: Math.round(Number(v) * 10000) || undefined }),
      remove: (x) => ({ ...x, maxRent: undefined }),
    });
  }
  for (const v of c.rentalUnits ?? []) {
    chips.push({
      id: `rentalUnit:${v}`,
      label: RENTAL_UNIT_LABELS[v.toLowerCase() as keyof typeof RENTAL_UNIT_LABELS] ?? v,
      editor: { kind: "select", value: v, options: opts(RENTAL_UNIT_LABELS) },
      edit: (x, to) => ({ ...x, rentalUnits: replaceIn(x.rentalUnits, v, to) }),
      remove: (x) => ({ ...x, rentalUnits: without(x.rentalUnits, v) }),
    });
  }
  for (const v of c.buildingTypes ?? []) {
    chips.push({
      id: `buildingType:${v}`,
      label: BUILDING_TYPE_LABELS[v.toLowerCase() as keyof typeof BUILDING_TYPE_LABELS] ?? v,
      editor: { kind: "select", value: v, options: opts(BUILDING_TYPE_LABELS) },
      edit: (x, to) => ({ ...x, buildingTypes: replaceIn(x.buildingTypes, v, to) }),
      remove: (x) => ({ ...x, buildingTypes: without(x.buildingTypes, v) }),
    });
  }
  for (const v of c.sharedFacilities ?? []) {
    chips.push({
      id: `shared:${v}`,
      label: `공용 ${SHARED_FACILITY_LABELS[v.toLowerCase() as keyof typeof SHARED_FACILITY_LABELS] ?? v}`,
      remove: (x) => ({ ...x, sharedFacilities: without(x.sharedFacilities, v) }),
    });
  }
  for (const v of c.amenities ?? []) {
    chips.push({
      id: `amenity:${v}`,
      label: getAmenityLabel(v),
      remove: (x) => ({ ...x, amenities: without(x.amenities, v) }),
    });
  }
  if (c.petsAllowed) chips.push({ id: "pets", label: "반려동물 가능", remove: (x) => ({ ...x, petsAllowed: undefined }) });
  if (c.smokingAllowed) chips.push({ id: "smoking", label: "흡연 가능", remove: (x) => ({ ...x, smokingAllowed: undefined }) });
  if (c.parking) chips.push({ id: "parking", label: "주차 가능", remove: (x) => ({ ...x, parking: undefined }) });
  if (c.gender) {
    chips.push({
      id: "gender",
      label: GENDER_LABELS[c.gender.toLowerCase() as keyof typeof GENDER_LABELS],
      editor: {
        kind: "select",
        value: c.gender,
        options: [
          { value: "FEMALE_ONLY", label: GENDER_LABELS.female_only },
          { value: "MALE_ONLY", label: GENDER_LABELS.male_only },
        ],
      },
      edit: (x, v) => ({ ...x, gender: v as NlCriteria["gender"] }),
      remove: (x) => ({ ...x, gender: undefined }),
    });
  }
  if (c.minCapacity) {
    chips.push({
      id: "minCapacity",
      label: `${c.minCapacity}명 이상`,
      editor: { kind: "number", value: c.minCapacity, unit: "명" },
      edit: (x, v) => ({ ...x, minCapacity: Math.round(Number(v)) || undefined }),
      remove: (x) => ({ ...x, minCapacity: undefined }),
    });
  }
  if (c.minBedrooms) {
    chips.push({
      id: "minBedrooms",
      label: `방 ${c.minBedrooms}개 이상`,
      editor: { kind: "number", value: c.minBedrooms, unit: "개" },
      edit: (x, v) => ({ ...x, minBedrooms: Math.round(Number(v)) || undefined }),
      remove: (x) => ({ ...x, minBedrooms: undefined }),
    });
  }
  if (c.moveInDate) {
    chips.push({
      id: "moveInDate",
      label: `${c.moveInDate} 입주`,
      editor: { kind: "date", value: c.moveInDate },
      edit: (x, v) => ({ ...x, moveInDate: v || undefined, stayMonths: v ? x.stayMonths : undefined }),
      // 입주일을 지우면 거주 기간도 의미가 없어져 함께 지운다.
      remove: (x) => ({ ...x, moveInDate: undefined, stayMonths: undefined }),
    });
  }
  if (c.stayMonths) {
    chips.push({
      id: "stayMonths",
      label: `${c.stayMonths}개월 거주`,
      editor: { kind: "number", value: c.stayMonths, unit: "개월" },
      edit: (x, v) => ({ ...x, stayMonths: Math.round(Number(v)) || undefined }),
      remove: (x) => ({ ...x, stayMonths: undefined }),
    });
  }
  if (c.sort) {
    const sortLabels: Record<string, string> = {
      price_asc: "가격 낮은순",
      price_desc: "가격 높은순",
      rating: "평점순",
      newest: "입주 빠른순",
    };
    chips.push({
      id: "sort",
      label: `정렬: ${sortLabels[c.sort] ?? c.sort}`,
      editor: {
        kind: "select",
        value: c.sort,
        options: Object.entries(sortLabels).map(([value, label]) => ({ value, label })),
      },
      edit: (x, v) => ({ ...x, sort: v }),
      remove: (x) => ({ ...x, sort: undefined }),
    });
  }
  return chips;
}

const FALLBACK_TEXT: Record<string, string> = {
  no_api_key: "AI 해석을 사용할 수 없어 키워드로 검색했어요.",
  timeout: "AI 해석이 지연되어 키워드로 검색했어요.",
  request_failed: "AI 해석에 실패해 키워드로 검색했어요.",
  demo_mode: "데모 모드에서는 키워드로 검색해요.",
};

export function NlSearchBar({ onApply }: { onApply: (next: SearchParams) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<NlSearchResponse | null>(null);
  const [criteria, setCriteria] = useState<NlCriteria | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");

  const apply = (next: NlCriteria) => {
    setCriteria(next);
    onApply(criteriaToFilters(next));
  };

  const submit = async () => {
    const query = text.trim();
    if (!query || busy) return;
    setBusy(true);
    setEditing(null);
    const res = await parseNaturalLanguage(query);
    setBusy(false);
    setResult(res);
    apply(res.criteria);
  };

  const chips = criteria ? buildChips(criteria) : [];

  return (
    <div className="nl-search" data-testid="nl-search">
      <form
        className="card nl-search-field"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <span className="nl-search-badge" aria-hidden="true">AI</span>
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={200}
          placeholder="예) 강남역 근처 반려동물 되는 월 80 이하 원룸, 12월 입주"
          aria-label="자연어로 숙소 검색"
          className="search-query-input"
        />
        <button type="submit" className="btn btn-ghost press" disabled={busy || !text.trim()}>
          {busy ? "해석 중…" : "AI로 찾기"}
        </button>
      </form>

      {criteria && (
        <div className="nl-search-result" role="status" aria-live="polite">
          {result?.fallback ? (
            <p className="nl-search-note">
              {FALLBACK_TEXT[result.fallback.reason] ?? "키워드로 검색했어요."}
            </p>
          ) : (
            <p className="nl-search-note">
              AI가 이렇게 이해했어요. 틀린 조건은 ×로 지우거나 눌러서 고칠 수 있어요.
            </p>
          )}

          {chips.length > 0 && (
            <div className="nl-chips">
              {chips.map((chip) => (
                <span key={chip.id} className="chip nl-chip" title={chip.hint}>
                  {editing === chip.id && chip.editor && chip.edit ? (
                    <form
                      className="nl-chip-editor"
                      onSubmit={(e) => {
                        e.preventDefault();
                        apply(chip.edit!(criteria, draft));
                        setEditing(null);
                      }}
                    >
                      {chip.editor.kind === "select" ? (
                        <select
                          autoFocus
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          aria-label={`${chip.label} 수정`}
                        >
                          {chip.editor.options.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          autoFocus
                          type={chip.editor.kind === "number" ? "number" : chip.editor.kind === "date" ? "date" : "text"}
                          min={chip.editor.kind === "number" ? 1 : undefined}
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          aria-label={`${chip.label} 수정`}
                        />
                      )}
                      {chip.editor.kind === "number" && <span>{chip.editor.unit}</span>}
                      <button type="submit" className="nl-chip-btn" aria-label="수정 적용">✓</button>
                      <button type="button" className="nl-chip-btn" aria-label="수정 취소" onClick={() => setEditing(null)}>
                        ↩
                      </button>
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="nl-chip-label"
                        disabled={!chip.editor}
                        onClick={() => {
                          if (!chip.editor) return;
                          setDraft(String(chip.editor.value));
                          setEditing(chip.id);
                        }}
                      >
                        {chip.label}
                        {chip.hint ? " ⚠" : ""}
                      </button>
                      <button
                        type="button"
                        className="nl-chip-btn"
                        aria-label={`${chip.label} 삭제`}
                        onClick={() => apply(chip.remove(criteria))}
                      >
                        ×
                      </button>
                    </>
                  )}
                </span>
              ))}
            </div>
          )}

          {(result?.dropped.length ?? 0) > 0 && (
            <p className="nl-search-note nl-search-dropped">
              적용하지 못한 조건: {result!.dropped.map((d) => `${d.field}(${d.reason})`).join(", ")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
