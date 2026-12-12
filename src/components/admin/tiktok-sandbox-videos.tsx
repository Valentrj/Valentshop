"use client";

import { useEffect, useState } from "react";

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
const SELECTION_ENDPOINT = "/api/admin/tiktok/sandbox/showcase-selection";

type SelectionResponse = { environment: "sandbox"; selectedIds: string[]; selectionFingerprint: string };
type PublishedVideo = { id: string; title?: string; shareUrl: string };
const PUBLICATION_ENDPOINT = "/api/admin/tiktok/sandbox/showcase-publication";

let cachedCsrfToken: { value: string; expiresAt: number } | null = null;
let pendingCsrfToken: Promise<string> | null = null;

async function getCsrfToken(): Promise<string> {
  if (cachedCsrfToken && cachedCsrfToken.expiresAt > Date.now()) return cachedCsrfToken.value;
  if (!pendingCsrfToken) {
    pendingCsrfToken = (async () => {
      const response = await fetch("/api/admin/tiktok/csrf", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error("Não foi possível validar a sessão administrativa.");
      const result = await response.json() as { csrfToken?: unknown };
      if (typeof result.csrfToken !== "string") throw new Error("Não foi possível validar a solicitação.");
      cachedCsrfToken = { value: result.csrfToken, expiresAt: Date.now() + 9 * 60 * 1_000 };
      return result.csrfToken;
    })();
  }
  const pending = pendingCsrfToken;
  try {
    return await pending;
  } finally {
    if (pendingCsrfToken === pending) pendingCsrfToken = null;
  }
}

async function postAdminJson(url: string, payload: Record<string, unknown>): Promise<Response> {
  const send = (csrfToken: string) => fetch(url, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, csrfToken }),
  });

  const csrfToken = await getCsrfToken();
  let response = await send(csrfToken);
  if (response.status === 403) {
    if (cachedCsrfToken?.value === csrfToken) cachedCsrfToken = null;
    const refreshedToken = await getCsrfToken();
    if (refreshedToken !== csrfToken) response = await send(refreshedToken);
  }
  return response;
}

async function sendSelectionAction(payload: Record<string, unknown>): Promise<SelectionResponse> {
  const response = await postAdminJson(SELECTION_ENDPOINT, payload);
  const result = await response.json() as Partial<SelectionResponse> & { error?: string };
  if (!response.ok) {
    throw new Error(typeof result.error === "string" ? result.error : "Não foi possível salvar a seleção Sandbox.");
  }
  if (result.environment !== "sandbox" || !Array.isArray(result.selectedIds) ||
    result.selectedIds.some((id) => typeof id !== "string" || !/^[0-9]{1,64}$/.test(id)) ||
    typeof result.selectionFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(result.selectionFingerprint)) {
    throw new Error("A resposta da seleção Sandbox é inválida.");
  }
  return result as SelectionResponse;
}

export function TikTokSandboxVideosPreview() {
  const [pages, setPages] = useState<Record<number, VideoPage>>({});
  const [currentPage, setCurrentPage] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectionFingerprint, setSelectionFingerprint] = useState("");
  const [selectionReady, setSelectionReady] = useState(false);
  const [selectionLoading, setSelectionLoading] = useState(true);
  const [selectionSavingId, setSelectionSavingId] = useState<string | null>(null);
  const [selectionError, setSelectionError] = useState("");
  const [publishedVideos, setPublishedVideos] = useState<PublishedVideo[]>([]);
  const [publicationBusy, setPublicationBusy] = useState(false);
  const [publicationMessage, setPublicationMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function refreshSelection() {
    setSelectionLoading(true);
    setSelectionError("");
    try {
      const result = await sendSelectionAction({ action: "list" });
      setSelectedIds(new Set(result.selectedIds));
      setSelectionFingerprint(result.selectionFingerprint);
      setSelectionReady(true);
    } catch (caught) {
      setSelectionError(caught instanceof Error ? caught.message : "Não foi possível carregar a seleção Sandbox.");
    } finally {
      setSelectionLoading(false);
    }
  }

  useEffect(() => {
    let active = true;
    void sendSelectionAction({ action: "list" })
      .then((result) => {
        if (!active) return;
        setSelectedIds(new Set(result.selectedIds));
        setSelectionFingerprint(result.selectionFingerprint);
        setSelectionReady(true);
      })
      .catch((caught: unknown) => {
        if (active) setSelectionError(caught instanceof Error ? caught.message : "Não foi possível carregar a seleção Sandbox.");
      })
      .finally(() => {
        if (active) setSelectionLoading(false);
      });
    void postAdminJson(PUBLICATION_ENDPOINT, { action: "list" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Não foi possível carregar os vídeos publicados.");
        return response.json() as Promise<{ videos?: PublishedVideo[] }>;
      })
      .then((result) => { if (active) setPublishedVideos(Array.isArray(result.videos) ? result.videos : []); })
      .catch(() => { if (active) setPublicationMessage("Não foi possível carregar a lista atual da vitrine."); });
    return () => { active = false; };
  }, []);

  async function updateSelection(video: TikTokVideoPreview, selected: boolean) {
    setSelectionSavingId(video.id);
    setSelectionError("");
    try {
      const result = await sendSelectionAction(selected
        ? {
          action: "select",
          video: {
            id: video.id,
            title: video.title,
            video_description: video.video_description,
            create_time: video.create_time,
            cover_image_url: video.cover_image_url,
            share_url: video.share_url,
            embed_link: video.embed_link,
            duration: video.duration,
          },
        }
        : { action: "deselect", videoId: video.id });
      setSelectedIds(new Set(result.selectedIds));
      setSelectionFingerprint(result.selectionFingerprint);
    } catch (caught) {
      setSelectionError(caught instanceof Error ? caught.message : "Não foi possível salvar a seleção Sandbox.");
    } finally {
      setSelectionSavingId(null);
    }
  }

  async function refreshPublishedVideos() {
    const response = await postAdminJson(PUBLICATION_ENDPOINT, { action: "list" });
    if (!response.ok) throw new Error("Não foi possível atualizar a lista da vitrine.");
    const result = await response.json() as { videos?: PublishedVideo[] };
    setPublishedVideos(Array.isArray(result.videos) ? result.videos : []);
  }

  async function publishSelected() {
    if (!selectionFingerprint || selectedIds.size === 0 || publicationBusy || selectionSavingId !== null) return;
    const count = selectedIds.size;
    if (!window.confirm(`Publicar ${count} vídeo(s) selecionado(s) na vitrine pública? Os metadados serão revalidados diretamente com o TikTok.`)) return;
    setPublicationBusy(true);
    setPublicationMessage("");
    try {
      const response = await postAdminJson(PUBLICATION_ENDPOINT, {
        action: "publish",
        selectionFingerprint,
      });
      const result = await response.json() as { error?: string; count?: number };
      if (!response.ok) throw new Error(result.error || "A publicação não foi concluída.");
      setPublicationMessage(`${result.count ?? count} vídeo(s) publicados na vitrine.`);
      await refreshPublishedVideos();
    } catch (caught) {
      setSelectionError(caught instanceof Error ? caught.message : "A publicação não foi concluída.");
    } finally {
      setPublicationBusy(false);
    }
  }

  async function removePublished(videoId: string) {
    if (publicationBusy || !window.confirm("Retirar este vídeo da vitrine pública? A seleção e os metadados Sandbox serão mantidos.")) return;
    setPublicationBusy(true);
    setPublicationMessage("");
    try {
      const response = await postAdminJson(PUBLICATION_ENDPOINT, { action: "remove", videoId });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Não foi possível retirar o vídeo da vitrine.");
      setPublicationMessage("Vídeo retirado da vitrine. A seleção Sandbox foi preservada.");
      await refreshPublishedVideos();
    } catch (caught) {
      setSelectionError(caught instanceof Error ? caught.message : "Não foi possível retirar o vídeo da vitrine.");
    } finally {
      setPublicationBusy(false);
    }
  }

  async function loadPage(pageNumber: number, cursorToken?: string) {
    setBusy(true);
    setError("");
    try {
      const response = await postAdminJson("/api/admin/tiktok/sandbox/videos", {
        ...(cursorToken ? { cursorToken } : {}),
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
  const videos = [...new Map((currentResult?.videos ?? []).map((video) => [video.id, video])).values()];

  return (
    <section aria-labelledby="sandbox-video-preview-title" className="mt-6 rounded-2xl border border-cyan-300/30 bg-cyan-950/20 p-5">
      <p className="text-xs font-black uppercase tracking-[0.18em] text-cyan-200">Somente Sandbox</p>
      <h3 id="sandbox-video-preview-title" className="mt-2 text-lg font-bold text-white">
        Prévia de vídeos da conta autorizada
      </h3>
      <p className="mt-2 text-sm text-white/65">
        Consulta e seleção de rascunho Sandbox. Não altera os vídeos publicados no site.
      </p>

      {error && <p role="alert" className="mt-4 text-sm text-rose-300">{error}</p>}
      {selectionError && <p role="alert" className="mt-4 text-sm text-rose-300">{selectionError}</p>}
      {selectionLoading && <p role="status" className="mt-3 text-sm text-white/60">Carregando seleção Sandbox salva…</p>}
      {!selectionLoading && !selectionReady && (
        <button
          type="button"
          onClick={() => void refreshSelection()}
          className="mt-3 rounded-lg border border-cyan-200/40 px-3 py-2 text-sm font-semibold text-cyan-100"
        >
          Tentar carregar seleção salva
        </button>
      )}
      {selectionReady && (
        <p role="status" className="mt-3 text-sm text-cyan-100">
          {selectedIds.size} vídeo(s) selecionado(s) para a futura vitrine · rascunho Sandbox
        </p>
      )}
      {selectionReady && (
        <div className="mt-4 rounded-xl border border-cyan-200/20 bg-black/20 p-4">
          <button
            type="button"
            disabled={publicationBusy || selectionSavingId !== null || selectedIds.size === 0}
            onClick={() => void publishSelected()}
            className="rounded-lg bg-cyan-300 px-4 py-2.5 font-bold text-[#04101c] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {publicationBusy ? "Atualizando vitrine…" : "Publicar selecionados na vitrine"}
          </button>
          <p className="mt-2 text-xs text-white/60">A ação valida todos os vídeos no TikTok antes de gravar a publicação.</p>
          {publicationMessage && <p role="status" className="mt-2 text-sm text-emerald-200">{publicationMessage}</p>}
          <h4 className="mt-4 font-semibold text-white">Vídeos atualmente na vitrine pública ({publishedVideos.length})</h4>
          {publishedVideos.length === 0 ? <p className="mt-2 text-sm text-white/55">Nenhum vídeo publicado por esta integração.</p> : (
            <ul className="mt-2 space-y-2">
              {publishedVideos.map((video) => (
                <li key={video.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-white/10 px-3 py-2 text-sm">
                  <a href={video.shareUrl} target="_blank" rel="noreferrer noopener" className="min-w-0 flex-1 truncate text-cyan-100 underline">
                    {video.title || `Vídeo TikTok ${video.id}`}
                  </a>
                  <button type="button" disabled={publicationBusy} onClick={() => void removePublished(video.id)} className="rounded-md border border-rose-200/40 px-3 py-1.5 text-rose-100 disabled:opacity-50">
                    Retirar da vitrine
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {currentPage === 0 ? (
        <button
          type="button"
          onClick={() => navigateToPage(1)}
          disabled={busy || !selectionReady}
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
          {videos.map((video) => {
            const selected = selectedIds.has(video.id);
            const saving = selectionSavingId === video.id;
            return (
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
                  <label className="mt-3 inline-flex items-center gap-2 text-sm font-semibold text-cyan-100">
                    <input
                      type="checkbox"
                      checked={selected}
                      disabled={!selectionReady || selectionSavingId !== null || busy}
                      onChange={(event) => void updateSelection(video, event.currentTarget.checked)}
                      className="size-4 accent-cyan-300"
                    />
                    {saving ? "Salvando…" : selected ? "Selecionado para a futura vitrine" : "Selecionar para a futura vitrine"}
                  </label>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {currentResult?.pageLimitReached && <p className="mt-4 text-sm text-amber-200">Limite da prévia atingido: 10 páginas (200 vídeos no máximo).</p>}
      {currentPage > 0 && !currentResult?.hasMore && !currentResult?.pageLimitReached && videos.length > 0 && (
        <p className="mt-4 text-sm text-white/55">Não há mais páginas de vídeos públicos.</p>
      )}
    </section>
  );
}
