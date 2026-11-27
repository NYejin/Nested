import { addMonthsIso, sanitizeCriteria, toSearchQuery } from "../nl-search.criteria";

const ctx = { today: "2026-11-18", knownNeighborhoods: new Set(["연남동", "성수동"]) };
const empty = {
  district: null, neighborhood: null, minRent: null, maxRent: null, rentalUnits: [],
  buildingTypes: [], sharedFacilities: [], amenities: [], petsAllowed: null,
  smokingAllowed: null, parking: null, gender: null, minCapacity: null, minBedrooms: null,
  moveInDate: null, stayMonths: null, sort: null,
};

describe("sanitizeCriteria", () => {
  it("passes valid fields and keeps nothing for empty input", () => {
    expect(sanitizeCriteria(empty, ctx)).toEqual({ criteria: {}, dropped: [] });
    const { criteria } = sanitizeCriteria(
      { ...empty, district: "강남구", maxRent: 800000, petsAllowed: true, rentalUnits: ["WHOLE"], moveInDate: "2026-12-01" },
      ctx,
    );
    expect(criteria).toEqual({
      district: "강남구", maxRent: 800000, petsAllowed: true, rentalUnits: ["WHOLE"], moveInDate: "2026-12-01",
    });
  });

  it("drops invalid items but keeps the rest", () => {
    const { criteria, dropped } = sanitizeCriteria(
      {
        ...empty,
        district: "노원구", // 서비스 지역 아님
        maxRent: 80, // 범위 밖 (만원 단위 실수)
        buildingTypes: ["STUDIO", "VILLA"],
        minCapacity: 2.5,
        moveInDate: "2026-02-30",
        parking: true,
      },
      ctx,
    );
    expect(criteria).toEqual({ buildingTypes: ["STUDIO"], parking: true });
    expect(dropped.map((d) => d.field).sort()).toEqual(
      ["buildingTypes", "district", "maxRent", "minCapacity", "moveInDate"].sort(),
    );
  });

  it("rejects past dates, inverted rent range, unknown neighborhoods, stayMonths without date", () => {
    const r = sanitizeCriteria(
      { ...empty, moveInDate: "2026-11-01", minRent: 900000, maxRent: 500000, neighborhood: "없는동", stayMonths: 3 },
      ctx,
    );
    expect(r.criteria).toEqual({});
    expect(r.dropped.map((d) => d.field).sort()).toEqual(
      ["maxRent", "minRent", "moveInDate", "neighborhood", "stayMonths"],
    );
  });

  it("drops false booleans (search API only supports true) and never throws on garbage", () => {
    expect(sanitizeCriteria({ ...empty, petsAllowed: false }, ctx).dropped).toHaveLength(1);
    expect(() => sanitizeCriteria("junk", ctx)).not.toThrow();
    expect(() => sanitizeCriteria(null, ctx)).not.toThrow();
    expect(sanitizeCriteria({ district: { a: 1 }, amenities: "wifi" }, ctx).criteria).toEqual({});
  });
});

describe("toSearchQuery", () => {
  it("maps neighborhood to region and uses the stay window when stayMonths is set", () => {
    const q = toSearchQuery({ neighborhood: "연남동", moveInDate: "2026-12-01", stayMonths: 3, maxRent: 700000 });
    expect(q).toMatchObject({ region: "연남동", checkIn: "2026-12-01", checkOut: "2027-03-01", maxRent: 700000 });
    expect(q.availableFrom).toBeUndefined();
    expect(toSearchQuery({ moveInDate: "2026-12-01" }).availableFrom).toBe("2026-12-01");
  });
  it("addMonthsIso clamps month ends", () => {
    expect(addMonthsIso("2026-01-31", 1)).toBe("2026-02-28");
  });
});
