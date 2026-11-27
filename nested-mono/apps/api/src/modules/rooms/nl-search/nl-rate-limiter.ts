/**
 * 단순 메모리 기반 호출 제한. 이 엔드포인트는 호출마다 LLM 비용이 들기 때문에
 * 비로그인도 쓸 수 있는 공개 API로 열어 두되 남용을 막는다.
 *  - IP당 분당 NL_SEARCH_PER_MINUTE (기본 20)
 *  - 서버 전체 하루 NL_SEARCH_DAILY_LIMIT (기본 3000)
 * 인스턴스가 여러 개면 인스턴스별로 적용된다 (Redis 기반으로 바꾸기 전까지의 단순 구현).
 */
export class NlRateLimiter {
  private hits = new Map<string, number[]>();
  private day = new Date().toDateString();
  private dayCount = 0;

  private num(name: string, fallback: number) {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  allow(key: string, now = Date.now()): boolean {
    const today = new Date(now).toDateString();
    if (today !== this.day) {
      this.day = today;
      this.dayCount = 0;
    }
    if (this.dayCount >= this.num("NL_SEARCH_DAILY_LIMIT", 3000)) return false;

    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= this.num("NL_SEARCH_PER_MINUTE", 20)) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    this.dayCount++;
    if (this.hits.size > 5000) {
      for (const [k, v] of this.hits) if (!v.some((t) => now - t < 60_000)) this.hits.delete(k);
    }
    return true;
  }
}
