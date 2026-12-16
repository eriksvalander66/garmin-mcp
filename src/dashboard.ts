import { GarminClient } from "./garmin/client";
import { aggregate, summarizeDay, summarizeSleep, activityTotals } from "./mcp/summaries";

export async function handleDashboardApi(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const headers = {
    "Cache-Control": "no-store",
  };

  if (!env.ACCESS_AUD || ctx.access?.aud !== env.ACCESS_AUD) {
    return Response.json(
      { error: "Access required" },
      { status: 403, headers },
    );
  }

  if (new URL(request.url).searchParams.get("storage") === "1") {
    const key = "projekt87:private:series:v1";
    if (request.method === "GET") {
      const stored = await env.OAUTH_KV.get(key, "json");
      return Response.json(stored ?? {series:{}}, {headers});
    }
    if (request.method === "POST") {
      if (request.headers.get("Origin") !== new URL(request.url).origin ||
          !request.headers.get("Content-Type")?.startsWith("application/json")) {
        return Response.json({error:"Invalid origin or content type"}, {status:403,headers});
      }
      const body = await request.text();
      if (body.length > 2000000) return Response.json({error:"Too large"}, {status:413,headers});
      try {
        const input = JSON.parse(body).series;
        const allowed = new Set("weight fat pct muscle skeletal tbw ecw icw ecwr simfat rhr walk stress steps energy sleep night vo2 age waist belly hrv bmr activecal".split(" "));
        if (!input || typeof input !== "object" || Array.isArray(input)) throw Error();
        const previous = await env.OAUTH_KV.get<{series:Record<string,[string,number][]>}>(key,"json");
        const series = previous?.series ?? {};
        for (const [k, rows] of Object.entries(input)) {
          if (!allowed.has(k) || !Array.isArray(rows) || !rows.every(p => Array.isArray(p) && p.length===2 && typeof p[0]==="string" && /^\d{4}-\d{2}-\d{2}$/.test(p[0]) && Number.isFinite(Date.parse(p[0])) && new Date(p[0]).toISOString().slice(0,10)===p[0] && typeof p[1]==="number" && Number.isFinite(p[1]) && p[1]>=0)) throw Error();
          series[k] = [...new Map<string,number>([...(series[k]??[]), ...rows as [string,number][]])].sort(([a],[b])=>a.localeCompare(b));
        }
        await env.OAUTH_KV.put(key,JSON.stringify({series}));
        return Response.json({series},{headers});
      } catch {
        return Response.json({error:"Storage update failed"},{status:400,headers});
      }
    }
  }

  if (request.method !== "GET") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers },
    );
  }

  try {
    const garmin = new GarminClient({
      apiKey: env.GARMIN_API_KEY,
      region: env.GARMIN_REGION,
      kv: env.OAUTH_KV,
    });

    const today = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Europe/Stockholm",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());

    const yesterday = new Date(today + "T12:00:00Z");
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);

    const endDate = yesterday.toISOString().slice(0, 10);
    const startDate = "2026-07-01";

    const days: Record<string, unknown>[] = [];
    let from = startDate;

    while (from <= endDate) {
      const limit = new Date(from + "T12:00:00Z");
      limit.setUTCDate(limit.getUTCDate() + 364);

      const to = limit.toISOString().slice(0, 10);
      const windowEnd = to < endDate ? to : endDate;

      const page = await garmin.getJson<{
        data?: Record<string, unknown>[];
      }>(
        "/usersummary-service/v2/dailysummaries",
        {
          startDate: from,
          endDate: windowEnd,
        },
      );

      days.push(...(page?.data ?? []));

      const next = new Date(windowEnd + "T12:00:00Z");
      next.setUTCDate(next.getUTCDate() + 1);
      from = next.toISOString().slice(0, 10);
    }

    const daily = days.map(summarizeDay);

    const series: Record<string, [string, number][]> = {};
    const unavailable: string[] = [];
    type Row = Record<string, unknown>;
    const points = (rows: Row[], dateKey: string, valueKey: string): [string, number][] =>
      rows.flatMap((row): [string, number][] => {
        const d = row[dateKey], v = row[valueKey];
        return typeof d === "string" && /^\d{4}-\d{2}-\d{2}/.test(d) &&
          typeof v === "number" && Number.isFinite(v) && v > 0
          ? [[d.slice(0, 10), v]] : [];
      }).filter(([d]) => d >= startDate && d <= endDate).sort(([a], [b]) => a.localeCompare(b));
    const windows = async (load: (a: string, b: string) => Promise<Row[]>): Promise<Row[]> => {
      const rows: Row[] = [];
      for (let a = startDate; a <= endDate;) {
        const t = new Date(a + "T12:00:00Z");
        t.setUTCDate(t.getUTCDate() + 30);
        const b = t.toISOString().slice(0, 10);
        const end = b < endDate ? b : endDate;
        rows.push(...await load(a, end));
        t.setTime(Date.parse(end + "T12:00:00Z") + 86400000);
        a = t.toISOString().slice(0, 10);
      }
      return rows;
    };
    const optional = async (name: string, load: () => Promise<void>) => {
      try { await load(); } catch { unavailable.push(name); }
    };
    await Promise.all([
      optional("Sömn", async () => {
        const nights = await windows(async (a,b) =>
          (await garmin.getJson<Row[]>("/sleep-service/sleep/dailySleepSummariesByDate", {startDate:a,endDate:b})) ?? []);
        const weeks = aggregate(nights.map(summarizeSleep), "week");
        // Weekly dates may precede the first requested day by up to six days.
        for (const [key, field] of [["sleep","sleepScore"],["night","avgHeartRate"]] as const) {
          series[key] = weeks.flatMap((r): [string,number][] =>
            typeof r.weekStarting === "string" && typeof r[field] === "number" && r[field] > 0
              ? [[r.weekStarting,r[field]]] : []);
        }
      }),
      optional("HRV", async () => {
        const rows = await windows(async (a,b) =>
          (await garmin.getJson<{hrvSummaries?: Row[]}>(`/hrv-service/hrv/daily/${a}/${b}`))?.hrvSummaries ?? []);
        series.hrv = points(rows,"calendarDate","lastNightAvg");
      }),
      optional("Konditionsålder", async () => {
        const row = await garmin.getJson<Row>(`/fitnessage-service/fitnessage/v2/${endDate}`, {fullHistoryScan:true});
        if (row) series.age = points([row],"lastUpdated","fitnessAge");
      }),
      optional("Promenadpuls", async () => {
        const rows: Row[] = [];
        for (let start=0; start<1000; start+=100) {
          const page = await garmin.getJson<Row[]>("/activitylist-service/activities/search/activities",
            {start,limit:100,startDate,endDate,activityType:"walking",excludeChildren:true}) ?? [];
          rows.push(...page);
          if (page.length<100) break;
          if (start===900) throw new Error("Activity limit reached");
        }
        const weeks = activityTotals(rows.map(r=>({...r,activityType:"walking"})), "week");
        series.walk = weeks.filter(r=>r.sport==="walking").flatMap((r): [string,number][] =>
          typeof r.weekStarting==="string" && typeof r.avgHeartRate==="number" && r.avgHeartRate>0
            ? [[r.weekStarting,r.avgHeartRate]] : []);
      }),
    ]);
    for (const [key, values] of Object.entries(series)) {
      if (!values.length) { delete series[key]; unavailable.push(key); }
    }


    return Response.json(
      {
        series,
        unavailable,
        project: "Projekt 87",
        source: "Garmin Connect",
        updatedAt: new Date().toISOString(),
        startDate,
        endDate,
        daily,
        weekly: aggregate(daily, "week"),
      },
      { headers },
    );
  } catch {
    return Response.json(
      { error: "Garmin synchronization failed" },
      { status: 502, headers },
    );
  }
}
