import Link from "next/link";
import BrandLockup from "@/components/brand-lockup";
import SiteFooter from "@/components/site-footer";

export const metadata = {
  title: "Termos de Serviço | Valent Achados",
  description: "Termos de uso do site Valent Achados, incluindo conteúdo, links externos e afiliados.",
};

const sections = [
  ["1. Sobre o Valent Achados", "O Valent Achados apresenta produtos, achados, demonstrações em vídeo e links para páginas de terceiros. O conteúdo publicado tem finalidade informativa e de divulgação. O site não possui cadastro de usuário, carrinho, checkout ou processamento próprio de pagamentos."],
  ["2. Produtos e links externos", "Os links podem levar a lojas, plataformas de comércio eletrônico, TikTok e outros serviços que não são operados pelo Valent Achados. Estoque, preço, descrição comercial, pagamento, entrega, troca, devolução, garantia e atendimento da compra são definidos pelo respectivo vendedor ou plataforma. Confira as condições diretamente antes de comprar."],
  ["3. Links de afiliados", "Alguns links de produtos podem ser links de afiliados. Se uma compra elegível for atribuída a um desses links, o Valent Achados poderá receber uma comissão. A disponibilidade, o preço e as condições da oferta são definidos pela loja ou plataforma de destino; a presença do link não garante estoque ou preço específico."],
  ["4. Vídeos e conteúdo de terceiros", "Demonstrações e vídeos podem abrir no TikTok ou em outra plataforma. A reprodução, disponibilidade, publicidade, recomendações e regras de uso nesses serviços são controladas por seus respectivos operadores. As opiniões e demonstrações não substituem a leitura das informações oficiais do produto."],
  ["5. Integração opcional com o TikTok", "O site pode futuramente oferecer uma integração opcional com a TikTok Display API. Se implementada e aprovada, ela poderá solicitar autorização da conta TikTok para ler informações básicas do perfil e metadados de vídeos públicos, como identificador, título ou descrição, data de publicação, capa e links do vídeo. A autorização será solicitada no TikTok e poderá ser recusada ou revogada pelo titular. No momento desta publicação, o Valent Achados não implementa Login Kit/OAuth, não solicita esses escopos e não mantém tokens de acesso ou de atualização do TikTok. Os vídeos atualmente exibidos usam conteúdo e links já publicados no site."],
  ["6. Uso adequado", "Use o site de forma lícita e sem interferir em sua disponibilidade ou segurança. O Valent Achados pode atualizar páginas, descrições e links para refletir mudanças no conteúdo ou nos serviços externos."],
  ["7. Contato e identificação", "O Valent Achados é a identificação pública do site. A pessoa ou entidade responsável legal pela operação e seu canal formal para notificações ainda precisam ser informados pelo responsável do projeto. Para contato atualmente disponível, use o WhatsApp indicado no rodapé. Esta informação deve ser completada antes da versão definitiva dos documentos para análise do aplicativo."],
  ["8. Atualizações", "Estes termos podem ser revistos quando o site ou suas funcionalidades mudarem. A data de atualização indicada nesta página identifica a versão publicada."],
];

export default function TermsPage() {
  return <main className="min-h-screen bg-(--page) text-(--ink)">
    <header className="mx-auto flex max-w-6xl items-center px-5 py-5 sm:px-8 lg:px-10"><Link href="/" aria-label="Valent Achados — página inicial"><BrandLockup /></Link></header>
    <article className="mx-auto max-w-4xl px-5 pb-16 pt-8 sm:px-8 sm:pb-24 lg:px-10">
      <p className="text-xs font-black tracking-[.16em] text-[#00d9ff]">VALENT ACHADOS · DOCUMENTO PÚBLICO</p>
      <h1 className="mt-3 text-5xl font-black leading-[.95] tracking-[-.07em] sm:text-7xl">Termos de Serviço</h1>
      <p className="mt-5 text-sm text-(--copy)">Última atualização: 8 de dezembro de 2026</p>
      <p className="mt-8 rounded-2xl border border-[#00d9ff]/40 bg-(--card) p-5 leading-relaxed text-(--muted)"><strong className="text-[#00d9ff]">Informação pendente:</strong> o responsável pelo site deve fornecer sua identificação legal e um canal formal de contato antes da versão definitiva para análise do aplicativo TikTok.</p>
      <div className="mt-10 space-y-8">{sections.map(([title, body]) => <section key={title}><h2 className="text-2xl font-black tracking-[-.045em]">{title}</h2><p className="mt-3 leading-7 text-(--copy)">{body}</p></section>)}</div>
      <p className="mt-10 border-t border-(--border) pt-6 text-sm text-(--copy)">Consulte também nossa <Link className="font-bold text-[#00d9ff] hover:underline" href="/privacidade">Política de Privacidade</Link>.</p>
    </article>
    <SiteFooter />
  </main>;
}
