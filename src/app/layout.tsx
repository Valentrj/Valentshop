import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Analytics } from "@vercel/analytics/next";
import "./globals.css";
import { LanguageProvider } from "@/components/language-provider";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000"),
  title: "Valent Achados | Tecnologia, games e achadinhos",
  description: "Tecnologia, games e achadinhos em um só lugar. Produtos reais, testados na prática e selecionados para você.",
  keywords: ["Valent Achados", "produtos testados", "achados", "demonstrações", "TikTok Shop"],
  openGraph: {
    title: "Valent Achados | Tecnologia, games e achadinhos",
    description: "Tecnologia, games e achadinhos em um só lugar. Produtos reais, testados na prática e selecionados para você.",
    type: "website",
    locale: "pt_BR",
    images: [{ url: "/valent-avatar.png", alt: "Avatar oficial de Valent Achados" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "Valent Achados | Tecnologia, games e achadinhos",
    description: "Achados, testes e produtos que valem a pena.",
    images: ["/valent-avatar.png"],
  },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="pt-BR"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <LanguageProvider>{children}</LanguageProvider>
        <Analytics />
      </body>
    </html>
  );
}
