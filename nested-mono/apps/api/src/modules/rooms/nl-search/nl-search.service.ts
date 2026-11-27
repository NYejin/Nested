import { Injectable, Logger } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { PrismaService } from "../../../prisma/prisma.service";
import {
  LlmOutputSchema,
  REGION_GAZETTEER,
  sanitizeCriteria,
  type DroppedField,
  type NlCriteria,
} from "./nl-search.criteria";

/** $/1M tokens (프롬프트 100K 이하 기준). 모델을 바꾸면 여기에 단가를 추가한다. */
const PRICING_USD_PER_MTOK: Record<string, { input: number; output: number }> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-opus-5-5": { input: 4, output: 20 },
};

export const MAX_QUERY_LENGTH = 200;

export interface NlParseResult {
  criteria: NlCriteria;
  dropped: DroppedField[];
  /** LLM 해석을 못 써서 키워드 검색(q)으로 돌아갔다면 사유. */
  fallback: { reason: string } | null;
  model: string | null;
  latencyMs: number;
  usage: { inputTokens: number; outputTokens: number; costUsd: number } | null;
}

export function todayInSeoul(now = new Date()): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul" }).format(now);
}

const STATIC_NEIGHBORHOODS = [
  "역삼동", "삼성동", "논현동", "청담동", "압구정동", "대치동", "서초동", "반포동", "방배동",
  "잠실동", "석촌동", "가락동", "문정동", "서교동", "합정동", "망원동", "연남동", "상수동",
  "상암동", "공덕동", "성수동", "왕십리", "행당동", "이태원동", "한남동", "용산동", "여의도동",
  "영등포동", "당산동", "문래동", "혜화동", "신림동", "봉천동", "구로동", "가산동", "신도림동",
  "마곡동", "화곡동", "발산동", "정자동", "서현동", "백현동", "판교동", "창천동", "화양동",
  "목동", "노량진동",
];

function buildSystemPrompt(today: string): string {
  const gazetteer = Object.entries(REGION_GAZETTEER)
    .map(([district, places]) => `- ${district}: ${places.join(", ")}`)
    .join("\n");
  return `당신은 숙소 검색 서비스(Nested)의 질의 해석기입니다. 사용자의 한국어 검색 문장을 아래 JSON 스키마의 검색 조건으로 바꿉니다.
SQL이나 쿼리문은 만들지 않습니다. 스키마에 있는 필드만 채웁니다.

기준 날짜(오늘, KST): ${today}

## 절대 규칙
1. 사용자가 말한 조건만 채웁니다. 말하지 않은 조건을 추측해서 만들지 않습니다. 값이 없으면 null(배열은 [])입니다.
2. 모호한 표현은 조건으로 바꾸지 않습니다: "조용한", "넓은", "깨끗한", "역 근처", "교통 좋은", "신축", "채광 좋은" 등 → 아무것도 채우지 않습니다.
   예외: "저렴한/싼/가성비" → sort="price_asc" (월세 상한을 지어내지 않음). "바로/당장/즉시 입주" → moveInDate=오늘.
3. 서비스에 없는 항목(보증금, 층수, 면적, 반려동물 불가, 금연 등)은 무시합니다.
4. 설명 없이 스키마에 맞는 JSON만 출력합니다.

## 필드 해석 기준
- district: 아래 "서비스 지역" 구/시 이름 하나. 지명·역·상권을 그 구로 바꿉니다. 서비스 지역이 아니거나(예: 노원구, 수원 팔달구) 구를 알 수 없으면 null.
  사용자가 구 이름을 말했으면 그 구. 역·상권 표현("강남역 근처", "홍대 쪽")은 아래 참고표의 구로 바꾸되, 동(洞)으로 좁히지 않습니다.
- neighborhood: 사용자가 동 이름을 직접 말했을 때만("연남동", "성수동"). 이 경우 district는 사용자가 구도 말했을 때만 채우고 아니면 null입니다. 역·상권 이름("성수 쪽", "홍대")으로 동을 추측하지 않고 district로 처리합니다.
- minRent/maxRent: 원 단위 정수. 숫자만 말하면 만원 단위입니다("월 80" = 800000, "월세 60~90" = 600000~900000).
  "80 이하/까지/미만" → maxRent=800000. "60 이상" → minRent=600000. "70만원대" → minRent=700000, maxRent=799999.
  보증금 금액은 월세가 아닙니다.
- rentalUnits: WHOLE(집/방 전체를 혼자·함께 통째로: 독채, 전체, 통째로), PRIVATE_ROOM(공유 공간이 있는 개인 방), BED(다인실의 침대 하나·도미토리).
- buildingTypes: STUDIO(원룸·스튜디오), APARTMENT(아파트), OFFICETEL(오피스텔), HOUSE(주택·빌라·단독). "원룸"은 STUDIO입니다.
- minBedrooms: "투룸"=2, "쓰리룸"=3, "방 N개 이상". minCapacity: "N명이 같이"/"둘이" 처럼 함께 지낼 총 인원("혼자"는 null).
- petsAllowed/smokingAllowed/parking: 가능·필요하다고 했을 때만 true, 아니면 null. (주차 필요, 반려동물 가능, 흡연 가능)
- gender: 여성 전용=FEMALE_ONLY, 남성 전용=MALE_ONLY, 그 외 null.
- amenities: 에어컨=aircon, 세탁기/세탁=laundry, 와이파이=wifi, 책상=desk, 엘리베이터=elevator, 헬스장=gym, 옥상=rooftop, 정원=garden, 택배함=parcel_locker, 주방=kitchen, 주차=parking 등 키가 있는 것만.
  주차는 amenities가 아니라 parking=true로 표현합니다.
- sharedFacilities: 공용 화장실/주방/거실/세탁실/현관을 공유한다고 명시한 경우만.
- moveInDate: YYYY-MM-DD. "N월 입주"는 그 달 1일. 이미 지난 달이면 내년. "다음 달"=다음 달 1일. 연도 없는 날짜는 오늘 이후 가장 가까운 날.
- stayMonths: "N개월 살 예정"처럼 거주 기간. 입주 시기가 같이 있을 때만 의미가 있습니다("1년"=12).
- sort: "저렴한 순"→price_asc, "비싼 순"→price_desc, "평점 높은"→rating, "입주 빠른"→newest. 말하지 않으면 null.

## 서비스 지역과 지명 참고표 (구 → 대표 지명/역/상권)
${gazetteer}

사용자 문장에 위 표에 없는 지역(예: 노원, 강동, 은평)이 나오면 district=null 입니다.`;
}

@Injectable()
export class NlSearchService {
  private readonly logger = new Logger(NlSearchService.name);
  private client: Anthropic | null = null;
  private neighborhoods: { at: number; set: Set<string> } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private get model(): string {
    return process.env.NL_SEARCH_MODEL || "claude-haiku-5-5";
  }

  private get timeoutMs(): number {
    const n = Number(process.env.NL_SEARCH_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? n : 8000;
  }

  private getClient(): Anthropic | null {
    if (!process.env.ANTHROPIC_API_KEY) return null;
    // maxRetries 0: 실패는 재시도하지 않고 바로 키워드 검색으로 돌린다 (지연 상한 = timeout).
    this.client ??= new Anthropic({ maxRetries: 0 });
    return this.client;
  }

  async knownNeighborhoods(): Promise<Set<string>> {
    const now = Date.now();
    if (this.neighborhoods && now - this.neighborhoods.at < 10 * 60_000) return this.neighborhoods.set;
    const set = new Set<string>(STATIC_NEIGHBORHOODS);
    try {
      const rows = await this.prisma.room.findMany({
        where: { published: true, neighborhood: { not: null } },
        distinct: ["neighborhood"],
        select: { neighborhood: true },
      });
      rows.forEach((r) => r.neighborhood && set.add(r.neighborhood));
    } catch (err) {
      this.logger.warn(`neighborhood lookup failed: ${(err as Error).message}`);
    }
    this.neighborhoods = { at: now, set };
    return set;
  }

  /** 자연어 → 검증된 검색 조건. 실패하면 키워드 검색 조건(q)으로 돌아간다. */
  async parse(
    text: string,
    opts: { today?: string; neighborhoods?: ReadonlySet<string> } = {},
  ): Promise<NlParseResult> {
    const started = Date.now();
    const query = text.trim().slice(0, MAX_QUERY_LENGTH);
    const today = opts.today ?? todayInSeoul();
    const keyword = (reason: string, usage: NlParseResult["usage"] = null): NlParseResult => ({
      criteria: { q: query },
      dropped: [],
      fallback: { reason },
      model: null,
      latencyMs: Date.now() - started,
      usage,
    });

    const client = this.getClient();
    if (!client) return keyword("no_api_key");

    try {
      const response = await client.messages.parse(
        {
          model: this.model,
          max_tokens: 2048,
          // 추출 작업이라 깊은 추론이 필요 없다. 지연·비용을 줄이려고 effort를 낮춘다.
          output_config: { effort: "low", format: zodOutputFormat(LlmOutputSchema) },
          system: buildSystemPrompt(today),
          messages: [{ role: "user", content: query }],
        },
        { timeout: this.timeoutMs },
      );

      const price = PRICING_USD_PER_MTOK[this.model];
      const inputTokens = response.usage.input_tokens;
      const outputTokens = response.usage.output_tokens;
      const usage = {
        inputTokens,
        outputTokens,
        costUsd: price ? (inputTokens * price.input + outputTokens * price.output) / 1_000_000 : 0,
      };

      if (response.stop_reason === "refusal") return keyword("llm_refusal", usage);
      if (!response.parsed_output) return keyword(`unparsable_output(${response.stop_reason})`, usage);

      const { criteria, dropped } = sanitizeCriteria(response.parsed_output, {
        today,
        knownNeighborhoods: opts.neighborhoods ?? (await this.knownNeighborhoods()),
      });
      return {
        criteria,
        dropped,
        fallback: null,
        model: this.model,
        latencyMs: Date.now() - started,
        usage,
      };
    } catch (err) {
      const e = err as { name?: string; status?: number; message?: string };
      const reason =
        e?.name === "APIConnectionTimeoutError" || /timed? ?out/i.test(e?.message ?? "")
          ? "timeout"
          : e?.status
            ? `llm_http_${e.status}`
            : "llm_error";
      this.logger.warn(`NL search fell back to keyword (${reason}): ${e?.message}`);
      return keyword(reason);
    }
  }

}
