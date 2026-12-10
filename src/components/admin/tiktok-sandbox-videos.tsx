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
  const [pages, setPages] = useState<Record<number, VideoPage>>({});
  const [currentPage, setCurrentPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function loadPage(pageNumber: number, cursorToken?: string) {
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
      if (result.page !== pageNumber || result.videos.length > 20) {
        throw new Error("A resposta da prévia Sandbox é inválida.");
      }

      setPages((current) => ({ ...current, [pageNumber]: result }));
      setCurrentPage(pageNumber);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Não foi possível consultar vídeos do Sandbox.");
    } finally {
      setBusy(false);
    }
  }

  function navigateToPage(pageNumber: number) {
    if (pageNumber < 1 || pageNumber > MAX_PREVIEW_PAGES) return;
    const cachedPage = pages[pageNumber];
    if (cachedPage) {
      setError("");
      setCurrentPage(pageNumber);
      return;
    }

    if (pageNumber === 1) {
      void loadPage(1);
      return;
    }

    const previousPage = pages[pageNumber - 1];
    if (previousPage?.hasMore && previousPage.nextCursor) {
      void loadPage(pageNumber, previousPage.nextCursor);
    }
  }

  const currentResult = pages[currentPage];
  const videos = currentResult?.videos ?? [];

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
      {currentPage === 0 ? (
        <button
          type="button"
          onClick={() => navigateToPage(1)}
          disabled={busy}
          className="mt-4 rounded-xl bg-cyan-300 px-4 py-2.5 font-bold text-[#04101c] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? "Consultando TikTok Sandbox…" : "Consultar vídeos Sandbox"}
        </button>
      ) : (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => navigateToPage(currentPage - 1)}
            disabled={busy || currentPage <= 1}
            className="rounded-xl border border-cyan-200/40 px-4 py-2.5 font-bold text-cyan-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Anterior
          </button>
          <p className="text-sm text-white/70" aria-live="polite">
            {busy ? "Consultando… · " : ""}Página {currentPage} de até {MAX_PREVIEW_PAGES}
          </p>
          <button
            type="button"
            onClick={() => navigateToPage(currentPage + 1)}
            disabled={busy || !currentResult?.hasMore || currentPage >= MAX_PREVIEW_PAGES}
            className="rounded-xl bg-cyan-300 px-4 py-2.5 font-bold text-[#04101c] disabled:cursor-not-allowed disabled:opacity-40"
          >
            Próxima página
          </button>
        </div>
      )}

      {currentPage > 0 && <p className="mt-2 text-xs text-white/50">Até 20 vídeos por página</p>}
      {videos.length === 0 && currentPage > 0 && <p className="mt-4 text-sm text-white/70">Nenhum vídeo público foi retornado.</p>}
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
      {currentResult?.pageLimitReached && <p className="mt-4 text-sm text-amber-200">Limite da prévia atingido: 10 páginas (200 vídeos no máximo).</p>}
      {currentPage > 0 && !currentResult?.hasMore && !currentResult?.pageLimitReached && videos.length > 0 && (
        <p className="mt-4 text-sm text-white/55">Não há mais páginas de vídeos públicos.</p>
      )}
    </section>
  );
}
