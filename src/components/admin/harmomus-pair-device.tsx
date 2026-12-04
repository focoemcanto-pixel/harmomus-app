"use client";

import { useActionState } from "react";

type Pairing = { code?: string; error?: string };

export function HarmomusPairDevice({ action }: { action: () => Promise<Pairing> }) {
  const [state, generate, pending] = useActionState(action, {});
  return (
    <details className="mt-4 rounded-xl border border-border p-3">
      <summary className="cursor-pointer text-sm font-semibold text-gold-200">Conectar um Mac</summary>
      <p className="mt-3 text-sm text-muted">Baixe o instalador no Mac, execute python3 sync-v2.py --install no Terminal e cole o código quando solicitado. O código vale por 10 minutos. A ativação substitui o pareamento anterior.</p>
      <a href="https://raw.githubusercontent.com/focoemcanto-pixel/harmomus-app/main/services/harmomus-sync/sync-v2.py"
        className="mt-2 inline-flex min-h-11 items-center text-sm text-gold-200 underline">Baixar instalador do Harmomus Sync</a>
      <form action={generate} className="mt-2">
        <button disabled={pending} className="min-h-11 rounded-lg border border-gold-500/40 px-4 py-2 text-sm font-semibold text-gold-200 disabled:opacity-50">
          {pending ? "Gerando código…" : "Gerar código de pareamento"}
        </button>
      </form>
      {state.error && <p role="alert" className="mt-2 text-sm text-amber-200">{state.error}</p>}
      {state.code && <label className="mt-3 block text-xs text-muted">
        Código de uso único
        <input className="mt-1 w-full rounded-lg border border-border bg-background p-3 font-mono text-sm" readOnly value={state.code} onFocus={(event) => event.target.select()} />
      </label>}
    </details>
  );
}
