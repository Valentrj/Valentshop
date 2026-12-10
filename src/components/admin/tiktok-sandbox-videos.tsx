"use client";

import { useState } from "react";

type TikTokVideoPreview = {
  id: string;
  title?: string;
  video_description?: string;
  create_time?: number;
  cover_image_url?: string;
  share_url?: string;
  embed_link?: string;
  duration?: number;
};

type VideoPage = {
  environment: "sandbox";
  videos: TikTokVideoPreview[];
  nextCursor: string | null;
  hasMore: boolean;
  page: number;
  pageLimitReached: boolean;
};

const MAX_PREVIEW_PAGES = 10;

export function TikTokSandboxVideosPreview() {
  const [videos, setVideos] = useState<TikTokVideoPreview[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [pageLimitReached, setPageLimitReached] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function loadPage(cursorToken?: string, replace = false) {
    setBusy(true);
    setError("");
    try {
      const csrfResponse = await fetch("/api/admin/tiktok/csrf", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!csrfResponse.ok) throw new Error("Não foi possível validar a sessão administrativa.");
      const csrf = await csrfResponse.json() as { csrfToken?: unknown };
      if (typeof csrf.csrfToken !== "string") throw new Error("Não foi possível validar a solicitação.");

      const response = await fetch("/api/admin/tiktok/sandbox/videos", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csrfToken: csrf.csrfToken, ...(cursorToken ? { cursorToken } : {}) }),
      });
      const result = await response.json() as VideoPage | { error?: string };
      if (!response.ok) {
        throw new Error("error" in result && typeof result.error === "string"
          ? result.error
          : "Não foi possível consultar vídeos do Sandbox.");
      }
      if (!("videos" in result) || result.environment !== "sandbox" || !Array.isArray(result.videos)) {
        throw new Error("A resposta da prévia Sandbox é inválida.");
      }

      setVideos((current) => replace ? result.videos : [...current, ...result.videos]);
      setNextCursor(result.nextCursor);
      setPageCount(result.page);
      setHasMore(result.hasMore);
      setPageLimitReached(result.pageLimitReached);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Não foi possível consultar vídeos do Sandbox.");
    } finally {
      setBusy(false);
    }
  }

  const buttonLabel = pageLimitReached ? "Reiniciar prévia Sandbox"
    : pageCount === 0 ? "Consultar vídeos Sandbox"
      : hasMore ? "Carregar próxima página Sandbox"
        : "Consultar novamente Sandbox";

  return (
    <section aria-labelledby="sandbox-video-preview-title" className="mt-6 rounded-2xl border border-cyan-300/30 bg-cyan-950/20 p-5">
      <p className="text-xs font-black uppercase tracking-[0.18em] text-cyan-200">Somente Sandbox</p>
      <h3 id="sandbox-video-preview-title" className="mt-2 text-lg font-bold text-white">
        Prévia de vídeos da conta autorizada
      </h3>
      <p className="mt-2 text-sm text-white/65">
        Consulta temporária para administração. Não altera os vídeos publicados no site.
      </p>

      {error && <p role="alert" className="mt-4 text-sm text-rose-300">{error}</p>}
      <button
        type="button"
        onClick={() => {
          if (pageCount > 0 && hasMore && nextCursor) void loadPage(nextCursor);
          else void loadPage(undefined, true);
        }}
        disabled={busy || (hasMore && pageCount >= MAX_PREVIEW_PAGES)}
        className="mt-4 rounded-xl bg-cyan-300 px-4 py-2.5 font-bold text-[#04101c] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? "Consultando TikTok Sandbox…" : buttonLabel}
      </button>

      {pageCount > 0 && <p className="mt-3 text-xs text-white/50">Página {pageCount} de até {MAX_PREVIEW_PAGES} • até 20 vídeos por página</p>}
      {videos.length === 0 && pageCount > 0 && <p className="mt-4 text-sm text-white/70">Nenhum vídeo público foi retornado.</p>}
      {videos.length > 0 && (
        <ul className="mt-5 space-y-3">
          {videos.map((video) => (
            <li key={video.id} className="flex gap-4 rounded-xl border border-white/10 bg-black/20 p-3">
              {video.cover_image_url && (
                // TikTok supplies signed, short-lived cover URLs for public previews.
                // eslint-disable-next-line @next/next/no-img-element
                <img src={video.cover_image_url} alt="" loading="lazy" className="h-20 w-28 rounded-lg object-cover" />
              )}
              <div className="min-w-0 flex-1">
                <h4 className="font-semibold text-white">{video.title || "Vídeo sem título"}</h4>
                {video.video_description && <p className="mt-1 line-clamp-3 text-sm text-white/65">{video.video_description}</p>}
                <p className="mt-2 text-xs text-white/45">
                  {video.duration !== undefined ? `${video.duration}s` : "Duração indisponível"}
                  {video.create_time ? ` · ${new Date(video.create_time * 1_000).toLocaleDateString("pt-BR")}` : ""}
                </p>
                <div className="mt-2 flex gap-4 text-sm">
                  {video.share_url && <a href={video.share_url} target="_blank" rel="noreferrer noopener" className="text-cyan-200 underline">Abrir no TikTok</a>}
                  {video.embed_link && <a href={video.embed_link} target="_blank" rel="noreferrer noopener" className="text-cyan-200 underline">Abrir embed</a>}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {pageLimitReached && <p className="mt-4 text-sm text-amber-200">Limite da prévia atingido: 10 páginas (200 vídeos no máximo).</p>}
      {pageCount > 0 && !hasMore && !pageLimitReached && videos.length > 0 && (
        <p className="mt-4 text-sm text-white/55">Não há mais páginas de vídeos públicos.</p>
      )}
    </section>
  );
}
