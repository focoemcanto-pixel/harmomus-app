"use client";

import { useEffect, useRef, useState } from "react";

import { analyzeAudioBufferPitch, midiToBrazilianNote } from "@/lib/audio/pitch-analysis";

export type RecordingTrack = {
  id: string;
  name: string | null;
  tone: string | null;
  detectedMin: number | null;
  detectedMax: number | null;
};

const button = "min-h-11 rounded-xl border border-gold-500/40 px-4 py-2 text-sm font-semibold text-gold-200 disabled:opacity-50";
const sampleRate = 16000;

async function loadRecording(id: string) {
  const response = await fetch(`/api/audio/${id}/preview?admin=1`, { cache: "no-store" });
  if (!response.ok) throw new Error("Áudio indisponível.");

  const decoder = new OfflineAudioContext(1, 1, sampleRate);
  const recording = await decoder.decodeAudioData(await response.arrayBuffer());
  const mix = new OfflineAudioContext(1, recording.length, sampleRate);
  const source = mix.createBufferSource();
  source.buffer = recording;
  source.connect(mix.destination);
  source.start();
  return mix.startRendering();
}

export function KitTranscription({ trackId, apply }: { trackId: string; apply: (text: string) => void }) {
  const worker = useRef<Worker | null>(null);
  const [status, setStatus] = useState("");
  const [suggestion, setSuggestion] = useState("");
  const [working, setWorking] = useState(false);

  useEffect(() => () => worker.current?.terminate(), []);

  function finish() {
    worker.current?.terminate();
    worker.current = null;
    setWorking(false);
  }

  async function start() {
    setWorking(true);
    setSuggestion("");
    setStatus("Carregando a faixa vocal e o modelo de transcrição.");
    try {
      const active = new Worker(new URL("./kit-transcription.worker.ts", import.meta.url), { type: "module" });
      worker.current = active;
      active.onerror = () => {
        setStatus("A transcrição falhou neste navegador. Tente novamente.");
        finish();
      };
      active.onmessage = ({ data }: MessageEvent<{ kind: string; text?: string }>) => {
        if (data.kind === "processing") {
          setStatus("Transcrevendo a faixa vocal neste dispositivo.");
          return;
        }
        if (data.kind === "done" && data.text) {
          setSuggestion(data.text);
          setStatus("Confira a sugestão com o áudio antes de usar na letra.");
        } else {
          setStatus("Não foi possível transcrever a faixa. Tente novamente.");
        }
        finish();
      };
      const recording = await loadRecording(trackId);
      if (worker.current !== active) return;
      const samples = new Float32Array(recording.getChannelData(0));
      active.postMessage(samples, [samples.buffer]);
    } catch {
      setStatus("Não foi possível carregar a faixa para transcrição.");
      finish();
    }
  }

  return (
    <div className="space-y-2 md:col-span-2">
      <button type="button" className={button} disabled={working} onClick={() => void start()}>Transcrever faixa vocal</button>
      {working && <button type="button" className={button + " ml-2"} onClick={() => { finish(); setStatus("Transcrição cancelada."); }}>Cancelar</button>}
      {status && <p role="status" className="text-sm text-muted">{status}</p>}
      {suggestion && (
        <div className="space-y-2">
          <textarea aria-label="Sugestão de transcrição" readOnly value={suggestion} rows={5} className="w-full rounded-xl border border-border bg-background p-3 text-sm" />
          <button type="button" className={button} onClick={() => { apply(suggestion); setSuggestion(""); setStatus("Sugestão inserida. Revise a letra e salve o kit."); }}>Usar na letra</button>
        </div>
      )}
    </div>
  );
}

export function KitRecordingRanges({ tracks }: { tracks: RecordingTrack[] }) {
  const [ranges, setRanges] = useState(tracks);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  async function analyze() {
    setBusy(true);
    let saved = 0;
    for (const track of ranges) {
      setStatus(`Analisando ${track.name} · ${track.tone}.`);
      try {
        const pitch = await analyzeAudioBufferPitch(await loadRecording(track.id));
        if (pitch.minMidiNote === null || pitch.maxMidiNote === null || pitch.frames.length < 8) continue;
        const detectedMin = Math.round(pitch.minMidiNote);
        const detectedMax = Math.round(pitch.maxMidiNote);
        const response = await fetch(`/api/audio/${track.id}/analyze-tessitura`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ detectedMinMidiNote: detectedMin, detectedMaxMidiNote: detectedMax, confidence: pitch.confidence }),
        });
        if (!response.ok || !(await response.json()).success) continue;
        saved++;
        setRanges((previous) => previous.map((item) => item.id === track.id ? { ...item, detectedMin, detectedMax } : item));
      } catch {
        continue;
      }
    }
    setBusy(false);
    setStatus(saved === ranges.length ? "Tessituras detectadas e salvas." : `${saved} de ${ranges.length} faixas salvas. Confira as demais no áudio.`);
  }

  if (tracks.length === 0) return null;
  return (
    <section id="tessitura" className="space-y-3 rounded-xl border border-border bg-surface p-4 sm:p-6">
      <h2 className="font-semibold text-foreground">Tessitura das gravações</h2>
      <ul className="grid gap-2 sm:grid-cols-3">
        {ranges.map((track) => <li key={track.id} className="rounded-xl border border-border p-3 text-sm capitalize">
          {track.name} · {track.tone}
          <span className="block text-muted">{track.detectedMin !== null && track.detectedMax !== null
            ? `${midiToBrazilianNote(track.detectedMin)} a ${midiToBrazilianNote(track.detectedMax)}` : "Aguardando análise"}</span>
        </li>)}
      </ul>
      <button type="button" className={button} disabled={busy} onClick={() => void analyze()}>Analisar tessitura das vozes</button>
      {status && <p role="status" className="text-sm text-muted">{status}</p>}
    </section>
  );
}
