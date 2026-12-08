"use client";

import { useState } from "react";
import type { ProductVideo } from "@/data/products";
import { useProductVideo } from "@/components/product-video-context";

type ProductVideoShowcaseProps = {
  videos: ProductVideo[];
};

export default function ProductVideoShowcase({ videos }: ProductVideoShowcaseProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const { setActiveVideoUrl } = useProductVideo();
  const activeVideo = videos[activeIndex];

  if (!activeVideo) return null;

  return (
    <div className="mt-6">
      {videos.length > 1 && (
        <div className="mb-4 flex flex-wrap gap-2" aria-label="Selecionar vídeo">
          {videos.map((video, index) => (
            <button
              type="button"
              key={video.videoLink}
              aria-current={index === activeIndex ? "true" : undefined}
              onClick={() => {
                setActiveIndex(index);
                setActiveVideoUrl(video.videoLink);
              }}
              className={`rounded-full px-4 py-2.5 text-sm font-bold transition ${index === activeIndex ? "bg-[#00d9ff] text-[#04101c]" : "border border-(--border) text-(--muted) hover:border-[#00d9ff] hover:text-[#00d9ff]"}`}
            >
              {video.title}
            </button>
          ))}
        </div>
      )}
      <div className="rounded-[1.7rem] border border-(--border) bg-(--section) p-6 sm:p-8">
        <p className="text-lg font-black tracking-[-.03em]">{activeVideo.title}</p>
        <p className="mt-2 max-w-lg text-sm leading-relaxed text-(--copy)">O vídeo abre no TikTok, onde você pode assistir à demonstração completa.</p>
        <a href={activeVideo.videoLink} target="_blank" rel="noreferrer" className="mt-5 inline-flex items-center gap-2 rounded-full bg-[#00d9ff] px-5 py-3 text-sm font-bold text-[#04101c] transition hover:bg-[#00b8dd] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00d9ff]">
          Assistir a {activeVideo.title} no TikTok <span aria-hidden="true">↗</span>
        </a>
      </div>
    </div>
  );
}
