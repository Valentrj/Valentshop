import { cookies } from "next/headers";
import { TikTokAdminLoginForm, TikTokAdminLogoutButton } from "@/components/admin/tiktok-login-form";
import { TikTokSandboxVideosPreview } from "@/components/admin/tiktok-sandbox-videos";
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
  searchParams: Promise<{ oauth?: string | string[]; oauthEnvironment?: string | string[] }>;
}) {
  const config = getTikTokAdminConfig();
  const sessionToken = (await cookies()).get(ADMIN_SESSION_COOKIE)?.value;
  const authenticated = !!config && verifyAdminSessionToken(sessionToken, config.sessionKey);
  const query = await searchParams;
  const oauthStatus = typeof query.oauth === "string" ? query.oauth : "";
  const oauthEnvironment = query.oauthEnvironment === "sandbox" || query.oauthEnvironment === "production"
    ? query.oauthEnvironment
    : "";
  const connection = {
    production: { connected: false, available: false, oauthAvailable: false },
    sandbox: { connected: false, available: false, oauthAvailable: false },
  };

  if (authenticated && config) {
    for (const environment of ["production", "sandbox"] as const) {
      connection[environment].oauthAvailable = !!getTikTokOAuthConfig(config.allowedOrigin, environment);
      try {
        connection[environment].connected = !!(await getTikTokAuthorizationRepository(environment).read());
        connection[environment].available = true;
      } catch {
        connection[environment].available = false;
      }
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
            {oauthStatus === "error" && !oauthEnvironment && <p className="mt-4 text-sm text-rose-300" role="alert">Não foi possível concluir a autorização. Confira a configuração e tente novamente.</p>}
            {(["production", "sandbox"] as const).map((environment) => {
              const sandbox = environment === "sandbox";
              const status = connection[environment];
              return (
                <div key={environment} className="mt-6 rounded-2xl border border-white/10 bg-black/20 p-5">
                  <h2 className="font-bold text-white">TikTok {sandbox ? "Sandbox" : "Production"}</h2>
                  <p className="mt-2 text-sm text-white/70" role="status">
                    {!status.available ? "Não foi possível consultar o estado da conexão." : status.connected ? "Conectada." : "Não conectada."}
                  </p>
                  {oauthEnvironment === environment && oauthStatus === "connected" && <p className="mt-3 text-sm text-emerald-300" role="status">Autorização concluída com sucesso.</p>}
                  {oauthEnvironment === environment && oauthStatus === "error" && <p className="mt-3 text-sm text-rose-300" role="alert">Não foi possível concluir a autorização. Confira a configuração e tente novamente.</p>}
                  {status.oauthAvailable && (
                    <a
                      href={sandbox ? "/api/tiktok/oauth/start?environment=sandbox" : "/api/tiktok/oauth/start"}
                      className="mt-5 inline-flex rounded-xl bg-[#00d9ff] px-5 py-3 font-bold text-[#04101c] hover:bg-cyan-300"
                    >
                      {status.connected ? "Reconectar com TikTok" : "Conectar com TikTok"}
                    </a>
                  )}
                  {!status.oauthAvailable && <p className="mt-3 text-sm text-white/50">A conexão não está configurada neste ambiente.</p>}
                  {sandbox && status.connected && <TikTokSandboxVideosPreview />}
                </div>
              );
            })}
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
