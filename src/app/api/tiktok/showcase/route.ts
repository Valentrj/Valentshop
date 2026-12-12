import { NextResponse } from "next/server.js";
import { toPublicTikTokShowcaseVideos } from "../../../../lib/tiktok-showcase-publication.ts";
import { getTikTokShowcaseRepository } from "../../../../lib/tiktok-showcase-store.ts";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const collection = await getTikTokShowcaseRepository("public").read();
    return NextResponse.json({ videos: toPublicTikTokShowcaseVideos(collection) }, {
      headers: {
        "Cache-Control": "public, max-age=0, s-maxage=30, must-revalidate",
        "CDN-Cache-Control": "public, s-maxage=30, must-revalidate",
      },
    });
  } catch {
    return NextResponse.json({ error: "Published TikTok videos are temporarily unavailable." }, {
      status: 503,
      headers: { "Cache-Control": "no-store, max-age=0" },
    });
  }
}
