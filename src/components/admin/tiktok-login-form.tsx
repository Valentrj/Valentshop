"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

export function TikTokAdminLoginForm() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");

    try {
      const csrfResponse = await fetch("/api/admin/tiktok/csrf", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!csrfResponse.ok) throw new Error("Acesso administrativo indisponível.");
      const { csrfToken } = await csrfResponse.json() as { csrfToken?: string };
      if (!csrfToken) throw new Error("Não foi possível validar a solicitação.");

      const response = await fetch("/api/admin/tiktok/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password, csrfToken }),
      });
      setPassword("");
      if (!response.ok) {
        if (response.status === 429) throw new Error("Muitas tentativas. Aguarde antes de tentar novamente.");
        if (response.status === 503) throw new Error("Acesso administrativo indisponível.");
        throw new Error("Credenciais inválidas ou solicitação recusada.");
      }
      router.refresh();
    } catch (caught) {
      setPassword("");
      setError(caught instanceof Error ? caught.message : "Não foi possível entrar.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-6 space-y-4">
      <div>
        <label htmlFor="admin-password" className="mb-2 block text-sm font-semibold text-white">
          Senha administrativa
        </label>
        <input
          id="admin-password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          minLength={24}
          maxLength={1024}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className="w-full rounded-xl border border-white/15 bg-[#07111f] px-4 py-3 text-white outline-none focus:border-[#00d9ff]"
        />
      </div>
      {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
      <button
        type="submit"
        disabled={busy || password.length < 24}
        className="rounded-xl bg-[#00d9ff] px-5 py-3 font-bold text-[#04101c] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? "Verificando…" : "Entrar"}
      </button>
    </form>
  );
}

export function TikTokAdminLogoutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function logout() {
    setBusy(true);
    setError("");
    try {
      const csrfResponse = await fetch("/api/admin/tiktok/csrf", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!csrfResponse.ok) throw new Error("Não foi possível validar a solicitação.");
      const { csrfToken } = await csrfResponse.json() as { csrfToken?: string };
      if (!csrfToken) throw new Error("Não foi possível validar a solicitação.");

      const response = await fetch("/api/admin/tiktok/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csrfToken }),
      });
      if (!response.ok) throw new Error("Não foi possível encerrar a sessão.");
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Não foi possível encerrar a sessão.");
      setBusy(false);
    }
  }

  return (
    <div className="mt-6">
      {error && <p role="alert" className="mb-3 text-sm text-rose-300">{error}</p>}
      <button
        type="button"
        onClick={logout}
        disabled={busy}
        className="rounded-xl border border-white/20 px-4 py-2.5 font-semibold text-white hover:border-[#00d9ff]"
      >
        {busy ? "Saindo…" : "Encerrar sessão"}
      </button>
    </div>
  );
}
