import { cookies } from "next/headers";
import { TikTokAdminLoginForm, TikTokAdminLogoutButton } from "@/components/admin/tiktok-login-form";
import {
  ADMIN_SESSION_COOKIE,
  getTikTokAdminConfig,
  isTikTokAdminConfigured,
  verifyAdminSessionToken,
} from "@/lib/tiktok-admin-auth";
import { getTikTokAuthorizationRepository } from "@/lib/tiktok-auth-store";
import { getTikTokOAuthConfig } from "@/lib/tiktok-oauth";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Administração | Valent Achados",
  robots: { index: false, follow: false },
};

export default async function TikTokAdminPage({
  searchParams,
}: {
  searchParams: Promise<{ oauth?: string | string[] }>;
}) {
  const config = getTikTokAdminConfig();
  const sessionToken = (await cookies()).get(ADMIN_SESSION_COOKIE)?.value;
  const authenticated = !!config && verifyAdminSessionToken(sessionToken, config.sessionKey);
  const query = await searchParams;
  const oauthStatus = typeof query.oauth === "string" ? query.oauth : "";
  let connected = false;
  let connectionAvailable = false;
  let oauthAvailable = false;

  if (authenticated && config) {
    oauthAvailable = !!getTikTokOAuthConfig(config.allowedOrigin);
    try {
      connected = !!(await getTikTokAuthorizationRepository()).read();
      connectionAvailable = true;
    } catch {
      connectionAvailable = false;
    }
  }

  return (
    <main className="mx-auto flex min-h-[70vh] w-full max-w-xl items-center px-5 py-16">
      <section className="w-full rounded-3xl border border-white/10 bg-[#07111f] p-7 shadow-2xl shadow-black/30 sm:p-9">
        <p className="text-xs font-black uppercase tracking-[0.22em] text-[#00d9ff]">Valent Achados</p>
        <h1 className="mt-3 text-3xl font-black text-white">Administração</h1>

        {!isTikTokAdminConfigured() ? (
          <p className="mt-4 text-sm leading-relaxed text-white/70">
            O acesso administrativo não está configurado neste ambiente.
          </p>
        ) : authenticated ? (
          <>
            <p className="mt-4 text-sm leading-relaxed text-white/70">
              Sessão administrativa ativa.
            </p>
            <div className="mt-6 rounded-2xl border border-white/10 bg-black/20 p-5">
              <h2 className="font-bold text-white">Conta TikTok</h2>
              <p className="mt-2 text-sm text-white/70" role="status">
                {!connectionAvailable ? "Não foi possível consultar o estado da conexão." : connected ? "Conectada." : "Não conectada."}
              </p>
              {oauthStatus === "connected" && <p className="mt-3 text-sm text-emerald-300" role="status">Autorização concluída com sucesso.</p>}
              {oauthStatus === "error" && <p className="mt-3 text-sm text-rose-300" role="alert">Não foi possível concluir a autorização. Confira a configuração e tente novamente.</p>}
              {oauthAvailable && (
                <a
                  href="/api/tiktok/oauth/start"
                  className="mt-5 inline-flex rounded-xl bg-[#00d9ff] px-5 py-3 font-bold text-[#04101c] hover:bg-cyan-300"
                >
                  {connected ? "Reconectar com TikTok" : "Conectar com TikTok"}
                </a>
              )}
              {!oauthAvailable && <p className="mt-3 text-sm text-white/50">A conexão ainda não está configurada neste ambiente.</p>}
            </div>
            <TikTokAdminLogoutButton />
          </>
        ) : (
          <>
            <p className="mt-4 text-sm leading-relaxed text-white/70">
              Entre para acessar as futuras ferramentas administrativas do TikTok.
            </p>
            <TikTokAdminLoginForm />
          </>
        )}
      </section>
    </main>
  );
}
