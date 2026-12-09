import { cookies } from "next/headers";
import { TikTokAdminLoginForm, TikTokAdminLogoutButton } from "@/components/admin/tiktok-login-form";
import {
  ADMIN_SESSION_COOKIE,
  getTikTokAdminConfig,
  isTikTokAdminConfigured,
  verifyAdminSessionToken,
} from "@/lib/tiktok-admin-auth";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Administração | Valent Achados",
  robots: { index: false, follow: false },
};

export default async function TikTokAdminPage() {
  const config = getTikTokAdminConfig();
  const sessionToken = (await cookies()).get(ADMIN_SESSION_COOKIE)?.value;
  const authenticated = !!config && verifyAdminSessionToken(sessionToken, config.sessionKey);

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
              Sessão administrativa ativa. A integração OAuth do TikTok ainda não está disponível nesta etapa.
            </p>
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
