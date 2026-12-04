import { getCurrentUserAccessContext } from "@/lib/auth/current-user";

const installerUrl =
  "https://raw.githubusercontent.com/focoemcanto-pixel/harmomus-app/main/services/harmomus-sync/sync-v2.py";

export async function GET() {
  const user = await getCurrentUserAccessContext();
  const cacheControl = { "Cache-Control": "private, no-store" };
  if (!user.isAdmin) {
    return new Response("Instalador indisponível.", { status: 404, headers: cacheControl });
  }

  try {
    const response = await fetch(installerUrl, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error("Installer source unavailable");
    const source = await response.text();
    if (source.length > 32_000 || !source.startsWith("#!/usr/bin/env python3\n")) {
      throw new Error("Unexpected installer format");
    }
    return new Response(source, {
      headers: {
        ...cacheControl,
        "Content-Type": "text/x-python; charset=utf-8",
        "Content-Disposition": 'attachment; filename="sync-v2.py"',
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response("Não foi possível baixar o instalador. Tente novamente.", {
      status: 503,
      headers: cacheControl,
    });
  }
}
