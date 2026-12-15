import { GarminClient } from "./garmin/client";
import { aggregate, summarizeDay } from "./mcp/summaries";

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

    return Response.json(
      {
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
