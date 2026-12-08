import Image from "next/image";

export default function BrandLockup({ compact = false }: { compact?: boolean }) {
  const markSize = compact ? 30 : 40;

  return (
    <span className={`inline-flex items-center ${compact ? "gap-2" : "gap-2.5"}`}>
      <Image
        src="/valent-avatar.png"
        alt=""
        width={markSize}
        height={markSize}
        className="rounded-full border border-[#00d9ff]/50 object-cover shadow-[0_0_18px_rgba(0,217,255,0.18)]"
      />
      <span className={`font-black tracking-[-0.05em] ${compact ? "text-sm" : "text-lg"}`}>
        VALENT <span className="text-[#00d9ff]">ACHADOS</span>
      </span>
    </span>
  );
}
